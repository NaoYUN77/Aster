package com.aster.mobile;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;

import org.junit.Test;

import java.util.ArrayList;
import java.util.List;

public class SseEventParserTest {

    private static final class Frame {
        String event;
        String data;
        long id;
        Frame(String e, String d, long i) { event = e; data = d; id = i; }
    }

    private static List<Frame> feed(String... lines) {
        SseEventParser parser = new SseEventParser();
        List<Frame> out = new ArrayList<>();
        for (String line : lines) {
            parser.feedLine(line, (event, data, id) -> out.add(new Frame(event, data, id)));
        }
        parser.flush((event, data, id) -> out.add(new Frame(event, data, id)));
        return out;
    }

    @Test
    public void parsesEventDataAndId() {
        List<Frame> frames = feed(
            "event: host.message",
            "id: 42",
            "data: {\"message\":{\"id\":\"m1\",\"text\":\"hi\"}}",
            ""
        );
        assertEquals(1, frames.size());
        assertEquals("host.message", frames.get(0).event);
        assertEquals(42L, frames.get(0).id);
    }

    @Test
    public void joinsMultiLineData() {
        List<Frame> frames = feed(
            "data: first",
            "data: second",
            ""
        );
        assertEquals(1, frames.size());
        assertEquals("first\nsecond", frames.get(0).data);
        assertEquals("message", frames.get(0).event);
    }

    @Test
    public void skipsHeartbeatCommentsAndNonNumericIds() {
        List<Frame> frames = feed(
            ": heartbeat",
            "id: abc",
            "data: {}",
            ""
        );
        assertEquals(1, frames.size());
        assertEquals(-1L, frames.get(0).id);
    }

    @Test
    public void extractAlert_hostMessage() {
        SseEventParser.AlertPayload reminder = SseEventParser.extractAlert(
            "host.message",
            "{\"message\":{\"id\":\"m9\",\"text\":\"hello  world\"},\"source\":\"reminder\"}"
        );
        assertNotNull(reminder);
        assertEquals("Piko 提醒", reminder.title);
        assertEquals("host:m9", reminder.dedupKey);
        assertEquals("hello world", reminder.body);

        SseEventParser.AlertPayload routine = SseEventParser.extractAlert(
            "host.message",
            "{\"message\":{\"id\":\"m10\",\"text\":\"早报已生成\"},\"source\":\"routine\"}"
        );
        assertNotNull(routine);
        assertEquals("Piko 定时任务", routine.title);
        assertEquals("host:m10", routine.dedupKey);

        SseEventParser.AlertPayload watch = SseEventParser.extractAlert(
            "host.message",
            "{\"message\":{\"id\":\"m11\",\"text\":\"接口恢复\"},\"source\":\"watch\"}"
        );
        assertNotNull(watch);
        assertEquals("Piko 监控动态", watch.title);
        assertEquals("host:m11", watch.dedupKey);
    }

    @Test
    public void extractAlert_approval() {
        SseEventParser.AlertPayload alert = SseEventParser.extractAlert(
            "approval.requested",
            "{\"id\":\"a1\",\"toolName\":\"exec\",\"caller\":{\"kind\":\"main\",\"conversationId\":\"c\"}}"
        );
        assertNotNull(alert);
        assertEquals("需要你审批", alert.title);
        assertEquals("approval:a1", alert.dedupKey);
    }

    @Test
    public void extractAlert_credentialRequest() {
        SseEventParser.AlertPayload alert = SseEventParser.extractAlert(
            "credential.request",
            "{\"requestId\":\"cr1\",\"provider\":\"github\",\"tool\":\"list_prs\"}"
        );
        assertNotNull(alert);
        assertEquals("需要凭据授权", alert.title);
        assertEquals("cred:cr1", alert.dedupKey);
        assertEquals("github · list_prs", alert.body);
    }

    @Test
    public void extractAlert_browserHandoff() {
        SseEventParser.AlertPayload withTitle = SseEventParser.extractAlert(
            "browser.handoff.requested",
            "{\"handoff\":{\"id\":\"h1\",\"title\":\"请完成短信验证\",\"url\":\"https://example.com/login\"}}"
        );
        assertNotNull(withTitle);
        assertEquals("浏览器需要你接管", withTitle.title);
        assertEquals("请完成短信验证", withTitle.body);
        assertEquals("handoff:h1", withTitle.dedupKey);

        SseEventParser.AlertPayload fallback = SseEventParser.extractAlert(
            "browser.handoff.requested",
            "{\"handoff\":{\"id\":\"h2\",\"title\":\"\",\"url\":\"\"}}"
        );
        assertNotNull(fallback);
        assertEquals("浏览器需要你接管", fallback.title);
        assertEquals("请打开 Piko 完成页面验证", fallback.body);
        assertEquals("handoff:h2", fallback.dedupKey);
    }

    @Test
    public void extractAlert_secretInjection() {
        SseEventParser.AlertPayload nested = SseEventParser.extractAlert(
            "secret.injection.requested",
            "{\"request\":{\"id\":\"s1\",\"purpose\":\"填写 OpenAI API Key\"}}"
        );
        assertNotNull(nested);
        assertEquals("需要安全凭据", nested.title);
        assertEquals("填写 OpenAI API Key", nested.body);
        assertEquals("secret:s1", nested.dedupKey);

        SseEventParser.AlertPayload flatFallback = SseEventParser.extractAlert(
            "secret.injection.requested",
            "{\"id\":\"s2\"}"
        );
        assertNotNull(flatFallback);
        assertEquals("需要安全凭据", flatFallback.title);
        assertEquals("请打开 Piko 授权凭据", flatFallback.body);
        assertEquals("secret:s2", flatFallback.dedupKey);
    }

    @Test
    public void extractAlert_requestDone() {
        SseEventParser.AlertPayload assistant = SseEventParser.extractAlert(
            "request.done",
            "{\"requestId\":\"req-7\",\"message\":{\"id\":\"m7\",\"role\":\"assistant\",\"text\":\"任务已完成\"}}"
        );
        assertNotNull(assistant);
        assertEquals("Piko 已回复", assistant.title);
        assertEquals("任务已完成", assistant.body);
        assertEquals("reply:req-7", assistant.dedupKey);

        // Skip non-assistant, blank text, or missing message.
        assertNull(SseEventParser.extractAlert(
            "request.done",
            "{\"requestId\":\"req-8\",\"message\":{\"id\":\"m8\",\"role\":\"user\",\"text\":\"hi\"}}"
        ));
        assertNull(SseEventParser.extractAlert(
            "request.done",
            "{\"requestId\":\"req-9\",\"message\":{\"id\":\"m9\",\"role\":\"assistant\",\"text\":\"   \"}}"
        ));
        assertNull(SseEventParser.extractAlert(
            "request.done",
            "{\"requestId\":\"req-10\"}"
        ));
    }

    @Test
    public void extractAlert_ignoresUnknownAndMalformed() {
        assertNull(SseEventParser.extractAlert("queue.changed", "{\"items\":[]}"));
        assertNull(SseEventParser.extractAlert("host.message", "not json"));
        assertNull(SseEventParser.extractAlert(null, "{}"));
        assertNull(SseEventParser.extractAlert("host.message", ""));
    }
}
