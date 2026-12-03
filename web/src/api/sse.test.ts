import { describe, expect, it, vi } from "vitest";
import { subscribeEvents, type ServerEvent } from "./sse";

// sse.ts 面向浏览器，内部用 window.setTimeout；node 测试环境补一个等价全局。
vi.stubGlobal("window", {
  setTimeout: globalThis.setTimeout.bind(globalThis),
  clearTimeout: globalThis.clearTimeout.bind(globalThis),
});

function streamResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

async function collect(chunks: string[], expectedEvents: number): Promise<ServerEvent[]> {
  const controller = new AbortController();
  const received: ServerEvent[] = [];
  const fetchImpl = vi.fn(async () => streamResponse(chunks));
  const done = subscribeEvents({
    baseUrl: "https://aster.test",
    signal: controller.signal,
    fetchImpl,
    onEvent: (event) => {
      received.push(event);
      if (received.length >= expectedEvents) {
        queueMicrotask(() => controller.abort());
      }
    },
  });
  // 流读完后订阅循环进入重连退避；给一小段真实时间再中止。
  setTimeout(() => controller.abort(), 80);
  await done;
  return received;
}

describe("subscribeEvents 增量 \\r\\n 规范化（防 O(N²) 缓冲复制）", () => {
  it("单 chunk 内 CRLF 分隔的事件正常解析", async () => {
    const events = await collect(
      ['event: a\ndata: {"v":1}\r\n\r\n', 'event: b\ndata: {"v":2}\r\n\r\n'],
      2,
    );
    expect(events.map((e) => e.event)).toEqual(["a", "b"]);
    expect(events[0]!.data).toEqual({ v: 1 });
    expect(events[1]!.data).toEqual({ v: 2 });
  });

  it("\\r\\n 被切到两个 chunk 边界时仍能拼回并正确切分事件块", async () => {
    const events = await collect(
      [
        // 事件边界 "\r\n\r\n" 的第二个 \r\n 被切开：chunk1 末尾残留半个 "\r"。
        'data: {"v":1}\r\n\r',
        '\ndata: {"v":2}\r\n\r\n',
      ],
      2,
    );
    expect(events).toHaveLength(2);
    expect(events[0]!.data).toEqual({ v: 1 });
    expect(events[1]!.data).toEqual({ v: 2 });
  });

  it("\\r\\n 的 \\r 与 \\n 分属两个 chunk 时事件边界不丢失", async () => {
    const events = await collect(
      [
        'data: {"v":1}\r\n\r\n',
        'data: {"v":2}\r\n\r', // 末尾 \r 扣下
        '\ndata: {"v":3}\r\n\r\n',
      ],
      3,
    );
    expect(events).toHaveLength(3);
    expect(events.map((e) => (e.data as { v: number }).v)).toEqual([1, 2, 3]);
  });

  it("混合 LF 与 CRLF 时解析一致，id/event 字段保留", async () => {
    const events = await collect(
      ['id: 7\nevent: snapshot\ndata: {"ok":true}\r\n\r\ndata: plain\n\n'],
      2,
    );
    expect(events[0]).toMatchObject({ event: "snapshot", id: "7" });
    expect(events[0]!.data).toEqual({ ok: true });
    expect(events[1]!.data).toBe("plain");
  });
});
