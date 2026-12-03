package com.aster.mobile.net

import com.aster.mobile.SseEventParser
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.BufferedReader
import java.io.InputStreamReader
import java.nio.charset.StandardCharsets
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

/**
 * Foreground UI SSE subscription to `/api/v1/events`, sharing the exact line parser
 * ([SseEventParser]) the background keep-alive service uses.
 *
 * - `?after=` + `Last-Event-ID` replay from a durable cursor on every reconnect.
 * - Exponential backoff 1s → 15s (mirrors the web client's ladder).
 * - 45s read watchdog: the server heartbeats every 15s, so a socket silent for 45s
 *   is treated as half-open and reconnected.
 */
class PikoSseClient(
    private val baseUrlProvider: () -> String,
    private val cursorStore: CursorStore,
    private val onEvent: (event: ServerEvent, eventId: Long) -> Unit,
    private val client: OkHttpClient = PikoApiClient.defaultClient()
        // Server heartbeats every 15s; 45s of silence means a half-open NAT socket.
        .newBuilder().readTimeout(45, TimeUnit.SECONDS).build(),
) {

    /** Durable cursor abstraction — backed by SharedPreferences in the app, a map in tests. */
    interface CursorStore {
        fun load(): Long
        fun save(id: Long)
    }

    enum class State { IDLE, CONNECTING, OPEN, RECONNECTING, CLOSED }

    private val _state = MutableStateFlow(State.IDLE)
    val state: StateFlow<State> = _state

    @Volatile private var running = false
    private var job: Job? = null
    private val lastEventId = AtomicLong(0)

    fun start(scope: CoroutineScope) {
        if (running) return
        running = true
        lastEventId.set(cursorStore.load())
        job = scope.launch(Dispatchers.IO) { loop() }
    }

    fun stop() {
        running = false
        job?.cancel()
        job = null
        _state.value = State.CLOSED
    }

    private suspend fun loop() {
        var attempt = 0
        while (running && kotlinx.coroutines.currentCoroutineContext().isActive) {
            _state.value = if (attempt == 0) State.CONNECTING else State.RECONNECTING
            val baseUrl = baseUrlProvider().trimEnd('/')
            if (baseUrl.isBlank()) {
                delay(1_000)
                continue
            }
            try {
                streamOnce(baseUrl)
                attempt = 0
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                attempt += 1
            }
            if (!running) break
            delay(minOf(1_000L * (1L shl minOf(attempt, 4)), 15_000L))
        }
        _state.value = State.CLOSED
    }

    private fun streamOnce(baseUrl: String) {
        val cursor = lastEventId.get()
        val url = baseUrl + "/api/v1/events" + if (cursor > 0) "?after=$cursor" else ""
        val request = Request.Builder().url(url)
            .header("Accept", "text/event-stream")
            .header("Cache-Control", "no-cache")
            .header(PikoApiClient.CLIENT_HEADER, PikoApiClient.CLIENT_HEADER_VALUE)
            .apply { if (cursor > 0) header("Last-Event-ID", cursor.toString()) }
            .build()

        client.newCall(request).execute().use { response ->
            if (!response.isSuccessful) throw ApiException("HTTP_${response.code}", "SSE ${response.code}", response.code)
            val body = response.body ?: throw ApiException("NETWORK_ERROR", "SSE empty body")
            _state.value = State.OPEN

            val parser = SseEventParser()
            var lastBytesAt = System.currentTimeMillis()
            BufferedReader(InputStreamReader(body.byteStream(), StandardCharsets.UTF_8)).use { reader ->
                while (running) {
                    // readLine() is bounded by the socket's 45s read timeout — silence
                    // past that throws SocketTimeoutException and drops to the backoff.
                    val line = reader.readLine() ?: break
                    lastBytesAt = System.currentTimeMillis()
                    parser.feedLine(line) { eventType, data, id ->
                        if (id > 0) {
                            lastEventId.set(id)
                            cursorStore.save(id)
                        }
                        onEvent(ServerEventParser.parse(eventType, data), if (id > 0) id else lastEventId.get())
                    }
                }
                parser.flush { eventType, data, id ->
                    onEvent(ServerEventParser.parse(eventType, data), if (id > 0) id else lastEventId.get())
                }
            }
        }
    }
}
