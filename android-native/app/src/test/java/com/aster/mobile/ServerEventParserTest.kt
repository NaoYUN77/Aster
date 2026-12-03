package com.aster.mobile

import com.aster.mobile.net.ServerEvent
import com.aster.mobile.net.ServerEventParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ServerEventParserTest {

    @Test
    fun `snapshot carries queue live approvals and browser`() {
        val raw = """
            {
              "activeRequest": {"requestId":"r1","status":"running"},
              "queue": [{"requestId":"r2","clientMessageId":"c2","text":"t","createdAt":1}],
              "latestEventId": 77,
              "live": {"running":true,"text":"hel","thinking":"","tools":[{"callId":"t1","name":"bash","status":"running"}],"compacting":false},
              "browser": {"configured":true,"connected":true,"mode":"agent_running","url":"https://x.dev","title":"t","viewport":{"width":1280,"height":800},"activeSubagentId":null,"steps":[],"pendingHandoff":null,"updatedAt":1},
              "pendingApprovals": [{"id":"a1","status":"pending","caller":{"kind":"main","conversationId":"c"},"toolName":"exec","args":{},"rule":"destructive_shell","reason":"r","categoryKey":"k","summary":"s","createdAt":"t","expiresAt":"t","resolvedAt":null,"decisionReason":null}],
              "pendingSecretInjections": [{"id":"s1","purpose":"login","targetDomains":["a.com"],"usage":"both","fields":[{"key":"pw","label":"PW","secret":true}],"requestedBy":"agent","createdAt":"t","expiresAt":1,"allowPersist":true}]
            }
        """.trimIndent()
        val ev = ServerEventParser.parse("snapshot", raw)
        assertTrue(ev is ServerEvent.Snapshot)
        val s = ev as ServerEvent.Snapshot
        assertEquals("r1", s.activeRequest?.requestId)
        assertEquals(1, s.queue?.size)
        assertEquals(77L, s.latestEventId)
        assertEquals(true, s.live?.running)
        assertEquals("agent_running", s.browser?.mode)
        assertEquals("a1", s.pendingApprovals?.first()?.id)
        assertEquals("s1", s.pendingSecretInjections?.first()?.id)
    }

    @Test
    fun `live stream full snapshot decodes`() {
        val ev = ServerEventParser.parse(
            "live.stream",
            """{"running":true,"text":"hi **bold**","thinking":"plan","model":"m1","tools":[],"compacting":true}"""
        )
        assertTrue(ev is ServerEvent.LiveStream)
        val l = (ev as ServerEvent.LiveStream).live
        assertEquals("hi **bold**", l.text)
        assertEquals("plan", l.thinking)
        assertEquals(true, l.compacting)
    }

    @Test
    fun `request done decodes ui message and usage`() {
        val ev = ServerEventParser.parse(
            "request.done",
            """{"requestId":"r1","message":{"id":"m1","role":"assistant","text":"ok","createdAt":5,"status":"complete"},"model":{"requested":{"id":"a","label":"A","kind":"primary"},"actual":{"id":"a","label":"A"},"kind":"primary","degraded":false}}"""
        )
        assertTrue(ev is ServerEvent.RequestDone)
        val d = ev as ServerEvent.RequestDone
        assertEquals("m1", d.message.id)
        assertEquals(false, d.usage.degraded)
    }

    @Test
    fun `steer events decode`() {
        val steered = ServerEventParser.parse(
            "request.steered",
            """{"requestId":"r1","steerId":"steer:c9","clientMessageId":"c9","text":"插话","createdAt":3}"""
        )
        assertTrue(steered is ServerEvent.RequestSteered)
        assertEquals("steer:c9", (steered as ServerEvent.RequestSteered).steerId)

        val done = ServerEventParser.parse(
            "steer.done",
            """{"requestId":"r1","steerId":"steer:c9","message":{"id":"m","role":"assistant","text":"t","createdAt":1,"status":"complete"}}"""
        )
        assertTrue(done is ServerEvent.SteerDone)
    }

    @Test
    fun `approval browser and secret events decode`() {
        assertTrue(
            ServerEventParser.parse(
                "browser.handoff.requested",
                """{"handoff":{"id":"h1","subagentId":null,"kind":"qr_scan","title":"t","message":"m","url":"u","snapshotDataUrl":null,"createdAt":"t","status":"pending"}}"""
            ) is ServerEvent.BrowserHandoffRequested
        )
        val resolved = ServerEventParser.parse(
            "secret.injection.resolved",
            """{"requestId":"s1","status":"submitted"}"""
        )
        assertTrue(resolved is ServerEvent.SecretInjectionResolved)
        assertEquals("submitted", (resolved as ServerEvent.SecretInjectionResolved).status)
    }

    @Test
    fun `unknown heartbeat and malformed events never crash`() {
        assertTrue(ServerEventParser.parse("heartbeat", "") is ServerEvent.Ignored)
        assertTrue(ServerEventParser.parse("future.event.v9", """{"x":1}""") is ServerEvent.Ignored)
        assertTrue(ServerEventParser.parse("request.done", "not-json") is ServerEvent.Ignored)
        assertTrue(ServerEventParser.parse("queue.changed", """{"items":"oops"}""") is ServerEvent.Ignored)
        // Unknown keys inside a known payload are ignored, not fatal.
        val ev = ServerEventParser.parse(
            "model.changed",
            """{"current":{"provider":"p","id":"m","name":"n","label":"L","kind":"manual","newField":42},"version":3}"""
        )
        assertTrue(ev is ServerEvent.ModelChanged)
        assertEquals("L", (ev as ServerEvent.ModelChanged).current.label)
    }
}
