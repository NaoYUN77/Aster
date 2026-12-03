package com.aster.mobile

import com.aster.mobile.net.HealthResponse
import com.aster.mobile.net.PikoJson
import com.aster.mobile.net.ServerEvent
import com.aster.mobile.net.ServerEventParser
import com.aster.mobile.net.UiMessage
import kotlinx.serialization.encodeToString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Wire-contract resilience: the codec must tolerate unknown fields, absent
 * fields and malformed payloads so release builds never die on schema drift
 * (R8 keeps every @Serializable DTO — these tests pin the decode behaviour).
 */
class PikoJsonToleranceTest {

    @Test
    fun `health response tolerates unknown and missing fields`() {
        val h = PikoJson.decodeFromString<HealthResponse>(
            """{"ok":true,"version":"0.2.1","extra":{"nested":[1,2,3]},"future":null}"""
        )
        assertTrue(h.ok)
        assertEquals("0.2.1", h.version)

        // Minimal body — defaults kick in instead of MissingFieldException.
        val bare = PikoJson.decodeFromString<HealthResponse>("""{}""")
        assertTrue(!bare.ok)
        assertEquals("", bare.version)
    }

    @Test
    fun `ui message tolerates drift both directions`() {
        val m = PikoJson.decodeFromString<UiMessage>(
            """{"id":"m1","role":"assistant","text":"ok","createdAt":5,"brandNewField":{"x":true}}"""
        )
        assertEquals("m1", m.id)
        assertEquals("complete", m.status)

        // Round-trip survives encode → decode even with nulls elided.
        val back = PikoJson.decodeFromString<UiMessage>(PikoJson.encodeToString(m))
        assertEquals(m, back)
    }

    @Test
    fun `real world events never crash the parser`() {
        // A full snapshot frame the way the server actually emits it.
        val snapshot = ServerEventParser.parse(
            "snapshot",
            """{"activeRequest":null,"queue":[],"modelVersion":null,"pendingApprovals":[],
                "activeSubagents":[],"latestEventId":12,"live":null,"browser":null,
                "pendingSecretInjections":[],"serverClock":1700000000000}"""
        )
        assertTrue(snapshot is ServerEvent.Snapshot)

        // Garbage / wrong-shaped payloads collapse to Ignored, never throw.
        assertTrue(ServerEventParser.parse("snapshot", """{"queue":"oops"}""") is ServerEvent.Ignored)
        assertTrue(ServerEventParser.parse("request.done", """{"message":"x"}""") is ServerEvent.Ignored)
        assertTrue(ServerEventParser.parse("live.stream", "[]") is ServerEvent.Ignored)
    }
}
