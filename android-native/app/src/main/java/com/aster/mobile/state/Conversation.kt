package com.aster.mobile.state

import com.aster.mobile.net.QueuedRequest
import com.aster.mobile.net.UiMessage

/**
 * Optimistic-send state machine + history merge, ported from docs/web-client.md §5.
 * Pure Kotlin (no Android imports) so the full matrix is unit-testable on the JVM.
 */

enum class OutgoingStatus { SENDING, QUEUED, RUNNING, STEER, DONE, FAILED }

data class OutgoingMessage(
    val clientMessageId: String,
    val text: String,
    val createdAt: Long,
    val requestId: String? = null,
    val status: OutgoingStatus = OutgoingStatus.SENDING,
    val steer: Boolean = false,
    val error: String? = null,
)

/** Flattened row consumed by the chat list. */
data class ChatItem(
    val id: String,
    val role: String,
    val text: String,
    val createdAt: Long,
    /** complete | failed | aborted | sending | queued | running */
    val status: String,
    val requestId: String? = null,
    val clientMessageId: String? = null,
    val steer: Boolean = false,
    val local: Boolean = false,
    val modelLabel: String? = null,
    val toolName: String? = null,
    val toolFailed: Boolean = false,
    val errorCode: String? = null,
    val hostSource: String? = null,
)

object Conversation {

    /**
     * Merge server history with locally optimistic outgoing messages.
     *
     * - A local outgoing bubble is replaced once a *user* server row carries the same
     *   `clientMessageId` or `requestId` (never by text match, never by an assistant
     *   row's requestId — mirrors the web dedup rules).
     * - QUEUED outgoing rows render only in the queue panel, not as chat bubbles.
     * - Remote steer temp rows (`steer:<steerId>`) yield to durable history rows whose
     *   `requestId` matches, so no duplicate steer bubble survives a refresh.
     */
    fun mergeHistory(
        server: List<UiMessage>,
        outgoing: List<OutgoingMessage>,
        remoteSteers: List<OutgoingMessage>,
    ): List<ChatItem> {
        val serverUserKeys = HashSet<String>()
        for (m in server) {
            if (m.role != "user") continue
            m.clientMessageId?.takeIf { it.isNotBlank() }?.let { serverUserKeys.add(it) }
            m.requestId?.takeIf { it.isNotBlank() }?.let { serverUserKeys.add(it) }
        }

        val out = ArrayList<ChatItem>(server.size + outgoing.size + remoteSteers.size)
        for (m in server) out += fromServer(m)

        for (o in outgoing) {
            val durable = (o.clientMessageId.isNotBlank() && serverUserKeys.contains(o.clientMessageId)) ||
                (o.requestId != null && serverUserKeys.contains(o.requestId))
            if (durable) continue
            if (o.status == OutgoingStatus.QUEUED) continue
            out += fromOutgoing(o)
        }

        val historyUserRequestIds = server.filter { it.role == "user" }
            .mapNotNull { it.requestId }.toSet()
        for (s in remoteSteers) {
            if (s.requestId != null && historyUserRequestIds.contains(s.requestId)) continue
            out += fromOutgoing(s)
        }

        out.sortBy { it.createdAt }
        return out
    }

    fun fromServer(m: UiMessage): ChatItem = ChatItem(
        id = "srv:${m.id}",
        role = m.role,
        text = m.text,
        createdAt = m.createdAt,
        status = m.status,
        requestId = m.requestId,
        clientMessageId = m.clientMessageId,
        steer = m.requestId?.startsWith("steer:") == true,
        local = false,
        modelLabel = m.model?.label,
        toolName = m.tool?.name,
        toolFailed = m.tool?.status == "failed",
        errorCode = m.errorCode,
        hostSource = m.hostSource,
    )

    fun fromOutgoing(o: OutgoingMessage): ChatItem = ChatItem(
        id = "local:${o.clientMessageId}",
        role = "user",
        text = o.text,
        createdAt = o.createdAt,
        status = when (o.status) {
            OutgoingStatus.SENDING -> "sending"
            OutgoingStatus.QUEUED -> "queued"
            OutgoingStatus.RUNNING -> "running"
            OutgoingStatus.STEER -> "steer"
            OutgoingStatus.DONE -> "complete"
            OutgoingStatus.FAILED -> "failed"
        },
        requestId = o.requestId,
        clientMessageId = o.clientMessageId,
        steer = o.steer || o.status == OutgoingStatus.STEER ||
            (o.requestId?.startsWith("steer:") == true),
        local = true,
        errorCode = o.error,
    )

    /** POST /messages 202 landed: stamp the server requestId, keep optimistic row visible. */
    fun markSubmitted(o: OutgoingMessage, requestId: String): OutgoingMessage =
        o.copy(requestId = requestId, status = OutgoingStatus.QUEUED)

    /** steer 202 accepted: re-key to `steer:<clientMessageId>`, mark done —原 request 收尾不归它管. */
    fun markSteerAccepted(o: OutgoingMessage, steerId: String): OutgoingMessage =
        o.copy(requestId = steerId, status = OutgoingStatus.DONE, steer = true)

    /**
     * `request.steered` replay/echo for our own optimistic steer: fill in requestId,
     * never insert a duplicate row.
     */
    fun markSteerEcho(o: OutgoingMessage, steerId: String): OutgoingMessage =
        o.copy(requestId = steerId, status = OutgoingStatus.DONE, steer = true)

    /**
     * `queue.changed` rollback: a clientMessageId we believed steered re-appeared in the
     * server queue — revert it to a queued row (spec §5.2 回退对账).
     */
    fun reconcileWithQueue(
        outgoing: List<OutgoingMessage>,
        queue: List<QueuedRequest>,
    ): List<OutgoingMessage> {
        val byClientId = queue.associateBy { it.clientMessageId }
        return outgoing.map { o ->
            val row = byClientId[o.clientMessageId]
            when {
                row == null -> o
                o.steer || o.requestId?.startsWith("steer:") == true ->
                    o.copy(steer = false, status = OutgoingStatus.QUEUED, requestId = row.requestId)
                else -> o.copy(status = OutgoingStatus.QUEUED, requestId = row.requestId)
            }
        }
    }

    /**
     * Should a send go to steer instead of POST /messages?
     * Per spec: only when an active request is `running`; queued/idle keep normal send.
     */
    fun shouldSteer(activeRequestId: String?, activeStatus: String?): Boolean =
        activeRequestId != null && activeStatus == "running"

    /** 409 on steer → retry the same clientMessageId as a normal message. */
    fun steerFallbackCodes(code: String): Boolean =
        code == "NO_ACTIVE_REQUEST" || code == "REQUEST_NOT_ACTIVE"

    /** Remote steer (from another client) → temporary live user row. */
    fun remoteSteerRow(
        steerId: String,
        clientMessageId: String,
        text: String,
        createdAt: Long,
    ): OutgoingMessage = OutgoingMessage(
        clientMessageId = "steer-remote:$steerId:$clientMessageId",
        text = text,
        createdAt = createdAt,
        requestId = steerId,
        status = OutgoingStatus.DONE,
        steer = true,
    )
}
