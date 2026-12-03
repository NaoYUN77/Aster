package com.aster.mobile.net

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.util.concurrent.TimeUnit

/**
 * REST client for the Piko HTTP API (spec 02 — zero-auth; the transport boundary is
 * EasyTier mesh membership). Every non-GET request carries `X-Aster-Client: android`
 * as the CSRF / DNS-rebinding proof — injected once by an OkHttp interceptor so no
 * call site can forget it.
 */
class PikoApiClient(
    @Volatile var baseUrl: String,
    private val client: OkHttpClient = defaultClient(),
) {

    companion object {
        const val CLIENT_HEADER = "X-Aster-Client"
        const val CLIENT_HEADER_VALUE = "android"
        private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()

        fun defaultClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .addInterceptor { chain ->
                val original = chain.request()
                if (original.method.equals("GET", ignoreCase = true) ||
                    original.header(CLIENT_HEADER) != null
                ) {
                    chain.proceed(original)
                } else {
                    chain.proceed(
                        original.newBuilder()
                            .header(CLIENT_HEADER, CLIENT_HEADER_VALUE)
                            .build()
                    )
                }
            }
            .build()
    }

    private val base: String get() = baseUrl.trimEnd('/')

    private fun url(path: String) = "$base$path"

    private suspend fun get(path: String): String = withContext(Dispatchers.IO) {
        val request = Request.Builder().url(url(path)).get()
            .header("Accept", "application/json")
            .build()
        execute(request)
    }

    private suspend fun post(path: String, body: String = ""): String = withContext(Dispatchers.IO) {
        val request = Request.Builder().url(url(path))
            .post(body.toRequestBody(JSON_MEDIA))
            .header("Accept", "application/json")
            .build()
        execute(request)
    }

    private fun execute(request: Request): String {
        client.newCall(request).execute().use { response ->
            val body = response.body?.string().orEmpty()
            if (!response.isSuccessful) {
                throw toApiException(response.code, body)
            }
            return body
        }
    }

    private fun toApiException(status: Int, body: String): ApiException {
        val parsed = runCatching { PikoJson.decodeFromString<ErrorResponse>(body) }.getOrNull()
        if (parsed != null && parsed.error.code.isNotBlank()) {
            val requestStatus = runCatching {
                PikoJson.parseToJsonElement(body).jsonObject["error"]
                    ?.jsonObject?.get("requestStatus")?.jsonPrimitive?.content
            }.getOrNull()
            return ApiException(parsed.error.code, parsed.error.message, status, requestStatus)
        }
        return ApiException("HTTP_$status", "请求失败（HTTP $status）", status)
    }

    private inline fun <reified T> decode(body: String): T = PikoJson.decodeFromString(body)

    /* ---------------- health / pairing ---------------- */

    suspend fun health(): HealthResponse {
        val h = decode<HealthResponse>(get("/api/v1/health"))
        if (!h.ok) throw ApiException("UNHEALTHY", "服务器健康检查未通过")
        return h
    }

    /* ---------------- messages ---------------- */

    suspend fun listMessages(before: String? = null, limit: Int = 40): MessagePage {
        val query = buildString {
            append("?limit=").append(limit)
            if (!before.isNullOrBlank()) append("&before=").append(before)
        }
        return decode(get("/api/v1/messages$query"))
    }

    suspend fun sendMessage(clientMessageId: String, text: String): SubmitMessageResponse =
        decode(post("/api/v1/messages", PikoJson.encodeToString(SubmitMessageRequest(clientMessageId, text))))

    suspend fun steer(requestId: String, clientMessageId: String, text: String): SteerResponse =
        decode(
            post(
                "/api/v1/requests/${enc(requestId)}/steer",
                PikoJson.encodeToString(SubmitMessageRequest(clientMessageId, text)),
            )
        )

    suspend fun abort(requestId: String) {
        post("/api/v1/requests/${enc(requestId)}/abort")
    }

    suspend fun promote(requestId: String): PromoteResponse =
        decode(post("/api/v1/requests/${enc(requestId)}/promote"))

    suspend fun getQueue(): QueueResponse = decode(get("/api/v1/queue"))

    /* ---------------- models ---------------- */

    suspend fun listModels(): ModelsResponse = decode(get("/api/v1/models"))

    suspend fun selectModel(modelId: String, provider: String? = null): ModelsResponse {
        val payload = buildString {
            append("{\"action\":\"select\",\"modelId\":")
            append(PikoJson.encodeToString(modelId))
            if (provider != null) append(",\"provider\":").append(PikoJson.encodeToString(provider))
            append("}")
        }
        return decode(post("/api/v1/models/select", payload))
    }

    suspend fun selectPrimaryModel(): ModelsResponse =
        decode(post("/api/v1/models/select", "{\"action\":\"primary\"}"))

    /* ---------------- approvals ---------------- */

    suspend fun listApprovals(): ApprovalListResponse = decode(get("/api/v1/approvals"))

    suspend fun resolveApproval(id: String, decision: String, reason: String? = null): ApprovalResolveResponse =
        decode(
            post(
                "/api/v1/approvals/${enc(id)}/resolve",
                PikoJson.encodeToString(ApprovalResolveRequest(decision, reason)),
            )
        )

    /* ---------------- secret injections ---------------- */

    suspend fun listPendingSecretInjections(): SecretInjectionPendingResponse =
        decode(get("/api/v1/secret-injections/pending"))

    suspend fun submitSecretInjection(
        requestId: String,
        values: Map<String, String>,
        persist: Boolean? = null,
    ): SecretInjectionSubmitResponse =
        decode(
            post(
                "/api/v1/secret-injections/${enc(requestId)}/submit",
                PikoJson.encodeToString(SecretInjectionSubmitRequest(values, persist)),
            )
        )

    suspend fun cancelSecretInjection(requestId: String, reason: String = "cancelled") {
        post(
            "/api/v1/secret-injections/${enc(requestId)}/cancel",
            "{\"reason\":${PikoJson.encodeToString(reason)}}",
        )
    }

    /* ---------------- browser ---------------- */

    suspend fun browserStatus(): BrowserStatusSnapshot = decode(get("/api/v1/browser/status"))

    suspend fun browserScreenshot(): BrowserScreenshot = decode(get("/api/v1/browser/screenshot"))

    suspend fun browserTakeover(active: Boolean): BrowserStatusSnapshot =
        decode(post("/api/v1/browser/takeover", "{\"active\":$active}"))

    suspend fun browserNavigate(action: String): BrowserStatusSnapshot =
        decode(post("/api/v1/browser/navigate", "{\"action\":${PikoJson.encodeToString(action)}}"))

    suspend fun browserInput(jsonBody: String) {
        post("/api/v1/browser/input", jsonBody)
    }

    suspend fun browserInputClick(x: Int, y: Int, button: String = "left") {
        browserInput("{\"type\":\"click\",\"x\":$x,\"y\":$y,\"button\":\"$button\"}")
    }

    suspend fun browserInputMouse(type: String, x: Int, y: Int, button: String = "left") {
        browserInput("{\"type\":${PikoJson.encodeToString(type)},\"x\":$x,\"y\":$y,\"button\":\"$button\"}")
    }

    suspend fun browserInputMove(x: Int, y: Int) {
        browserInput("{\"type\":\"mousemove\",\"x\":$x,\"y\":$y}")
    }

    suspend fun browserInputWheel(x: Int, y: Int, deltaX: Int, deltaY: Int) {
        browserInput("{\"type\":\"wheel\",\"x\":$x,\"y\":$y,\"deltaX\":$deltaX,\"deltaY\":$deltaY}")
    }

    suspend fun browserInputType(text: String) {
        browserInput("{\"type\":\"type\",\"text\":${PikoJson.encodeToString(text)}}")
    }

    suspend fun browserInputKey(key: String, code: String? = null) {
        browserInput(
            buildString {
                append("{\"type\":\"key\",\"key\":").append(PikoJson.encodeToString(key))
                if (code != null) append(",\"code\":").append(PikoJson.encodeToString(code))
                append("}")
            }
        )
    }

    suspend fun browserClose(): BrowserStatusSnapshot = decode(post("/api/v1/browser/close"))

    /** POST /browser/session/reset — clears cookies & site data, keeps the session. */
    suspend fun browserReset(): BrowserStatusSnapshot =
        decode<BrowserSessionOpResponse>(post("/api/v1/browser/session/reset")).status

    suspend fun browserHandoffResolve(handoffId: String, jsonBody: String) {
        post("/api/v1/browser/handoffs/${enc(handoffId)}/resolve", jsonBody)
    }

    fun browserWsUrl(maxWidth: Int? = null): String {
        val ws = base.replaceFirst(Regex("^http", RegexOption.IGNORE_CASE), "ws")
        val path = "$ws/api/v1/browser/ws"
        return if (maxWidth != null) "$path?maxWidth=$maxWidth" else path
    }

    private fun enc(value: String): String = java.net.URLEncoder.encode(value, "UTF-8")
}
