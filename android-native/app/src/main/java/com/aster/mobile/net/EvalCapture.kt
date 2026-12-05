package com.aster.mobile.net

import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/**
 * Eval capture wire helpers — pure Kotlin so the tag list and body builder are
 * unit-testable on the JVM. The Bad Case chips mirror the web popover exactly;
 * keep both sides identical when adding a tag.
 */
val EVAL_BAD_CASE_TAGS: List<Pair<String, String>> = listOf(
    "forgot_memory" to "忘事",
    "too_verbose" to "太啰嗦",
    "too_eager" to "没确认就做",
    "wrong_tool" to "乱调工具",
    "lost_after_compaction" to "压缩失忆",
    "hallucinated" to "幻觉",
    "looping" to "死循环",
    "other" to "其他",
)

fun evalTagLabel(tag: String): String =
    EVAL_BAD_CASE_TAGS.firstOrNull { it.first == tag }?.second
        ?: when (tag) {
            "great_answer" -> "好回答"
            "missed_approval" -> "漏审批"
            "slow_or_expensive" -> "慢/贵"
            else -> tag
        }

/** POST /api/v1/evals/captures body — only non-empty optional fields hit the wire. */
fun evalCaptureBody(
    verdict: String,
    tags: List<String> = emptyList(),
    note: String? = null,
    messageId: String? = null,
    userInput: String? = null,
    assistantOutput: String? = null,
): String = buildJsonObject {
    put("verdict", verdict)
    if (tags.isNotEmpty()) putJsonArray("tags") { tags.forEach { add(it) } }
    if (!note.isNullOrBlank()) put("note", note.trim())
    if (!messageId.isNullOrBlank()) put("messageId", messageId)
    if (!userInput.isNullOrBlank()) put("userInput", userInput)
    if (!assistantOutput.isNullOrBlank()) put("assistantOutput", assistantOutput)
}.toString()
