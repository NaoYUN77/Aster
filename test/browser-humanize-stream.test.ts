/**
 * AC-25 · AC-26 · AC-27 后端全链路回归：
 * - 拟人化操作引擎（三次贝塞尔移鼠、40~110ms 按压停顿、35~110ms 逐字键入与盲注零泄露、分段滚轮、humanize: false 快速模式）
 * - 提前 Page.screencastFrameAck、自适应 15→30fps 切换、动态 maxWidth 缩放
 * - WebSocket 二进制 JPEG 推流（/api/v1/browser/ws）鉴权/同源防护、cursor 遥测与人工接管隐藏 AI 光标
 * - docker-compose.yml Xvfb Headful Chromium 安全边界静态断言
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  CdpBrowserClient,
  type ScreencastOptions,
  type WebSocketLike,
} from "../src/browser/cdp-client.js";
import { BrowserHandoffService } from "../src/browser/handoff-service.js";
import {
  generateBezierPath,
  humanizedMoveAndClick,
  humanizedScroll,
  humanizedTypeText,
  type HumanizedMouseDriver,
} from "../src/browser/humanize.js";
import { BrowserSessionManager, BrowserLease } from "../src/browser/session-manager.js";
import { createBrowserTools } from "../src/browser/tools.js";
import type { BrowserCursorTelemetry } from "../src/browser/types.js";
import { EventHub } from "../src/http/events.js";
import { createWebServer } from "../src/http/server.js";
import { WebRequestStore } from "../src/http/store.js";
import { SecretInjectionVault } from "../src/secrets/injection-vault.js";

/* ------------------------------------------------------------------ */
/* AC-25: 拟人化操作引擎                                                */
/* ------------------------------------------------------------------ */

function seededRng(seed = 42): () => number {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 0xffffffff;
  };
}

test("AC-25: humanizedMoveAndClick follows cubic Bezier steps, pauses 40..110ms on press, emits cursor telemetry", async () => {
  const events: { type: string; x: number; y: number }[] = [];
  const delays: number[] = [];
  const cursors: BrowserCursorTelemetry[] = [];

  const driver: HumanizedMouseDriver = {
    viewport: { width: 1280, height: 800 },
    async dispatchMouse(type, x, y) {
      events.push({ type, x, y });
    },
    async typeText() {},
    async scroll() {},
  };

  const end = await humanizedMoveAndClick(
    driver,
    { x: 100, y: 120 },
    { x: 960, y: 520 },
    {
      label: "@e15 点击中",
      config: {
        enabled: true,
        rng: seededRng(7),
        sleep: async (ms) => {
          delays.push(ms);
        },
      },
      onCursor: (c) => cursors.push(c),
    },
  );

  assert.deepEqual(end, { x: 960, y: 520 });
  const moves = events.filter((e) => e.type === "mouseMoved");
  assert.ok(moves.length >= 6, `expected multi-step Bezier path, got ${moves.length}`);
  assert.deepEqual(moves[moves.length - 1], { type: "mouseMoved", x: 960, y: 520 });

  const pressIdx = events.findIndex((e) => e.type === "mousePressed");
  const releaseIdx = events.findIndex((e) => e.type === "mouseReleased");
  assert.ok(pressIdx > 0 && releaseIdx === pressIdx + 1);

  // Last delay is the press-to-release dwell pause (40..110ms).
  const dwell = delays[delays.length - 1]!;
  assert.ok(dwell >= 40 && dwell <= 110, `expected dwell in [40,110], got ${dwell}`);

  // Cursor telemetry carries normalized coordinates and click pulse.
  assert.ok(cursors.some((c) => c.clicking === true && c.visible === true));
  const lastCursor = cursors[cursors.length - 1]!;
  assert.equal(lastCursor.px, 960);
  assert.equal(lastCursor.py, 520);
  assert.ok(Math.abs(lastCursor.x - 960 / 1280) < 0.001);
  assert.ok(Math.abs(lastCursor.y - 520 / 800) < 0.001);
  assert.equal(lastCursor.clicking, false);
});

test("AC-25: humanizedTypeText types character-by-character (35..110ms) and NEVER leaks plaintext to telemetry", async () => {
  const secretValue = "MyUltraSecret!2026";
  const typedChars: string[] = [];
  const delays: number[] = [];
  const cursors: BrowserCursorTelemetry[] = [];

  const driver: HumanizedMouseDriver = {
    viewport: { width: 1280, height: 800 },
    async dispatchMouse() {},
    async typeText(text) {
      typedChars.push(text);
    },
    async typeChar(ch) {
      typedChars.push(ch);
    },
    async scroll() {},
  };

  await humanizedTypeText(driver, secretValue, {
    position: { x: 300, y: 200 },
    label: "安全盲填中",
    config: {
      enabled: true,
      rng: seededRng(13),
      sleep: async (ms) => {
        delays.push(ms);
      },
    },
    onCursor: (c) => cursors.push(c),
  });

  assert.equal(typedChars.length, secretValue.length);
  assert.equal(typedChars.join(""), secretValue);
  assert.equal(delays.length, secretValue.length - 1);
  for (const ms of delays) {
    assert.ok(ms >= 35 && ms <= 110, `expected keystroke delay in [35,110], got ${ms}`);
  }
  const telemetryJson = JSON.stringify(cursors);
  assert.equal(telemetryJson.includes(secretValue), false, "plaintext secret must never appear in cursor telemetry");
  assert.equal(telemetryJson.includes("Ultra"), false, "secret substring must never appear in cursor telemetry");
});

test("AC-25: humanizedScroll splits wheel delta into smooth segments preserving exact total", async () => {
  const wheels: { dx: number; dy: number }[] = [];
  const delays: number[] = [];

  const driver: HumanizedMouseDriver = {
    viewport: { width: 1280, height: 800 },
    async dispatchMouse() {},
    async typeText() {},
    async scroll(dx, dy) {
      wheels.push({ dx, dy });
    },
  };

  await humanizedScroll(driver, 0, 600, {
    config: {
      enabled: true,
      rng: seededRng(21),
      sleep: async (ms) => {
        delays.push(ms);
      },
    },
  });

  assert.ok(wheels.length >= 3 && wheels.length <= 7, `expected 3..7 scroll segments, got ${wheels.length}`);
  const sumY = wheels.reduce((acc, w) => acc + w.dy, 0);
  assert.equal(sumY, 600);
  assert.equal(delays.length, wheels.length - 1);
});

test("AC-25: humanize=false fast mode runs click/type/scroll instantly with zero sleeps", async () => {
  let sleepCalls = 0;
  let bulkTyped = "";
  const mouseEvents: string[] = [];
  const wheels: number[] = [];

  const driver: HumanizedMouseDriver = {
    viewport: { width: 1280, height: 800 },
    async dispatchMouse(type) {
      mouseEvents.push(type);
    },
    async typeText(text) {
      bulkTyped += text;
    },
    async typeChar() {
      assert.fail("humanize=false should use fast bulk typeText");
    },
    async scroll(_dx, dy) {
      wheels.push(dy);
    },
  };

  const fastCfg = {
    enabled: false,
    sleep: async () => {
      sleepCalls++;
    },
  };
  await humanizedMoveAndClick(driver, { x: 0, y: 0 }, { x: 400, y: 300 }, { config: fastCfg });
  await humanizedTypeText(driver, "instant", { config: fastCfg });
  await humanizedScroll(driver, 0, 480, { config: fastCfg });

  assert.equal(sleepCalls, 0);
  assert.deepEqual(mouseEvents, ["mouseMoved", "mousePressed", "mouseReleased"]);
  assert.equal(bulkTyped, "instant");
  assert.deepEqual(wheels, [480]);
  assert.ok(generateBezierPath({ x: 0, y: 0 }, { x: 500, y: 400 }, { rng: seededRng(1) }).length >= 6);
});

test("AC-25/AC-20: browser_type blind-injects secret character-by-character without leaking plaintext anywhere", async () => {
  const secretPassword = "S3cr3t!PassWord#99";
  const vault = new SecretInjectionVault({ dataDir: null });
  const typedChars: string[] = [];
  const cursors: BrowserCursorTelemetry[] = [];

  try {
    const { request, outcome } = vault.createInjectionRequest({
      purpose: "采购平台登录",
      targetDomains: ["portal.example.com"],
      usage: "browser",
      fields: [{ key: "password", label: "密码", secret: true }],
      requestedBy: "sub_test",
    });
    vault.submit(request.id, { values: { password: secretPassword } });
    const settled = await outcome;
    assert.equal(settled.status, "submitted");
    const handle = settled.handles.password!;

    const fakeClient = {
      viewport: { width: 1280, height: 800 },
      isConnected: () => true,
      currentUrl: () => "https://portal.example.com/login",
      currentTitle: () => "Login",
      resolveRef: (ref: string) => (ref === "@e2" ? { x: 420, y: 310 } : null),
      async dispatchMouse() {},
      async click() {},
      async typeText(text: string) {
        typedChars.push(text);
      },
      async typeChar(ch: string) {
        typedChars.push(ch);
      },
      async pressKey() {},
      async scroll() {},
    };

    const sessions = new BrowserSessionManager({
      configured: true,
      clientFactory: () => fakeClient as unknown as CdpBrowserClient,
    });
    sessions.addCursorListener((c) => cursors.push(c));
    const handoffs = new BrowserHandoffService({ hub: { broadcast() {} } });
    const lease = new BrowserLease("sub_test", fakeClient as unknown as CdpBrowserClient, () => {});
    const tools = createBrowserTools({
      sessions,
      handoffs,
      vault,
      subagentId: "sub_test",
      lease,
      humanize: { enabled: true, rng: seededRng(5), sleep: async () => {} },
    });

    const typeTool = tools.find((t) => t.name === "browser_type")!;
    const res = await typeTool.execute(
      { ref: "@e2", text: handle, clear: false, submit: false } as never,
      {} as never,
      {} as never,
    );

    assert.equal(res.isError ?? false, false);
    assert.equal(typedChars.join(""), secretPassword);
    assert.equal(typedChars.length, secretPassword.length, "must type character-by-character");

    // Zero plaintext in tool output, step timeline, or cursor telemetry!
    assert.equal(JSON.stringify(res).includes(secretPassword), false);
    assert.equal(JSON.stringify(sessions.status().steps).includes(secretPassword), false);
    assert.equal(JSON.stringify(cursors).includes(secretPassword), false);
    assert.ok(JSON.stringify(res).includes("••••••"));
    await sessions.shutdown();
  } finally {
    vault.shutdown();
  }
});

/* ------------------------------------------------------------------ */
/* AC-27: 提前 screencastFrameAck 与自适应 15→30fps 切换                */
/* ------------------------------------------------------------------ */

test("AC-27: CdpBrowserClient sends Page.screencastFrameAck BEFORE async frame delivery", async () => {
  const timeline: string[] = [];
  let wsOnMessage: ((event: { data: unknown }) => void) | null = null;
  let wsOnOpen: (() => void) | null = null;

  const fakeSocket: WebSocketLike = {
    readyState: 1,
    get onopen() {
      return wsOnOpen;
    },
    set onopen(fn) {
      wsOnOpen = fn;
    },
    get onmessage() {
      return wsOnMessage;
    },
    set onmessage(fn) {
      wsOnMessage = fn;
    },
    onclose: null,
    onerror: null,
    send(raw: string) {
      const msg = JSON.parse(raw) as { id: number; method: string };
      timeline.push(`send:${msg.method}`);
      // Auto-reply to setup commands.
      if (msg.method === "Target.attachToTarget") {
        queueMicrotask(() => wsOnMessage?.({ data: JSON.stringify({ id: msg.id, result: { sessionId: "sess_1" } }) }));
      } else if (msg.method === "Page.getLayoutMetrics") {
        queueMicrotask(() => wsOnMessage?.({ data: JSON.stringify({ id: msg.id, result: { cssLayoutViewport: { clientWidth: 1280, clientHeight: 800 } } }) }));
      } else if (msg.method === "Runtime.evaluate") {
        queueMicrotask(() => wsOnMessage?.({ data: JSON.stringify({ id: msg.id, result: { result: { value: "https://example.com" } } }) }));
      } else {
        queueMicrotask(() => wsOnMessage?.({ data: JSON.stringify({ id: msg.id, result: {} }) }));
      }
    },
    close() {},
  };

  const client = new CdpBrowserClient({
    endpoint: "ws://127.0.0.1:9222/devtools/browser/test",
    fetchImpl: (async () =>
      new Response(
        JSON.stringify([{ id: "page_1", type: "page", url: "https://example.com", title: "Example", webSocketDebuggerUrl: "ws://127.0.0.1:9222/page/1" }]),
        { status: 200 },
      )) as typeof fetch,
    webSocketFactory: () => fakeSocket,
  });

  await client.connect();
  await client.startScreencast(() => {
    timeline.push("deliver:frame");
  });

  timeline.length = 0;
  fakeSocket.onmessage?.({
    data: JSON.stringify({
      method: "Page.screencastFrame",
      params: {
        sessionId: 77,
        data: Buffer.from("fake-jpeg").toString("base64"),
        metadata: { deviceWidth: 1280, deviceHeight: 800, timestamp: 1700000000 },
      },
    }),
  });

  // Immediately after event handler returns, ack is ALREADY sent, delivery is queued asynchronously.
  assert.deepEqual(timeline, ["send:Page.screencastFrameAck"]);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(timeline, ["send:Page.screencastFrameAck", "deliver:frame"]);
  await client.close();
});

test("AC-27: BrowserSessionManager switches 15fps watch → 30fps interactive and scales maxWidth", async () => {
  const started: ScreencastOptions[] = [];
  const reconfigured: ScreencastOptions[] = [];

  const stubClient = {
    viewport: { width: 1280, height: 800 },
    isConnected: () => true,
    currentUrl: () => "https://portal.example.com",
    currentTitle: () => "Portal",
    async connect() {},
    async startScreencast(_cb: unknown, opts: ScreencastOptions = {}) {
      started.push(opts);
    },
    async reconfigureScreencast(opts: ScreencastOptions) {
      reconfigured.push(opts);
    },
    async stopScreencast() {},
    async close() {},
  };

  const manager = new BrowserSessionManager({
    configured: true,
    clientFactory: () => stubClient as unknown as CdpBrowserClient,
  });

  try {
    const unsubCompact = manager.addViewer(() => {}, { maxWidth: 800 });
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(started.length, 1);
    assert.equal(started[0]!.maxFrameRate, 15);
    assert.equal(started[0]!.quality, 75);
    assert.equal(started[0]!.maxWidth, 800);

    // Entering awaiting_human / human_takeover boosts to 30fps!
    manager.setMode("awaiting_human", "sub_1");
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(reconfigured.some((o) => o.maxFrameRate === 30 && o.quality === 62 && o.maxWidth === 800));
    assert.equal(manager.status().targetFps, 30);

    // Adding a full-width /browser viewer bumps maxWidth up to 1280 while keeping 30fps.
    const unsubFull = manager.addViewer(() => {}, { maxWidth: 1280 });
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(reconfigured.some((o) => o.maxFrameRate === 30 && o.maxWidth === 1280));

    // Returning to agent_running drops back to 15fps high-quality watch mode.
    manager.setMode("agent_running", "sub_1");
    await new Promise((r) => setTimeout(r, 10));
    const last = reconfigured[reconfigured.length - 1]!;
    assert.equal(last.maxFrameRate, 15);
    assert.equal(last.quality, 75);

    unsubFull();
    unsubCompact();
  } finally {
    await manager.shutdown();
  }
});

/* ------------------------------------------------------------------ */
/* AC-27 / AC-26: WebSocket 二进制推流端点 + 鉴权/同源防护 + cursor      */
/* ------------------------------------------------------------------ */

function parseSingleWsFrame(buf: Buffer): { opcode: number; payload: Buffer; consumed: number } | null {
  if (buf.length < 2) return null;
  const opcode = buf[0]! & 0x0f;
  let len = buf[1]! & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    len = Number(buf.readBigUInt64BE(2));
    offset = 10;
  }
  if (buf.length < offset + len) return null;
  return { opcode, payload: buf.subarray(offset, offset + len), consumed: offset + len };
}

test("AC-27: /api/v1/browser/ws enforces Origin guard, streams binary JPEG frames & cursor JSON, hides AI cursor on takeover", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-browser-ws-"));
  const store = new WebRequestStore(join(dir, "web.sqlite"));
  const hub = new EventHub(() => {});

  let emitFrame: ((frame: { mimeType: string; data: string; width: number; height: number; timestamp: number }) => void) | null = null;
  const stubClient = {
    viewport: { width: 1280, height: 800 },
    isConnected: () => true,
    currentUrl: () => "https://portal.example.com/orders",
    currentTitle: () => "Orders",
    async connect() {},
    async startScreencast(cb: typeof emitFrame) {
      emitFrame = cb;
    },
    async reconfigureScreencast() {},
    async stopScreencast() {
      emitFrame = null;
    },
    async close() {},
  };

  const sessions = new BrowserSessionManager({
    configured: true,
    clientFactory: () => stubClient as unknown as CdpBrowserClient,
  });
  sessions.setMode("agent_running", "sub_ws");
  const handoffs = new BrowserHandoffService({ hub });

  const app = await createWebServer({
    config: {
      host: "127.0.0.1",
      port: 0,
      allowedOrigins: ["http://allowed.local"],
      trustProxy: false,
      staticDir: join(dir, "web-dist"),
    },
    ownerId: "owner",
    version: "test",
    agent: {
      history: async () => ({ messages: [], hasMore: false }),
      prompt: async () => ({ output: "" }),
      abort: async () => {},
      clear: async () => {},
      getUsageSummary: async () => ({}),
    } as never,
    store,
    hub,
    worker: { notify() {}, running: () => null, cancel: async () => false } as never,
    modelService: {
      list: async () => ({ current: null, models: [], version: 1 }),
      select: async () => ({ current: null, version: 1 }),
    } as never,
    modelVersion: () => 0,
    browser: { sessions, handoffs },
    log: () => {},
  });

  try {
    await app.listen({ host: "127.0.0.1", port: 0 });
    const addr = app.server.address();
    assert.ok(addr && typeof addr === "object");
    const port = addr.port;

    // 1. Cross-site untrusted Origin MUST be rejected with 403 Forbidden.
    const rejectedStatus = await new Promise<string>((resolvePromise, reject) => {
      const key = randomBytes(16).toString("base64");
      const sock = createConnection({ host: "127.0.0.1", port }, () => {
        sock.write(
          `GET /api/v1/browser/ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: https://evil.attacker.invalid\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
      });
      let head = "";
      sock.on("data", (chunk) => {
        head += chunk.toString("utf8");
        if (head.includes("\r\n")) {
          sock.destroy();
          resolvePromise(head.split("\r\n")[0]!);
        }
      });
      sock.on("error", reject);
    });
    assert.match(rejectedStatus, /403 Forbidden/);

    // 2. Same-origin WebSocket receives status JSON, raw binary JPEG Buffer, and cursor telemetry.
    const receivedTexts: unknown[] = [];
    const receivedBinaries: Buffer[] = [];
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);

    await new Promise<void>((resolvePromise, reject) => {
      const key = randomBytes(16).toString("base64");
      const expectedAccept = createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      const sock = createConnection({ host: "127.0.0.1", port }, () => {
        sock.write(
          `GET /api/v1/browser/ws?maxWidth=800 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: http://127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
      });

      let upgraded = false;
      let buf: Buffer = Buffer.alloc(0);

      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        sock.destroy();
        reject(new Error(`timed out waiting for WS binary frame & cursor events (bin=${receivedBinaries.length}, texts=${receivedTexts.length})`));
      }, 3_000);
      timer.unref?.();

      sock.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (!upgraded) {
          const idx = buf.indexOf("\r\n\r\n");
          if (idx < 0) return;
          const headers = buf.subarray(0, idx).toString("utf8");
          assert.match(headers, /101 Switching Protocols/);
          assert.ok(headers.includes(`Sec-WebSocket-Accept: ${expectedAccept}`));
          upgraded = true;
          buf = buf.subarray(idx + 4);

          // Push a live frame + cursor telemetry + takeover cursor-hide transition.
          setTimeout(() => {
            emitFrame?.({
              mimeType: "image/jpeg",
              data: jpegBytes.toString("base64"),
              width: 800,
              height: 500,
              timestamp: Date.now(),
            });
            sessions.emitCursor({
              x: 0.4,
              y: 0.5,
              px: 512,
              py: 400,
              clicking: true,
              visible: true,
              timestamp: Date.now(),
            });
            sessions.setMode("human_takeover");
          }, 25);
        }

        while (true) {
          const parsed = parseSingleWsFrame(buf);
          if (parsed === null) break;
          buf = buf.subarray(parsed.consumed);
          if (parsed.opcode === 0x1) {
            receivedTexts.push(JSON.parse(parsed.payload.toString("utf8")));
          } else if (parsed.opcode === 0x2) {
            receivedBinaries.push(Buffer.from(parsed.payload));
          }
        }

        const hasHiddenCursor = receivedTexts.some(
          (m) => (m as { type?: string; data?: { visible?: boolean } }).type === "cursor" &&
            (m as { data?: { visible?: boolean } }).data?.visible === false,
        );
        if (!done && receivedBinaries.length >= 1 && hasHiddenCursor) {
          done = true;
          clearTimeout(timer);
          sock.destroy();
          resolvePromise();
        }
      });
      sock.on("error", (err) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          reject(err);
        }
      });
    });

    assert.equal(receivedBinaries.length, 1);
    assert.deepEqual(receivedBinaries[0], jpegBytes);
    assert.ok(receivedTexts.some((m) => (m as { type?: string }).type === "status"));
    assert.ok(
      receivedTexts.some(
        (m) => (m as { type?: string; data?: { visible?: boolean; clicking?: boolean } }).type === "cursor" &&
          (m as { data?: { visible?: boolean } }).data?.visible === true &&
          (m as { data?: { clicking?: boolean } }).data?.clicking === true,
      ),
    );

    // Wait for socket close cleanup to decrement viewerCount back to 0.
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sessions.viewerCount(), 0);
  } finally {
    await app.close();
    await sessions.shutdown();
    hub.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* AC-27: docker-compose.yml Xvfb Headful Chromium 安全边界静态断言     */
/* ------------------------------------------------------------------ */

test("AC-27: docker-compose.yml runs Xvfb headful Chromium on loopback 9222 with zero VNC/public ports or data volume mount", () => {
  const composePath = resolve(process.cwd(), "docker-compose.yml");
  const raw = readFileSync(composePath, "utf8");

  // Extract browser service block cleanly.
  const browserStart = raw.indexOf("\n  browser:");
  const volumesStart = raw.indexOf("\nvolumes:");
  assert.ok(browserStart > 0 && volumesStart > browserStart, "browser service section must exist");
  const browserBlock = raw.slice(browserStart, volumesStart);

  assert.match(browserBlock, /xvfb-run/, "browser service must launch Chromium via xvfb-run");
  assert.match(browserBlock, /1280x800x24/, "Xvfb must allocate 1280x800x24 virtual desktop");
  assert.doesNotMatch(browserBlock, /--headless/, "browser service must run true desktop Headful Chromium (no --headless)");
  assert.match(browserBlock, /--remote-debugging-address=127\.0\.0\.1/, "CDP must bind strictly to 127.0.0.1");
  assert.match(browserBlock, /--remote-debugging-port=9222/, "CDP must listen on 9222");
  assert.match(browserBlock, /network_mode:\s*"service:easytier"/, "browser must join easytier namespace");
  assert.match(browserBlock, /personal-agent-browser:\/browser-profile/, "browser must mount dedicated profile volume");
  assert.doesNotMatch(browserBlock, /personal-agent-data/, "browser must NEVER mount personal-agent-data");
  assert.doesNotMatch(browserBlock, /^\s+ports:/m, "browser must NOT declare published ports");
  assert.doesNotMatch(browserBlock, /5900|6080|vnc/i, "browser must NOT expose VNC");
  assert.doesNotMatch(browserBlock, /:latest\b/, "browser image must be pinned (no :latest)");
});
