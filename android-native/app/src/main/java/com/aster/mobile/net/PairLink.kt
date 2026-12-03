package com.aster.mobile.net

import java.net.URI
import java.net.URLDecoder

/**
 * Pairing input parsing. Accepts either:
 * - an `aster://pair?net=<name>&secret=<secret>&peer=<tcp://host:port>&target=<mesh-ip:8787>`
 *   link handed to the EasyTier JNI bridge, or
 * - a direct server root URL (`http://127.0.0.1:8787`, `https://host`) for the
 *   mock-server / already-tunnelled path.
 *
 * Pure JVM (java.net only) so the state machine is unit-testable without Android.
 */
object PairLink {

    sealed interface Parsed {
        /** EasyTier pairing link — start the userspace tunnel first. */
        data class EasyTier(val pairLink: String, val network: String?) : Parsed
        /** Direct base URL the REST/SSE client can hit without a tunnel. */
        data class Direct(val baseUrl: String) : Parsed
    }

    class ParseException(message: String) : Exception(message)

    /** Normalize user input into a [Parsed]; throws [ParseException] on garbage. */
    fun parse(raw: String): Parsed {
        // Trim whitespace and any wrapping quotes the clipboard may have picked
        // up (chat apps often quote pasted links).
        val input = raw.trim()
            .removeSurrounding("\"")
            .removeSurrounding("'")
            .trim()
        if (input.isEmpty()) throw ParseException("配对链接不能为空")

        if (input.startsWith("aster://")) {
            val uri = try {
                URI(input)
            } catch (e: Exception) {
                throw ParseException("配对链接格式不正确")
            }
            if (uri.host != "pair" && !uri.path.orEmpty().contains("pair")) {
                throw ParseException("不是有效的 aster://pair 链接")
            }
            val params = queryParams(uri.rawQuery)
            val secret = params["secret"]
            if (secret.isNullOrBlank()) throw ParseException("配对链接缺少 secret 参数")
            return Parsed.EasyTier(pairLink = input, network = params["net"])
        }

        val withScheme = if (input.contains("://")) input else "https://$input"
        val uri = try {
            URI(withScheme)
        } catch (e: Exception) {
            throw ParseException("服务器地址格式不正确")
        }
        val scheme = uri.scheme?.lowercase()
        if (scheme != "http" && scheme != "https") {
            throw ParseException("仅支持 http(s) 地址或 aster://pair 链接")
        }
        val host = uri.host ?: throw ParseException("服务器地址缺少主机名")
        val loopback = host == "127.0.0.1" || host == "localhost" || host == "::1" || host == "[::1]"
        if (scheme == "http" && !loopback) {
            throw ParseException("远程地址必须使用 https；仅环回地址允许 http")
        }
        val normalized = withScheme.trimEnd('/')
        return Parsed.Direct(normalized)
    }

    /**
     * Live green preview line under the pair field, mirroring the web
     * ServerAddressForm: `已识别配对链接 · 网络 <net> · <target>`.
     * Returns null when the input doesn't contain a recognizable pair link.
     */
    fun previewLine(raw: String): String? {
        val token = extractToken(raw) ?: return null
        val uri = try {
            URI(token)
        } catch (e: Exception) {
            return null
        }
        val params = queryParams(uri.rawQuery)
        val net = params["net"]?.takeIf { it.isNotBlank() } ?: return null
        val target = params["target"]?.takeIf { it.isNotBlank() }
            ?: params["peer"]?.takeIf { it.isNotBlank() }
            ?: return null
        return "已识别配对链接 · 网络 $net · $target"
    }

    /** Pull the first `aster://pair…` token out of a paste (may include banner text). */
    private fun extractToken(input: String): String? {
        val start = input.lowercase().indexOf("aster://pair")
        if (start < 0) return null
        val rest = input.substring(start)
        val match = Regex("""^[^\s|('">\]]+""").find(rest) ?: return null
        return match.value.trimEnd('.', ',', ';', ')')
    }

    private fun queryParams(rawQuery: String?): Map<String, String> {
        if (rawQuery.isNullOrBlank()) return emptyMap()
        val out = LinkedHashMap<String, String>()
        for (pair in rawQuery.split('&')) {
            val idx = pair.indexOf('=')
            val key = if (idx >= 0) pair.substring(0, idx) else pair
            val value = if (idx >= 0) pair.substring(idx + 1) else ""
            out[urlDecode(key)] = urlDecode(value)
        }
        return out
    }

    private fun urlDecode(value: String): String =
        try {
            URLDecoder.decode(value, "UTF-8")
        } catch (e: Exception) {
            value
        }
}
