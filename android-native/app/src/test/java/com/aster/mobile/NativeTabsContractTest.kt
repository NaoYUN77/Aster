package com.aster.mobile

import com.aster.mobile.net.AutomationsResponse
import com.aster.mobile.net.ConnectorListResponse
import com.aster.mobile.net.McpServersResponse
import com.aster.mobile.net.ModelRoutingResponse
import com.aster.mobile.net.PikoJson
import com.aster.mobile.net.ProvidersListResponse
import com.aster.mobile.net.SavedSecretsResponse
import com.aster.mobile.net.UsageSummaryResponse
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Wire-contract tolerance for every DTO added by the native-tabs port:
 * unknown/missing fields must decode to defaults so the app never crashes on
 * schema drift between the gateway and an older APK.
 */
class NativeTabsContractTest {

    @Test
    fun `usage summary tolerates empty and drifted payloads`() {
        val bare = PikoJson.decodeFromString<UsageSummaryResponse>("""{}""")
        assertEquals("1d", bare.range)
        assertTrue(bare.trend.isEmpty())
        assertTrue(bare.byModel.isEmpty())

        val drifted = PikoJson.decodeFromString<UsageSummaryResponse>(
            """
            {"range":"7d","timezone":"Asia/Shanghai","future":42,
             "totals":{"totalTokens":1234,"calls":9,"unknown":true},
             "bySource":[{"source":"main","totalTokens":100,"newField":{}}],
             "recentCalls":[{"modelId":"gpt-x","source":"subagent","durationMs":12,"junk":[]}]}
            """.trimIndent(),
        )
        assertEquals("7d", drifted.range)
        assertEquals(1234, drifted.totals.totalTokens)
        assertEquals(9, drifted.totals.calls)
        assertEquals("main", drifted.bySource[0].source)
        assertEquals("gpt-x", drifted.recentCalls[0].modelId)
    }

    @Test
    fun `connectors list tolerates drift`() {
        val bare = PikoJson.decodeFromString<ConnectorListResponse>("""{}""")
        assertTrue(bare.providers.isEmpty())
        assertTrue(bare.connections.isEmpty())

        val c = PikoJson.decodeFromString<ConnectorListResponse>(
            """
            {"providers":[{"provider":"github","displayName":"GitHub","defaultScopes":["repo"],"extra":1}],
             "connections":[{"id":"c1","slug":"github","status":"connected","accountLabel":"@me","brandNew":null}]}
            """.trimIndent(),
        )
        assertEquals("github", c.providers[0].provider)
        assertEquals("GitHub", c.providers[0].displayName)
        assertEquals("connected", c.connections[0].status)
        assertEquals("@me", c.connections[0].accountLabel)
    }

    @Test
    fun `mcp servers tolerate drift`() {
        val m = PikoJson.decodeFromString<McpServersResponse>(
            """{"items":[{"name":"fs","transport":"stdio","toolCount":3,"hasOAuth":false,"weird":{"a":[1]}}]}"""
        )
        assertEquals("fs", m.items[0].name)
        assertEquals(3, m.items[0].toolCount)
        assertTrue(PikoJson.decodeFromString<McpServersResponse>("""{}""").items.isEmpty())
    }

    @Test
    fun `secrets list tolerates drift`() {
        val s = PikoJson.decodeFromString<SavedSecretsResponse>(
            """{"secrets":[{"id":"s1","purpose":"openai key","createdAt":"2025-01-01T00:00:00Z","future":1}]}"""
        )
        assertEquals("s1", s.secrets[0].id)
        assertEquals("openai key", s.secrets[0].purpose)
        assertTrue(PikoJson.decodeFromString<SavedSecretsResponse>("""{}""").secrets.isEmpty())
    }

    @Test
    fun `providers list tolerates drift`() {
        val p = PikoJson.decodeFromString<ProvidersListResponse>(
            """
            {"items":[{"id":"openai-main","label":"OpenAI","source":"dynamic","enabled":true,
             "baseUrl":"https://api.openai.com/v1","defaultApi":"openai-completions",
             "auth":{"type":"api_key","hasCredential":true},
             "models":[{"id":"gpt-5","name":"GPT-5","api":"openai-responses"}],
             "tomorrow":"yes"}]}
            """.trimIndent(),
        )
        val v = p.items[0]
        assertEquals("openai-main", v.id)
        assertEquals("dynamic", v.source)
        assertTrue(v.auth.hasCredential)
        assertEquals("gpt-5", v.models[0].id)
        assertTrue(PikoJson.decodeFromString<ProvidersListResponse>("""{}""").items.isEmpty())
    }

    @Test
    fun `model routing tolerates missing roles`() {
        val r = PikoJson.decodeFromString<ModelRoutingResponse>(
            """{"routing":{"chat":{"primary":{"provider":"p","modelId":"m"}}},"effective":"chat.primary"}"""
        )
        assertEquals("m", r.routing.chat.primary.modelId)
        assertNull(r.routing.subagent)
        assertEquals("chat.primary", r.effective)
    }

    @Test
    fun `automations tolerate partial sections`() {
        val a = PikoJson.decodeFromString<AutomationsResponse>(
            """
            {"routines":{"enabled":true,"paused":false,
              "items":[{"id":7,"title":"日报","mode":"agent","status":"active",
               "schedule":{"kind":"daily","spec":{"at":"09:00"}},"brandNew":true}]},
             "watchers":{"enabled":true,"items":[{"id":3,"kind":"http","target":"https://x","status":"active","future":null}]},
             "reminders":{"enabled":true,"items":[{"id":9,"content":"喝水","dueAt":"2025-01-01T10:00:00Z","status":"pending"}]},
             "totallyUnknown":[]}
            """.trimIndent(),
        )
        assertEquals("日报", a.routines.items[0].title)
        assertEquals("daily", a.routines.items[0].schedule?.kind)
        assertEquals("https://x", a.watchers.items[0].target)
        assertEquals("喝水", a.reminders.items[0].content)

        val bare = PikoJson.decodeFromString<AutomationsResponse>("""{}""")
        assertTrue(bare.routines.items.isEmpty())
        assertTrue(bare.watchers.items.isEmpty())
        assertTrue(bare.reminders.items.isEmpty())
    }
}
