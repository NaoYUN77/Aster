package com.aster.mobile.net

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.Base64
import android.util.Log
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.intOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import java.io.BufferedReader
import java.io.InputStreamReader
import java.nio.charset.StandardCharsets
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.coroutines.resume

/**
 * Live remote-browser stream: primary transport is `WS /api/v1/browser/ws` carrying
 * binary JPEG frames plus JSON text frames (`status` / `cursor` / `frame_meta`).
 *
 * Decoding is drop-old-keep-new on a single-thread executor: while a JPEG decode is
 * in flight only the newest queued frame survives, so a slow decoder can never pile
 * up latency (same policy as the web client's canvas path).
 *
 * Fallback: if the socket errors before the first frame, or no frame arrives within
 * 3s, seamlessly degrade to `GET /api/v1/browser/stream` (SSE base64 frames), then
 * to `GET /api/v1/browser/screenshot` polling.
 */
class BrowserStreamClient(
    private val apiProvider: () -> PikoApiClient?,
    private val scope: CoroutineScope,
) {

    enum class Transport { WS, SSE, SNAPSHOT }

    private val _frame = MutableStateFlow<Bitmap?>(null)
    val frame: StateFlow<Bitmap?> = _frame

    private val _status = MutableStateFlow<BrowserStatusSnapshot?>(null)
    val status: StateFlow<BrowserStatusSnapshot?> = _status

    private val _cursor = MutableStateFlow<BrowserCursorTelemetry?>(null)
    val cursor: StateFlow<BrowserCursorTelemetry?> = _cursor

    private val _transport = MutableStateFlow<Transport?>(null)
    val transport: StateFlow<Transport?> = _transport

    private val _frameSize = MutableStateFlow(BrowserViewportSize(1280, 800))
    val frameSize: StateFlow<BrowserViewportSize> = _frameSize

    private var job: Job? = null
    private var ws: WebSocket? = null
    private val decodeExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "piko-frame-decode").apply { isDaemon = true }
    }
    private val decoding = AtomicBoolean(false)
    private val latestEncoded = AtomicReference<ByteArray?>(null)

    var maxWidth: Int = 960

    fun start() {
        if (job != null) return
        job = scope.launch(Dispatchers.IO) { run() }
    }

    fun stop() {
        job?.cancel()
        job = null
        try { ws?.close(1000, null) } catch (ignored: Exception) {}
        ws = null
        _frame.value = null
        _transport.value = null
    }

    /** Current API client, or null while unpaired / CONNECTING — never throws. */
    private fun currentApi(): PikoApiClient? = runCatching { apiProvider() }.getOrNull()

    private suspend fun run() {
        while (scope.isActive && job?.isActive == true) {
            val api = currentApi()
            if (api == null) {
                // Not paired yet (CONNECTING) or torn down — idle-poll until the
                // ViewModel supplies a client or stop() cancels the job.
                delay(1_000)
                continue
            }
            val outcome = runWsSession(api)
            when (outcome) {
                WsOutcome.CLOSED -> return
                WsOutcome.RECONNECT -> { delay(1_000); continue }
                WsOutcome.FALLBACK -> break
            }
        }
        // SSE frame stream fallback (base64 JSON `frame` events).
        while (scope.isActive && job?.isActive == true) {
            val api = currentApi()
            if (api == null) {
                delay(1_000)
                continue
            }
            try {
                runSseSession(api)
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                Log.d(TAG, "browser SSE stream failed, retrying", e)
            }
            if (job?.isActive != true) return
            delay(2_000)
        }
    }

    private enum class WsOutcome { CLOSED, RECONNECT, FALLBACK }

    private suspend fun runWsSession(api: PikoApiClient): WsOutcome = suspendCancellableCoroutine { cont ->
        val opened = AtomicBoolean(false)
        val receivedFrame = AtomicBoolean(false)
        val settled = AtomicBoolean(false)

        fun finish(outcome: WsOutcome) {
            if (settled.compareAndSet(false, true)) {
                try { ws?.close(1000, null) } catch (ignored: Exception) {}
                cont.resume(outcome)
            }
        }

        val request = Request.Builder()
            .url(api.browserWsUrl(maxWidth))
            .header(PikoApiClient.CLIENT_HEADER, PikoApiClient.CLIENT_HEADER_VALUE)
            .build()

        val socket = OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.SECONDS)
            .build()
            .newWebSocket(request, object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    opened.set(true)
                    _transport.value = Transport.WS
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    handleTextFrame(text, onStatusConnected = { connected ->
                        if (connected && !receivedFrame.get()) armFirstFrameWatchdog(::finish)
                    })
                }

                override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                    receivedFrame.set(true)
                    enqueueDecode(bytes.toByteArray())
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    finish(if (opened.get() && receivedFrame.get()) WsOutcome.RECONNECT else WsOutcome.FALLBACK)
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    finish(if (receivedFrame.get()) WsOutcome.RECONNECT else WsOutcome.FALLBACK)
                }
            })
        ws = socket
        armFirstFrameWatchdog(::finish)
        cont.invokeOnCancellation { finish(WsOutcome.CLOSED) }
    }

    private fun armFirstFrameWatchdog(finish: (WsOutcome) -> Unit) {
        scope.launch {
            delay(3_000)
            finish(WsOutcome.FALLBACK)
        }.also { watchdog ->
            scope.launch {
                // Disarm as soon as the first binary frame lands.
                var seen: Bitmap? = null
                frame.collect { bmp ->
                    if (bmp != null && seen == null) {
                        seen = bmp
                        watchdog.cancel()
                    }
                }
            }
        }
    }

    private fun handleTextFrame(text: String, onStatusConnected: (Boolean) -> Unit = {}) {
        try {
            val msg = PikoJson.parseToJsonElement(text).jsonObjectOrNull() ?: return
            val type = msg["type"]?.let { (it as? kotlinx.serialization.json.JsonPrimitive)?.content } ?: return
            val data = msg["data"] ?: return
            when (type) {
                "status" -> {
                    val snap = runCatching {
                        PikoJson.decodeFromJsonElement<BrowserStatusSnapshot>(data)
                    }.getOrNull() ?: return
                    if (snap.viewport.width > 0 && snap.viewport.height > 0) {
                        _frameSize.value = snap.viewport
                    }
                    onStatusConnected(snap.connected)
                    _status.value = snap
                }
                "cursor" -> runCatching {
                    _cursor.value = PikoJson.decodeFromJsonElement<BrowserCursorTelemetry>(data)
                }
                "frame_meta" -> runCatching {
                    val obj = data.jsonObjectOrNull() ?: return@runCatching
                    val w = (obj["width"] as? kotlinx.serialization.json.JsonPrimitive)?.intOrNull ?: return@runCatching
                    val h = (obj["height"] as? kotlinx.serialization.json.JsonPrimitive)?.intOrNull ?: return@runCatching
                    if (w > 0 && h > 0) _frameSize.value = BrowserViewportSize(w, h)
                }
            }
        } catch (ignored: Exception) {
        }
    }

    private fun kotlinx.serialization.json.JsonElement.jsonObjectOrNull() =
        this as? kotlinx.serialization.json.JsonObject

    /** Push a still frame (e.g. a手动 screenshot) through the same decode path. */
    fun injectFrame(bytes: ByteArray) = enqueueDecode(bytes)

    /** Drop-old-keep-new decode: at most one decode in flight, only the newest frame queued. */
    private fun enqueueDecode(bytes: ByteArray) {
        latestEncoded.set(bytes)
        if (!decoding.compareAndSet(false, true)) return
        decodeExecutor.execute { drainDecode() }
    }

    private fun drainDecode() {
        try {
            var pending = latestEncoded.getAndSet(null)
            while (pending != null) {
                BitmapFactory.decodeByteArray(pending, 0, pending.size)?.let { _frame.value = it }
                pending = latestEncoded.getAndSet(null)
            }
        } finally {
            decoding.set(false)
            // A frame that landed between the last getAndSet and clearing the flag
            // must schedule a fresh decode pass instead of being dropped.
            if (latestEncoded.get() != null && decoding.compareAndSet(false, true)) {
                decodeExecutor.execute { drainDecode() }
            }
        }
    }

    private suspend fun runSseSession(api: PikoApiClient) {
        val base = api.baseUrl.trimEnd('/')
        val request = Request.Builder()
            .url("$base/api/v1/browser/stream?maxWidth=$maxWidth")
            .header("Accept", "text/event-stream")
            .header("Cache-Control", "no-cache")
            .header(PikoApiClient.CLIENT_HEADER, PikoApiClient.CLIENT_HEADER_VALUE)
            .build()
        val client = OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(45, TimeUnit.SECONDS)
            .build()
        client.newCall(request).execute().use { response ->
            if (!response.isSuccessful) throw ApiException("HTTP_${response.code}", "stream ${response.code}")
            _transport.value = Transport.SSE
            val parser = com.aster.mobile.SseEventParser()
            val stream = response.body?.byteStream()
                ?: throw ApiException("NETWORK_ERROR", "browser stream empty body")
            val reader = BufferedReader(InputStreamReader(stream, StandardCharsets.UTF_8))
            while (scope.isActive && job?.isActive == true) {
                val line = reader.readLine() ?: break
                parser.feedLine(line) { eventType, data, _ ->
                    when (eventType) {
                        "frame" -> runCatching {
                            val f = PikoJson.decodeFromString<BrowserStreamFrame>(data)
                            enqueueDecode(Base64.decode(f.data, Base64.DEFAULT))
                        }
                        "status" -> handleTextFrame("{\"type\":\"status\",\"data\":$data}")
                        "cursor" -> handleTextFrame("{\"type\":\"cursor\",\"data\":$data}")
                    }
                }
            }
        }
    }

    companion object {
        private const val TAG = "BrowserStreamClient"
    }
}
