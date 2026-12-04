package com.aster.mobile.net

import java.net.URI

/**
 * Pure helpers behind the minimal provider add/edit sheet — derive a stable
 * provider id + display label from a base URL, and map wire API ids to the
 * short labels used by chips and the 接口格式 picker. JVM-only (java.net) so the
 * logic is unit-testable without Android.
 */

/** Short human label for a provider API id (`defaultApi`). */
fun providerApiLabel(api: String): String = when (api) {
    "openai-completions" -> "Chat Completions"
    "openai-responses" -> "Responses"
    "anthropic-messages" -> "Anthropic"
    "google-generative-ai" -> "Gemini"
    else -> api
}

/** APIs that live behind the collapsed "其他格式" fold in the edit sheet. */
fun isSecondaryProviderApi(api: String): Boolean =
    api == "anthropic-messages" || api == "google-generative-ai"

private const val PROVIDER_ID_MAX = 24

/**
 * `id`/`label` for `POST /api/v1/providers`, derived from the base URL:
 * - label = `host` or `host:port` (e.g. `api.z.ai`, `127.0.0.1:11434`)
 * - id = lowercase slug of the label (`[^a-z0-9]+` → `-`, ≤24 chars), deduplicated
 *   against [existingIds] with `-2`, `-3`, …; falls back to `provider`.
 */
fun deriveProviderIdentity(baseUrl: String, existingIds: Set<String>): Pair<String, String> {
    val authority = extractAuthority(baseUrl.trim())
    val slug = authority.lowercase()
        .replace(Regex("[^a-z0-9]+"), "-")
        .trim('-')
        .let { if (it.length > PROVIDER_ID_MAX) it.take(PROVIDER_ID_MAX).trim('-') else it }
        .ifBlank { "provider" }
    var id = slug
    var suffix = 2
    while (id in existingIds) {
        id = "$slug-$suffix"
        suffix++
    }
    return id to authority.ifBlank { id }
}

/** `host[:port]` from a URL; a scheme is added when missing so bare hosts parse. */
private fun extractAuthority(raw: String): String {
    if (raw.isBlank()) return ""
    val withScheme = if (raw.contains("://")) raw else "https://$raw"
    runCatching { URI(withScheme) }.getOrNull()?.let { uri ->
        val host = uri.host.orEmpty()
        if (host.isNotBlank()) {
            return if (uri.port >= 0) "${host.lowercase()}:${uri.port}" else host.lowercase()
        }
    }
    // Regex fallback for authorities URI() rejects: strip scheme + userinfo,
    // then cut at the first path/query/fragment/whitespace character.
    return raw.substringAfter("://")
        .substringAfter('@')
        .substringBefore('/')
        .substringBefore('?')
        .substringBefore('#')
        .substringBefore(' ')
        .trim()
        .trimEnd(':')
        .lowercase()
}
