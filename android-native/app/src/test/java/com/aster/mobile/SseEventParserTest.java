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
        SseEventParser.AlertPayload alert = SseEventParser.extractAlert(
            "host.message",
            "{\"message\":{\"id\":\"m9\",\"text\":\"hello  world\"},\"source\":\"reminder\"}"
        );
        assertNotNull(alert);
        assertEquals("Aster 提醒", alert.title);
        assertEquals("host:m9", alert.dedupKey);
        assertEquals("hello world", alert.body);
    }

    @Test
    public void extractAlert_approval() {
        SseEventParser.AlertPayload alert = SseEventParser.extractAlert(
            "approval.requested",
            "{\"id\":\"a1\",\"toolName\":\"exec\",\"caller\":{\"kind\":\"main\",\"conversationId\":\"c\"}}"
        );
        assertNotNull(alert);
        assertEquals("approval:a1", alert.dedupKey);
    }

    @Test
    public void extractAlert_ignoresUnknownAndMalformed() {
        assertNull(SseEventParser.extractAlert("queue.changed", "{\"items\":[]}"));
        assertNull(SseEventParser.extractAlert("host.message", "not json"));
        assertNull(SseEventParser.extractAlert(null, "{}"));
        assertNull(SseEventParser.extractAlert("host.message", ""));
    }
}
