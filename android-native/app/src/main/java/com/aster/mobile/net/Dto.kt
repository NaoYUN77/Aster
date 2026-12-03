package com.aster.mobile.net

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement

/** Shared lenient codec: unknown fields never crash the client (mirrors web zod .passthrough semantics). */
val PikoJson: Json = Json {
    ignoreUnknownKeys = true
    coerceInputValues = true
    isLenient = true
    explicitNulls = false
}

@Serializable
data class HealthResponse(val ok: Boolean = false, val version: String = "")

@Serializable
data class MessageModel(
    val provider: String? = null,
    val id: String = "",
    val label: String = "",
)

@Serializable
data class ToolSummary(val name: String = "", val status: String = "")

@Serializable
data class UiMessage(
    val id: String = "",
    val role: String = "",
    val text: String = "",
    val createdAt: Long = 0,
    val status: String = "complete",
    val requestId: String? = null,
    val clientMessageId: String? = null,
    val model: MessageModel? = null,
    val errorCode: String? = null,
    val tool: ToolSummary? = null,
    val hostSource: String? = null,
)

@Serializable
data class MessagePage(
    val messages: List<UiMessage> = emptyList(),
    val nextCursor: String? = null,
    val hasMore: Boolean = false,
)

@Serializable
data class QueuedRequest(
    val requestId: String = "",
    val clientMessageId: String = "",
    val text: String = "",
    val createdAt: Long = 0,
)

@Serializable
data class QueueResponse(val items: List<QueuedRequest> = emptyList())

@Serializable
data class SubmitMessageRequest(val clientMessageId: String, val text: String)

@Serializable
data class SubmitMessageResponse(val requestId: String = "", val status: String = "queued")

@Serializable
data class SteerResponse(val steerId: String = "", val requestId: String = "", val status: String = "")

@Serializable
data class PromoteResponse(val requestId: String = "", val mode: String = "", val steerId: String? = null)

@Serializable
data class ModelEntry(
    val provider: String = "",
    val id: String = "",
    val name: String = "",
    val label: String = "",
    val kind: String? = null,
    val supplier: String? = null,
    val family: String? = null,
    val contextWindow: Int? = null,
)

@Serializable
data class ModelScope(
    val suppliers: List<String> = emptyList(),
    val families: List<String> = emptyList(),
)

@Serializable
data class ModelsResponse(
    val canSelect: Boolean = false,
    val current: ModelEntry = ModelEntry(),
    val primary: ModelEntry = ModelEntry(),
    val chain: List<ModelEntry> = emptyList(),
    val selectable: List<ModelEntry> = emptyList(),
    val scope: ModelScope? = null,
    val effective: String? = null,
)

@Serializable
data class ModelUsageRequested(
    val provider: String? = null,
    val id: String = "",
    val label: String = "",
    val kind: String = "primary",
)

@Serializable
data class ModelUsage(
    val requested: ModelUsageRequested = ModelUsageRequested(),
    val actual: MessageModel = MessageModel(),
    val kind: String = "primary",
    val degraded: Boolean = false,
)

@Serializable
data class ApprovalCaller(
    val kind: String = "main",
    val conversationId: String? = null,
    val subagentId: String? = null,
    val task: String? = null,
)

@Serializable
data class ApprovalRequestView(
    val id: String = "",
    val status: String = "pending",
    val caller: ApprovalCaller = ApprovalCaller(),
    val toolName: String = "",
    val args: JsonElement? = null,
    val rule: String = "",
    val reason: String = "",
    val categoryKey: String = "",
    val summary: String = "",
    val createdAt: String = "",
    val expiresAt: String = "",
    val resolvedAt: String? = null,
    val decisionReason: String? = null,
)

@Serializable
data class ApprovalListResponse(val items: List<ApprovalRequestView> = emptyList())

@Serializable
data class ApprovalResolveResponse(val approval: ApprovalRequestView = ApprovalRequestView())

@Serializable
data class ApprovalResolveRequest(val decision: String, val reason: String? = null)

@Serializable
data class SubagentSnapshot(
    val id: String = "",
    val task: String = "",
    val status: String = "",
    val currentTool: String? = null,
    val startedAt: Long = 0,
    val finishedAt: Long? = null,
    val error: String? = null,
)

@Serializable
data class LiveStreamToolSlot(
    val callId: String = "",
    val name: String = "",
    val status: String = "pending",
)

@Serializable
data class LiveStreamSnapshot(
    val running: Boolean = false,
    val text: String = "",
    val thinking: String = "",
    val model: String? = null,
    val tools: List<LiveStreamToolSlot> = emptyList(),
    val compacting: Boolean = false,
)

@Serializable
data class BrowserStepItem(
    val id: String = "",
    val index: Int = 0,
    val tool: String = "",
    val summary: String = "",
    val status: String = "",
    val startedAt: Long = 0,
    val finishedAt: Long? = null,
    val durationMs: Long? = null,
)

@Serializable
data class BrowserHandoffView(
    val id: String = "",
    val subagentId: String? = null,
    val kind: String = "",
    val title: String = "",
    val message: String = "",
    val url: String = "",
    val codeHint: String? = null,
    val snapshotDataUrl: String? = null,
    val createdAt: String = "",
    val status: String = "pending",
)

@Serializable
data class BrowserTabInfo(
    val id: String = "",
    val url: String = "",
    val title: String = "",
    val active: Boolean = false,
)

@Serializable
data class BrowserViewportSize(val width: Int = 0, val height: Int = 0)

@Serializable
data class BrowserStatusSnapshot(
    val configured: Boolean = false,
    val connected: Boolean = false,
    val running: Boolean? = null,
    val mode: String = "idle",
    val url: String = "",
    val title: String = "",
    val viewport: BrowserViewportSize = BrowserViewportSize(),
    val activeSubagentId: String? = null,
    val steps: List<BrowserStepItem> = emptyList(),
    val pendingHandoff: BrowserHandoffView? = null,
    val tabs: List<BrowserTabInfo>? = null,
    val targetFps: Int? = null,
    val updatedAt: Long = 0,
)

@Serializable
data class BrowserCursorTelemetry(
    val x: Float = 0f,
    val y: Float = 0f,
    val px: Float = 0f,
    val py: Float = 0f,
    val label: String? = null,
    val clicking: Boolean = false,
    val visible: Boolean = false,
    val timestamp: Long = 0,
)

@Serializable
data class BrowserScreenshot(
    val mimeType: String = "",
    val data: String = "",
    val url: String = "",
    val title: String = "",
    val width: Int = 0,
    val height: Int = 0,
    val capturedAt: Long = 0,
)

@Serializable
data class BrowserSessionOpResponse(
    val ok: Boolean = false,
    val status: BrowserStatusSnapshot = BrowserStatusSnapshot(),
)

@Serializable
data class BrowserStreamFrame(
    val mimeType: String = "image/jpeg",
    val data: String = "",
    val width: Int = 0,
    val height: Int = 0,
    val timestamp: Long = 0,
)

@Serializable
data class SecretFieldSpec(
    val key: String = "",
    val label: String = "",
    val secret: Boolean = false,
    val placeholder: String? = null,
    val required: Boolean? = null,
)

@Serializable
data class SecretInjectionRequestView(
    val id: String = "",
    val purpose: String = "",
    val targetDomains: List<String> = emptyList(),
    val usage: String = "both",
    val fields: List<SecretFieldSpec> = emptyList(),
    val requestedBy: String = "",
    val createdAt: String = "",
    val expiresAt: Long = 0,
    val allowPersist: Boolean = false,
)

@Serializable
data class SecretInjectionPendingResponse(val pending: List<SecretInjectionRequestView> = emptyList())

@Serializable
data class SecretInjectionSubmitRequest(
    val values: Map<String, String>,
    val persist: Boolean? = null,
)

@Serializable
data class SavedSecretMetadata(
    val id: String = "",
    val purpose: String = "",
    val targetDomains: List<String> = emptyList(),
    val usage: String = "",
    val fieldKeys: List<String> = emptyList(),
    val persisted: Boolean = false,
    val createdAt: String = "",
    val lastUsedAt: String? = null,
)

@Serializable
data class SecretInjectionSubmitResponse(val ok: Boolean = false, val secret: SavedSecretMetadata? = null)

@Serializable
data class OkResponse(val ok: Boolean = false)

@Serializable
data class CredentialRequestView(
    val requestId: String = "",
    val connectionId: String? = null,
    val provider: String = "",
    val slug: String = "",
    val tool: String = "",
)

@Serializable
data class ErrorBody(val code: String = "", val message: String = "")

@Serializable
data class ErrorResponse(val error: ErrorBody = ErrorBody())

/** Api error carrying the contract code + optional queue requestStatus. */
class ApiException(
    val code: String,
    message: String,
    val httpStatus: Int = 0,
    val requestStatus: String? = null,
) : Exception(message)
