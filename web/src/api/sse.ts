import { ApiError, toApiError } from "./errors";
import { sseUrl } from "./client";

export type SseState = "connecting" | "open" | "reconnecting" | "closed";

export type ServerEvent = {
  event: string;
  data: unknown;
  id?: string;
};

export type SubscribeOptions = {
  baseUrl: string;
  signal: AbortSignal;
  onEvent: (event: ServerEvent) => void;
  onOpen?: () => void;
  onClose?: () => void;
  onState?: (state: SseState) => void;
  /**
   * Durable cursor of the last persisted notification event the client has seen (spec 02).
   * Sent as Last-Event-ID / ?after= on every connect so the server replays what was missed.
   * The caller initializes it from snapshot.latestEventId on first contact and advances it on
   * every id-carrying event; persisting it is the caller's job.
   */
  getCursor?: () => number | null;
  /** 测试注入；默认使用全局 fetch。 */
  fetchImpl?: typeof fetch;
  /** 测试注入：覆盖心跳超时毫秒数（默认 40s）。 */
  heartbeatTimeoutMs?: number;
};

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** 解析一个 SSE 事件块；注释（心跳）返回 null。 */
export function parseSseBlock(block: string): ServerEvent | null {
  const lines = block.split(/\r?\n/);
  let event = "message";
  let id: string | undefined;
  const dataLines: string[] = [];
  let hasField = false;

  for (const line of lines) {
    if (line === "" || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);

    if (field === "event") {
      event = value;
      hasField = true;
    } else if (field === "data") {
      dataLines.push(value);
      hasField = true;
    } else if (field === "id") {
      id = value;
      hasField = true;
    }
  }

  if (!hasField && dataLines.length === 0) return null;

  const raw = dataLines.join("\n");
  let data: unknown = raw;
  if (raw !== "") {
    try {
      data = JSON.parse(raw);
    } catch {
      data = raw;
    }
  } else {
    data = {};
  }

  return { event, data, ...(id !== undefined ? { id } : {}) };
}

/**
 * fetch + ReadableStream 实现的 SSE 订阅（EventSource 不能带 Authorization）。
 * 断线后按指数退避自动重连；调用方通过 AbortSignal 结束。
 */
export async function subscribeEvents(options: SubscribeOptions): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = sseUrl(options.baseUrl);
  let attempt = 0;

  const setState = (state: SseState) => options.onState?.(state);

  while (!options.signal.aborted) {
    setState(attempt === 0 ? "connecting" : "reconnecting");
    let response: Response;
    try {
      const cursor = options.getCursor?.() ?? null;
      response = await fetchImpl(cursor === null ? url : `${url}?after=${cursor}`, {
        method: "GET",
        headers: {
          Accept: "text/event-stream",
          "Cache-Control": "no-cache",
          ...(cursor === null ? {} : { "Last-Event-ID": String(cursor) }),
        },
        cache: "no-store",
        signal: options.signal,
      });
    } catch (error) {
      if (options.signal.aborted) {
        setState("closed");
        return;
      }
      const apiError = toApiError(error);
      if (apiError.code === "NETWORK_ERROR") {
        attempt += 1;
        await sleep(Math.min(1000 * 2 ** (attempt - 1), 15_000), options.signal);
        continue;
      }
      options.onClose?.();
      throw apiError;
    }

    if (!response.ok || !response.body) {
      attempt += 1;
      setState("reconnecting");
      await sleep(Math.min(1000 * 2 ** (attempt - 1), 15_000), options.signal);
      continue;
    }

    attempt = 0;
    setState("open");
    options.onOpen?.();

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    // Watchdog (spec 02 §3.3): any byte — heartbeat comment included — proves the connection is
    // alive; 40s of silence means a half-open socket the OS will never report, so cut it and
    // reconnect instead of waiting for the user to reopen the window.
    const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 40_000;
    let watchdog: number | undefined;
    let watchdogFired = false;
    const armWatchdog = () => {
      if (watchdog !== undefined) window.clearTimeout(watchdog);
      watchdog = window.setTimeout(() => {
        watchdogFired = true;
        void reader.cancel().catch(() => undefined);
      }, heartbeatTimeoutMs);
    };
    armWatchdog();

    // 只规范化新解码的 chunk：历史上 `buffer = buffer.replace(/\r\n/g,"\n")`
    // 每次都对整段缓冲重做分配，是 O(N²) 复制。tailCR 处理 \r\n 被切到
    // 两个 chunk 边界的情形（末尾的 \r 先扣下，等下一片拼回再统一替换）。
    let tailCR = false;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        armWatchdog();
        let chunk = decoder.decode(value, { stream: true });
        if (tailCR) {
          chunk = `\r${chunk}`;
          tailCR = false;
        }
        if (chunk.endsWith("\r")) {
          tailCR = true;
          chunk = chunk.slice(0, -1);
        }
        buffer += chunk.replace(/\r\n/g, "\n");

        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const parsed = parseSseBlock(block);
          if (parsed) options.onEvent(parsed);
          boundary = buffer.indexOf("\n\n");
        }
      }
    } catch (error) {
      if (options.signal.aborted) {
        setState("closed");
        options.onClose?.();
        return;
      }
      void error;
    } finally {
      if (watchdog !== undefined) window.clearTimeout(watchdog);
      watchdog = undefined;
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
      void watchdogFired;
    }

    if (options.signal.aborted) {
      setState("closed");
      options.onClose?.();
      return;
    }

    options.onClose?.();
    attempt += 1;
    setState("reconnecting");
    await sleep(Math.min(1000 * 2 ** (attempt - 1), 15_000), options.signal);
  }

  setState("closed");
}
