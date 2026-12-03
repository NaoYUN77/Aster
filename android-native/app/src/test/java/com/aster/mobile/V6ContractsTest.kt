package com.aster.mobile

import com.aster.mobile.net.ConnectorOAuthConfig
import com.aster.mobile.net.ConnectorOAuthCompleteResponse
import com.aster.mobile.net.McpImportResponse
import com.aster.mobile.net.McpServerDeleteResponse
import com.aster.mobile.net.McpServerMutationResponse
import com.aster.mobile.net.McpServerUpsertRequest
import com.aster.mobile.net.McpTestResponse
import com.aster.mobile.net.McpServersResponse
import com.aster.mobile.net.PikoJson
import com.aster.mobile.net.ServerEvent
import com.aster.mobile.net.ServerEventParser
import com.aster.mobile.net.SkillDeleteResponse
import com.aster.mobile.net.SkillDetailResponse
import com.aster.mobile.net.SkillsListResponse
import com.aster.mobile.ui.CONNECTOR_IDS
import kotlinx.serialization.encodeToString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * v6 wire-contract tolerance — the new MCP hot-reload CRUD, skills index and
 * connector OAuth-config endpoints must decode drifted payloads to defaults so
 * an older APK never crashes against a newer gateway (and vice versa).
 */
class V6ContractsTest {

    @Test
    fun `mcp server summary carries stdio fields and tolerates drift`() {
        val m = PikoJson.decodeFromString<McpServersResponse>(
            """
            {"items":[{"name":"local-fs","transport":"stdio","command":"npx",
              "args":["-y","@scope/fs"],"envKeys":["HOME"],"headers":{"X-Token":"***"},
              "available":true,"toolCount":7,"futureField":{"deep":true}}]}
            """.trimIndent(),
        )
        val s = m.items[0]
        assertEquals("local-fs", s.name)
        assertEquals("stdio", s.transport)
        assertEquals("npx", s.command)
        assertEquals(listOf("-y", "@scope/fs"), s.args)
        assertEquals(listOf("HOME"), s.envKeys)
        assertEquals("***", s.headers?.get("X-Token"))
        assertTrue(PikoJson.decodeFromString<McpServersResponse>("""{}""").items.isEmpty())
    }

    @Test
    fun `mcp create patch delete responses carry server and items`() {
        val mut = PikoJson.decodeFromString<McpServerMutationResponse>(
            """{"server":{"name":"web","transport":"http","url":"https://m.x/sse"},
                "items":[{"name":"web"}],"extra":[]}"""
        )
        assertEquals("web", mut.server.name)
        assertEquals(1, mut.items.size)

        val del = PikoJson.decodeFromString<McpServerDeleteResponse>(
            """{"deleted":true,"name":"web","items":[],"future":1}"""
        )
        assertTrue(del.deleted)
        assertEquals("web", del.name)
    }

    @Test
    fun `mcp import and test responses tolerate drift`() {
        val imp = PikoJson.decodeFromString<McpImportResponse>(
            """{"imported":["a","b"],"items":[{"name":"a"},{"name":"b"}],"junk":null}"""
        )
        assertEquals(listOf("a", "b"), imp.imported)

        val test = PikoJson.decodeFromString<McpTestResponse>(
            """{"ok":true,"latencyMs":88,"toolCount":3,"message":"hi","weird":{}}"""
        )
        assertTrue(test.ok)
        assertEquals(88, test.latencyMs)
        assertEquals(3, test.toolCount)

        val failed = PikoJson.decodeFromString<McpTestResponse>(
            """{"ok":false,"latencyMs":12,"message":"refused"}"""
        )
        assertFalse(failed.ok)
        assertNull(failed.toolCount)
    }

    @Test
    fun `mcp upsert request encodes the locked contract shape`() {
        val body = PikoJson.encodeToString(
            McpServerUpsertRequest(
                name = "web",
                transport = "http",
                url = "https://m.x/sse",
                headers = mapOf("X-Key" to "v1"),
                oauth = true,
            )
        )
        assertTrue(body.contains("\"name\":\"web\""))
        assertTrue(body.contains("\"transport\":\"http\""))
        assertTrue(body.contains("\"oauth\":true"))
        // Absent optionals are elided, never emitted as nulls.
        assertFalse(body.contains("\"command\""))
        assertFalse(body.contains("\"env\""))
    }

    @Test
    fun `skills list detail and delete tolerate drift`() {
        val list = PikoJson.decodeFromString<SkillsListResponse>(
            """
            {"enabled":true,"dir":"/data/skills",
             "items":[{"name":"pdf-tools","description":"PDF 转换",
               "files":["SKILL.md","run.sh"],"updatedAt":"2026-01-01T00:00:00Z","new":1}]}
            """.trimIndent(),
        )
        assertTrue(list.enabled)
        assertEquals("pdf-tools", list.items[0].name)
        assertEquals(2, list.items[0].files.size)

        val detail = PikoJson.decodeFromString<SkillDetailResponse>(
            """{"name":"pdf-tools","body":"# PDF\n正文","files":["SKILL.md"],"junk":[]}"""
        )
        assertTrue(detail.body.startsWith("# PDF"))

        val del = PikoJson.decodeFromString<SkillDeleteResponse>(
            """{"deleted":true,"name":"pdf-tools","items":[],"future":{}}"""
        )
        assertTrue(del.deleted)

        // Bare payloads decode to defaults — reload response shares the list shape.
        val bare = PikoJson.decodeFromString<SkillsListResponse>("""{}""")
        assertFalse(bare.enabled)
        assertTrue(bare.items.isEmpty())
    }

    @Test
    fun `eleven official connectors keep a stable order`() {
        val ids = CONNECTOR_IDS.map { it.first }
        assertEquals(
            listOf(
                "github", "gmail", "google_calendar", "google_drive", "outlook",
                "linear", "notion", "feishu", "slack", "discord", "spotify",
            ),
            ids,
        )
    }

    @Test
    fun `connector oauth config tolerates drift and omits secrets`() {
        val c = PikoJson.decodeFromString<ConnectorOAuthConfig>(
            """
            {"provider":"github","configured":true,"source":"stored",
             "clientId":"cid_abc123","hasClientSecret":true,
             "callbackUrl":"https://host:8787/api/v1/connectors/oauth/callback","extra":9}
            """.trimIndent(),
        )
        assertTrue(c.configured)
        assertEquals("cid_abc123", c.clientId)
        assertTrue(c.hasClientSecret)
        assertTrue(c.callbackUrl.endsWith("/oauth/callback"))

        val done = PikoJson.decodeFromString<ConnectorOAuthCompleteResponse>(
            """{"connection":{"id":"c1","slug":"github","status":"connected"},"extra":null}"""
        )
        assertEquals("connected", done.connection.status)

        val bare = PikoJson.decodeFromString<ConnectorOAuthConfig>("""{}""")
        assertFalse(bare.configured)
        assertNull(bare.clientId)
    }

    @Test
    fun `skills changed event parses to a typed refresh signal`() {
        assertTrue(ServerEventParser.parse("skills.changed", "{}") is ServerEvent.SkillsChanged)
        assertTrue(ServerEventParser.parse("skills.changed", "[]") is ServerEvent.SkillsChanged)
    }
}
