/**
 * WS-4 / AC-02 · AC-04 · AC-06 · AC-07 · AC-10 · AC-11 后端安全回归。
 *
 * 被测对象（WS-1 实现，本测试按锁定签名编写，实现对齐时仅需校准此处）：
 *   - src/browser/security.ts     assertSafeBrowserUrl / isDomainAllowed
 *   - src/browser/session-manager.ts  BrowserSessionManager（互斥租约、screencast
 *     订阅计数、dispatchInput 门禁、resetSession、步骤缓冲 50 上限）
 *
 * CdpBrowserClient 一律用注入的 clientFactory + 全方法记录型 stub（Proxy）：
 * 真实 CDP 连接在本测试中绝不建立（AC-04 离线可测）。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  assertSafeBrowserUrl,
  isDomainAllowed,
} from "../src/browser/security.js";
import { BrowserSessionManager } from "../src/browser/session-manager.js";
import type {
  BrowserInputEvent,
  BrowserControlMode,
} from "../src/browser/types.js";

/* ------------------------------------------------------------------ */
/* 测试替身                                                            */
/* ------------------------------------------------------------------ */

type ClientCall = { method: string; args: unknown[] };

/**
 * 全方法可调用、逐次记录的 CDP 客户端替身。任何方法名都返回 undefined（异步上下文
 * 中 await undefined 安全），调用按 {method,args} 记录，便于按名字断言
 * startScreencast / stopScreencast / clear* / *Input* 等关键调用。
 */
function stubCdpClient(): { calls: ClientCall[]; client: unknown } {
  const calls: ClientCall[] = [];
  const client = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "then") return undefined; // 防止被当成 thenable 解包
        return (...args: unknown[]) => {
          calls.push({ method: String(prop), args });
          return undefined;
        };
      },
    },
  );
  return { calls, client };
}

function makeManager(client: unknown, options: { configured?: boolean } = {}) {
  return new BrowserSessionManager({
    configured: options.configured ?? true,
    clientFactory: async () => client as never,
  });
}

/** 等待一小段事件循环（租约队列/handoff 内部常是微任务链）。 */
const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

async function eventually(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("timed out waiting for condition");
    }
    await tick(5);
  }
}

/** 同步或异步抛错统一断言 err.code。 */
async function expectErrorCode(run: () => unknown, code: string): Promise<Error> {
  try {
    await run();
  } catch (error) {
    assert.equal(
      (error as { code?: string }).code,
      code,
      `expected error.code === ${JSON.stringify(code)}, got ${String(error)}`,
    );
    return error as Error;
  }
  assert.fail(`expected error with code ${JSON.stringify(code)}, but nothing was thrown`);
}

function callsMatching(calls: ClientCall[], pattern: RegExp): ClientCall[] {
  return calls.filter((call) => pattern.test(call.method));
}

/* ------------------------------------------------------------------ */
/* AC-07 SSRF 拒绝矩阵                                                 */
/* ------------------------------------------------------------------ */

const BLOCKED_URLS = [
  "http://127.0.0.1",
  "http://localhost",
  "http://169.254.169.254", // 云厂商 metadata 链路本地地址
  "http://192.168.1.1", // RFC1918
  "http://10.0.0.5", // RFC1918
  "http://172.16.0.1", // RFC1918
  "http://100.64.0.1", // CGNAT 100.64.0.0/10
  "http://[::1]", // IPv6 loopback
  "http://[fe80::1]", // IPv6 link-local
  "http://[fd00::1]", // IPv6 ULA
  "file:///etc/passwd", // 本地文件
  "chrome://settings", // 浏览器内部页
  "javascript:alert(1)", // 脚本协议
  "http://0.0.0.0", // 通配地址
];

test("AC-07: assertSafeBrowserUrl blocks the full SSRF matrix with BROWSER_URL_BLOCKED", async () => {
  for (const raw of BLOCKED_URLS) {
    await expectErrorCode(() => assertSafeBrowserUrl(raw), "BROWSER_URL_BLOCKED");
  }
});

test("AC-07: assertSafeBrowserUrl accepts ordinary public http(s) targets", () => {
  for (const raw of ["https://example.com", "http://sub.example.com/path"]) {
    const url = assertSafeBrowserUrl(raw);
    assert.ok(url instanceof URL, `${raw} should return a URL`);
    assert.equal(url.href, new URL(raw).href);
  }
});

/* ------------------------------------------------------------------ */
/* isDomainAllowed：精确匹配 + 点边界子域 + 大小写/尾点不敏感 + "*"      */
/* ------------------------------------------------------------------ */

test("isDomainAllowed allows exact host and dot-boundary subdomains only", () => {
  const allowed = ["example.com"];
  for (const host of ["example.com", "www.example.com", "a.b.example.com"]) {
    assert.equal(isDomainAllowed(host, allowed), true, `${host} should be allowed`);
  }
  for (const host of [
    "evil-example.com",
    "notexample.com",
    "example.com.evil.com",
    "exampleXcom",
    "other.com",
  ]) {
    assert.equal(isDomainAllowed(host, allowed), false, `${host} must be rejected`);
  }
});

test("isDomainAllowed is case-insensitive and tolerates a trailing dot", () => {
  assert.equal(isDomainAllowed("WWW.EXAMPLE.COM", ["example.com"]), true);
  assert.equal(isDomainAllowed("example.com.", ["example.com"]), true);
  assert.equal(isDomainAllowed("www.example.com.", ["example.com"]), true);
  // 配置条目一侧的大小写与尾点同样不敏感。
  assert.equal(isDomainAllowed("example.com", ["EXAMPLE.COM."]), true);
});

test('isDomainAllowed honours the "*" wildcard entry', () => {
  assert.equal(isDomainAllowed("anything.example", ["*"]), true);
  assert.equal(isDomainAllowed("foo.bar", ["*", "example.com"]), true);
  assert.equal(isDomainAllowed("example.com", []), false);
});

/* ------------------------------------------------------------------ */
/* AC-06 互斥租约：并发 acquire 排队，先到先得                           */
/* ------------------------------------------------------------------ */

test("AC-06: concurrent acquire() calls are serialised behind the lease", async () => {
  const { client } = stubCdpClient();
  const manager = makeManager(client);
  try {
    const order: string[] = [];
    const leaseA = await manager.acquire("agent-a");
    order.push("acquired-a");

    let leaseBResolved = false;
    const pendingB = manager.acquire("agent-b").then((lease) => {
      leaseBResolved = true;
      order.push("acquired-b");
      return lease;
    });

    await tick(50);
    assert.equal(leaseBResolved, false, "second acquire must queue behind the held lease");
    assert.deepEqual(order, ["acquired-a"]);

    // 持有期间浏览器归属 agent-a（activeSubagentId 或至少 agent_running 模式）。
    const held = manager.status();
    if (held.activeSubagentId !== null) {
      assert.equal(held.activeSubagentId, "agent-a");
    } else {
      assert.equal(held.mode, "agent_running");
    }

    await leaseA.release();
    const leaseB = await pendingB;
    assert.deepEqual(order, ["acquired-a", "acquired-b"]);

    const heldByB = manager.status();
    if (heldByB.activeSubagentId !== null) {
      assert.equal(heldByB.activeSubagentId, "agent-b");
    }
    await leaseB.release();
    assert.equal(manager.status().activeSubagentId, null);
  } finally {
    await manager.shutdown();
  }
});

test("AC-06: a queued acquire honours its AbortSignal instead of hanging", async () => {
  const { client } = stubCdpClient();
  const manager = makeManager(client);
  try {
    const leaseA = await manager.acquire("agent-a");
    const controller = new AbortController();
    const pending = manager.acquire("agent-b", controller.signal);
    controller.abort();

    const outcome = await Promise.race([
      pending.then(() => "resolved" as const, (error: unknown) => error),
      tick(500).then(() => "still-queued" as const),
    ]);
    assert.notEqual(outcome, "still-queued", "aborted queued acquire must not hang");
    assert.notEqual(outcome, "resolved", "aborted acquire must reject, not resolve");
    await leaseA.release();
  } finally {
    await manager.shutdown();
  }
});

/* ------------------------------------------------------------------ */
/* AC-10 Screencast 订阅计数：首个 viewer 开推、最后离开停推             */
/* ------------------------------------------------------------------ */

test("AC-10: screencast starts on first viewer and stops when the last viewer leaves", async () => {
  const { calls, client } = stubCdpClient();
  const manager = makeManager(client);
  try {
    const starts = () => callsMatching(calls, /^startScreencast$/i).length;
    const stops = () => callsMatching(calls, /^stopScreencast$/i).length;

    const frames: unknown[] = [];
    const unsub1 = manager.addViewer((frame) => frames.push(frame));
    await eventually(() => starts() === 1);

    const unsub2 = manager.addViewer(() => {});
    await tick(20);
    assert.equal(starts(), 1, "second viewer must not restart the screencast");

    unsub1();
    await tick(20);
    assert.equal(stops(), 0, "screencast keeps running while one viewer remains");

    unsub2();
    await eventually(() => stops() === 1);
    assert.equal(starts(), 1);

    // 重新有观众时再次开推（节能≠一次性）。
    const unsub3 = manager.addViewer(() => {});
    await eventually(() => starts() === 2);
    unsub3();
    await eventually(() => stops() === 2);
  } finally {
    await manager.shutdown();
  }
});

/* ------------------------------------------------------------------ */
/* AC-11 dispatchInput 门禁矩阵                                        */
/* ------------------------------------------------------------------ */

const CLICK: BrowserInputEvent = { type: "click", x: 10, y: 20, button: "left" };

test("AC-11: dispatchInput only forwards in human_takeover / awaiting_human modes", async () => {
  const { calls, client } = stubCdpClient();
  const manager = makeManager(client);
  try {
    const blocking: BrowserControlMode[] = ["idle", "agent_running"];
    for (const mode of blocking) {
      manager.setMode(mode);
      await expectErrorCode(() => manager.dispatchInput(CLICK), "BROWSER_NOT_INTERACTIVE");
    }

    const interactive: BrowserControlMode[] = ["human_takeover", "awaiting_human"];
    for (const mode of interactive) {
      calls.length = 0;
      manager.setMode(mode);
      await manager.dispatchInput(CLICK);
      assert.ok(
        calls.length > 0,
        `mode ${mode}: input event should be forwarded to the CDP client`,
      );
    }
  } finally {
    await manager.shutdown();
  }
});

/* ------------------------------------------------------------------ */
/* AC-02 resetSession：运行中拒绝，空闲时清空浏览器状态                  */
/* ------------------------------------------------------------------ */

test("AC-02: resetSession refuses while a task is running and clears state when idle", async () => {
  const { calls, client } = stubCdpClient();
  const manager = makeManager(client);
  try {
    manager.setMode("agent_running", "agent-a");
    await expectErrorCode(() => manager.resetSession(), "BROWSER_BUSY");

    manager.setMode("idle");
    calls.length = 0;
    await manager.resetSession();
    assert.ok(
      callsMatching(calls, /clear|reset|cookie|storage|navigate/i).length > 0,
      "idle resetSession should clear cookies/storage and/or navigate to about:blank",
    );
  } finally {
    await manager.shutdown();
  }
});

/* ------------------------------------------------------------------ */
/* 步骤流缓冲：pushStep / updateStep / clearSteps，容量上限 50           */
/* ------------------------------------------------------------------ */

test("step timeline keeps at most 50 entries and supports update/clear", async () => {
  const { client } = stubCdpClient();
  const manager = makeManager(client);
  try {
    for (let i = 0; i < 60; i++) {
      manager.pushStep({ tool: "browser_navigate", summary: `step ${i}` });
    }
    const snapshot = manager.status();
    assert.equal(snapshot.steps.length, 50, "step buffer must cap at 50 entries");
    const last = snapshot.steps[snapshot.steps.length - 1]!;
    assert.equal(last.summary, "step 59");
    // 被截断的是最旧的条目：窗口内首条应为 step 10。
    assert.equal(snapshot.steps[0]!.summary, "step 10");
    assert.ok(last.index > snapshot.steps[0]!.index, "indices stay monotonic");

    const target = snapshot.steps[0]!;
    manager.updateStep(target.id, { status: "done", finishedAt: Date.now() });
    const after = manager.status().steps.find((s) => s.id === target.id);
    assert.equal(after?.status, "done");

    manager.clearSteps();
    assert.equal(manager.status().steps.length, 0);
  } finally {
    await manager.shutdown();
  }
});

/* ------------------------------------------------------------------ */
/* status()/subscribe()/setPendingHandoff 基本契约                     */
/* ------------------------------------------------------------------ */

test("status snapshot carries mode/pendingHandoff and subscribers observe changes", async () => {
  const { client } = stubCdpClient();
  const manager = makeManager(client);
  try {
    const seen: string[] = [];
    const unsubscribe = manager.subscribe((snapshot) => seen.push(snapshot.mode));

    manager.setMode("agent_running", "agent-a");
    manager.setPendingHandoff({
      id: "hand_1",
      subagentId: "agent-a",
      kind: "verification_code",
      title: "需要你介入",
      message: "输入短信验证码",
      url: "https://portal.example.com/login",
      codeHint: "6 位数字",
      snapshotDataUrl: "data:image/png;base64,AAAA",
      createdAt: new Date().toISOString(),
      status: "pending",
    });

    const snapshot = manager.status();
    assert.equal(snapshot.mode, "agent_running");
    assert.equal(snapshot.pendingHandoff?.id, "hand_1");
    assert.equal(snapshot.pendingHandoff?.kind, "verification_code");
    assert.ok(seen.includes("agent_running"), "subscribers must observe mode transitions");

    manager.setPendingHandoff(null);
    assert.equal(manager.status().pendingHandoff, null);
    unsubscribe();
  } finally {
    await manager.shutdown();
  }
});
