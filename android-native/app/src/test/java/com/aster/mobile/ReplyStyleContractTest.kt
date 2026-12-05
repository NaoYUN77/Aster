package com.aster.mobile

import com.aster.mobile.net.PikoJson
import com.aster.mobile.net.ReplyStyleResponse
import com.aster.mobile.net.UpdateReplyStyleRequest
import kotlinx.serialization.encodeToString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * `/api/v1/settings/style` wire contract: default values, tolerance for
 * unknown fields, and the exact PUT body shape the server validates.
 */
class ReplyStyleContractTest {

    @Test
    fun `reply style response decodes with defaults and tolerates drift`() {
        val bare = PikoJson.decodeFromString<ReplyStyleResponse>("""{}""")
        assertEquals("crisp", bare.preset)
        assertEquals("", bare.customInstructions)
        assertNull(bare.updatedAt)
        assertTrue(bare.presets.isEmpty())

        val full = PikoJson.decodeFromString<ReplyStyleResponse>(
            """{
                "preset":"minimal",
                "customInstructions":"技术问题直接给命令",
                "updatedAt":"2026-01-01T00:00:00.000Z",
                "presets":[
                    {"id":"crisp","label":"利落","summary":"锋利干练"},
                    {"id":"minimal","label":"极简","summary":"电报风"},
                    {"id":"neutral","label":"平实","summary":"冷静专业"},
                    {"id":"detailed","label":"详尽","summary":"深度解析"}
                ],
                "futureField":{"x":1}
            }"""
        )
        assertEquals("minimal", full.preset)
        assertEquals("技术问题直接给命令", full.customInstructions)
        assertEquals(4, full.presets.size)
        assertEquals("详尽", full.presets[3].label)
    }

    @Test
    fun `update request encodes the exact validated shape`() {
        val body = PikoJson.encodeToString(
            UpdateReplyStyleRequest(preset = "detailed", customInstructions = "少废话")
        )
        val decoded = PikoJson.decodeFromString<UpdateReplyStyleRequest>(body)
        assertEquals("detailed", decoded.preset)
        assertEquals("少废话", decoded.customInstructions)
        assertTrue(body.contains("\"preset\":\"detailed\""))
        assertTrue(body.contains("\"customInstructions\":\"少废话\""))
    }
}
