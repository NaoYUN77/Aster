/**
 * WS-4 / AC-08 · AC-09 · AC-11 人工接管挂起-恢复闭环回归。
 *
 * 被测对象（WS-1/WS-2 实现，按锁定签名编写）：
 *   - src/browser/handoff-service.ts   BrowserHandoffService
 *   - src/browser/session-manager.ts   dispatchInput 门禁的 409 语义
 *   - src/http/server.ts               POST /api/v1/browser/input（若路由已接入）
 *   - src/subagents/manager.ts         wait-active 暂停计时（approvals 同款接口）
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { BrowserHandoffService } from "../src/browser/handoff-service.js";
import { BrowserSessionManager } from "../src/browser/session-manager.js";
import { EventHub } from "../src/http/events.js";
import type { SseEventName } from "../src/http/events.js";
import type {
  BrowserHandoffView,
  BrowserInputEvent,
} from "../src/browser/types.js";
import { createWebServer } from "../src/http/server.js";
import { WebRequestStore } from "../src/http/store.js";
import { RequestWorker } from "../src/http/worker.js";
import type { ApprovalService } from "../src/approvals/index.js";
import { SubagentManager } from "../src/subagents/index.js";
import { fakeAgent, fixtureSelection } from "./http-testkit.js";

/* ------------------------------------------------------------------ */
/* 测试替身                                                            */
/* ------------------------------------------------------------------ */

type Broadcast = { event: string; data: unknown };

/** 轻量 hub 替身：BrowserHandoffService 只依赖 {broadcast(event,data)} 结构。 */
function spyHub() {
  const events: Broadcast[] = [];
  return {
    events,
    hub: {
      broadcast(event: SseEventName | string, data: unknown) {
        events.push({ event: String(event), data });
      },
    },
  };
}

function dataUrl(): Promise<string | null> {
  return Promise.resolve("data:image/png;base64,iVBORw0KGgoAAAANSUhEUg");
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function handoffPayload(event: Broadcast | undefined): BrowserHandoffView {
  assert.ok(event, "expected a broadcast event");
  const data = event.data as { handoff?: BrowserHandoffView } | BrowserHandoffView;
  // 契约 §2.4：payload 形态为 { handoff: BrowserHandoffView }；容忍直接携带 view 的实现。
  const view = "handoff" in data && data.handoff !== undefined ? data.handoff : (data as BrowserHandoffView);
  assert.ok(view && typeof view.id === "string", "broadcast must carry a handoff view");
  return view;
}

/* ------------------------------------------------------------------ */
/* AC-08/AC-09：requestHandoff 挂起 → broadcast → resolve 双路径恢复    */
/* ------------------------------------------------------------------ */

test("AC-08: requestHandoff suspends, broadcasts browser.handoff.requested with snapshot, flips wait-active", async () => {
  const { events, hub } = spyHub();
  const service = new BrowserHandoffService({ hub, snapshot: dataUrl });
  const waits: boolean[] = [];
  const unsub = service.subscribeWaitActive((waiting) => waits.push(waiting));

  const pending = service.requestHandoff({
    kind: "qr_scan",
    title: "需要你介入 · 扫码登录",
    message: "请用手机 App 扫码完成登录",
    subagentId: "sub_1",
  });
  await sleep(5);

  assert.equal(service.pendingCount, 1);
  assert.deepEqual(waits, [true], "waitActive must flip to true while a handoff is pending");

  const requested = events.find((e) => e.event === "browser.handoff.requested");
  const view = handoffPayload(requested);
  assert.equal(view.kind, "qr_scan");
  assert.equal(view.title, "需要你介入 · 扫码登录");
  assert.equal(view.message, "请用手机 App 扫码完成登录");
  assert.equal(view.subagentId, "sub_1");
  assert.equal(view.status, "pending");
  // AC-08：请求事件必须携带最新页面快照（供前端展示二维码）。
  assert.equal(view.snapshotDataUrl, await dataUrl());
  assert.equal(service.pendingHandoff()?.id, view.id);

  service.resolve(view.id, { action: "continue" });
  const input = await pending;
  assert.deepEqual(input, { action: "continue" });

  const resolved = events.find((e) => e.event === "browser.handoff.resolved");
  assert.ok(resolved, "resolve must broadcast browser.handoff.resolved");
  const resolvedData = resolved!.data as { handoffId?: string; action?: string };
  assert.equal(resolvedData.handoffId, view.id);
  assert.equal(resolvedData.action, "continue");

  assert.equal(service.pendingCount, 0);
  assert.equal(service.pendingHandoff(), null);
  assert.deepEqual(waits, [true, false], "waitActive must flip back once resolved");
  unsub();
});

test("AC-09: submit_code resolves the pending tool call with the typed code", async () => {
  const { events, hub } = spyHub();
  const service = new BrowserHandoffService({ hub, snapshot: dataUrl });

  const pending = service.requestHandoff({
    kind: "verification_code",
    title: "输入验证码",
    message: "短信验证码已发送",
    codeHint: "6 位数字",
  });
  await sleep(5);
  const view = handoffPayload(events.find((e) => e.event === "browser.handoff.requested"));
  assert.equal(view.kind, "verification_code");
  assert.equal(view.codeHint, "6 位数字");

  const resolvedView = service.resolve(view.id, { action: "submit_code", code: "123456" });
  assert.equal(resolvedView.id, view.id);

  assert.deepEqual(await pending, { action: "submit_code", code: "123456" });
  const resolved = events.find((e) => e.event === "browser.handoff.resolved");
  assert.equal((resolved!.data as { action?: string }).action, "submit_code");
});

test("AC-09: abort resolves with the abort action and abortAll settles everything pending", async () => {
  const { events, hub } = spyHub();
  const service = new BrowserHandoffService({ hub, snapshot: dataUrl });

  const p1 = service.requestHandoff({ kind: "qr_scan", title: "t1", message: "m1" });
  await sleep(5);
  const v1 = handoffPayload(events.find((e) => e.event === "browser.handoff.requested"));
  service.resolve(v1.id, { action: "abort", reason: "用户中止" });
  const aborted = await p1;
  assert.equal(aborted.action, "abort");

  // abortAll：多个并发挂起（例如任务被外部中止时兜底）一次性全部 abort。
  const p2 = service.requestHandoff({ kind: "qr_scan", title: "t2", message: "m2" });
  const p3 = service.requestHandoff({ kind: "captcha_interactive", title: "t3", message: "m3" });
  await sleep(5);
  assert.equal(service.pendingCount, 2);
  service.abortAll();
  for (const p of [p2, p3]) {
    assert.equal((await p).action, "abort");
  }
  assert.equal(service.pendingCount, 0);
  assert.equal(service.pendingHandoff(), null);
});

test("resolving an unknown handoff id fails loudly instead of hanging", async () => {
  const { hub } = spyHub();
  const service = new BrowserHandoffService({ hub, snapshot: dataUrl });
  // resolve 契约返回 BrowserHandoffView（同步），容忍实现抛同步错误或返回拒绝的 Promise。
  await assert.rejects(
    async () => {
      service.resolve("hand_missing", { action: "continue" });
    },
    (error: unknown) => error instanceof Error,
  );
});

/* ------------------------------------------------------------------ */
/* AC-11：dispatchInput 409 语义                                        */
/*                                                                     */
/* 契约：POST /api/v1/browser/input 仅在 human_takeover/awaiting_human   */
/* 放行，其余 409 + code BROWSER_NOT_INTERACTIVE。这里同时覆盖           */
/* manager 层（确定存在）与 HTTP 路由层（若 WS-2 已接入；否则 skip）。   */
/* ------------------------------------------------------------------ */

function stubBrowserRuntime(mode: "idle" | "agent_running") {
  const error = Object.assign(new Error("browser is not interactive"), {
    code: "BROWSER_NOT_INTERACTIVE",
  });
  return {
    status: () => ({
      configured: true,
      connected: true,
      mode,
      url: "https://example.com",
      title: "example",
      viewport: { width: 1280, height: 800 },
      activeSubagentId: mode === "agent_running" ? "sub_1" : null,
      steps: [],
      pendingHandoff: null,
      updatedAt: Date.now(),
    }),
    dispatchInput: () => {
      throw error;
    },
    setMode: () => {},
    resetSession: () => {},
    abort: () => {},
    addViewer: () => () => {},
    screenshot: async () => null,
    pendingHandoff: () => null,
    resolveHandoff: () => {
      throw Object.assign(new Error("no pending handoff"), { code: "BROWSER_HANDOFF_NOT_FOUND" });
    },
    subscribe: () => () => {},
  };
}

test("AC-11 (manager level): dispatchInput rejects non-interactive modes with BROWSER_NOT_INTERACTIVE", async () => {
  const client = new Proxy({}, {
    get(_t, prop) {
      if (prop === "then") return undefined;
      return () => undefined;
    },
  });
  const manager = new BrowserSessionManager({
    configured: true,
    clientFactory: async () => client as never,
  });
  try {
    for (const mode of ["idle", "agent_running"] as const) {
      manager.setMode(mode);
      await assert.rejects(
        async () => manager.dispatchInput({ type: "mousemove", x: 1, y: 1 } as BrowserInputEvent),
        (error: unknown) => (error as { code?: string }).code === "BROWSER_NOT_INTERACTIVE",
      );
    }
  } finally {
    await manager.shutdown();
  }
});

test("AC-11 (http level): POST /api/v1/browser/input answers 409 BROWSER_NOT_INTERACTIVE when not interactive", async () => {
  const fixture = await fixtureSelection();
  const directory = await mkdtemp(join(tmpdir(), "aster-browser-http-"));
  const store = new WebRequestStore(join(directory, "web.sqlite"));
  const hub = new EventHub(() => {});
  const agent = fakeAgent({
    service: fixture.service,
    reply: async (request) => `reply:${request.text}`,
  });
  const worker = new RequestWorker({ store, hub, ownerId: "owner", agent });
  const app = await createWebServer({
    config: {
      port: 0,
      host: "127.0.0.1",
      allowedOrigins: [],
      staticDir: join(directory, "web-dist"),
      trustProxy: false,
    },
    ownerId: "owner",
    version: "test",
    store,
    hub,
    worker,
    agent,
    modelService: fixture.service,
    modelVersion: () => 0,
    // WS-2 接入点：浏览器运行时注入 WebServerOptions 的字段名以实际实现为准；
    // 目前按与 connectors/approvals 一致的「服务对象注入」推测为 `browser`。
    ...({ browser: stubBrowserRuntime("agent_running") } as Record<string, unknown>),
  });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/browser/input",
      headers: { "x-aster-client": "test" },
      payload: { type: "click", x: 10, y: 20 },
    });
    assert.equal(response.statusCode, 409, `expected 409, got ${response.statusCode}: ${response.body}`);
    const body = response.json() as { error?: { code?: string } };
    assert.equal(body.error?.code, "BROWSER_NOT_INTERACTIVE");
  } finally {
    await app.close();
    await worker.stop();
    hub.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
    await rm(fixture.directory, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* AC-08：挂起期间 Sub-Agent 超时计时暂停                                */
/*                                                                     */
/* SubagentManager 的暂停机制复用 ApprovalService 的 wait-active 契约：   */
/* `{ pendingCount, subscribeWaitActive }`（createPauseableTimeout 仅依赖 */
/* 这两个成员）。这里把 BrowserHandoffService 作为 wait source 接入：     */
/*   1. approvals 槽位以结构代理占位（当前实现的唯一 wait source 入口）； */
/*   2. 若 WS-2 增加 waitSources/addWaitSource 等显式入口，同样注入。     */
/* ------------------------------------------------------------------ */

test("AC-08: a pending browser handoff pauses the sub-agent execution budget", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-handoff-subagent-"));
  const workspace = join(dir, "workspace");

  let releaseGate!: () => void;
  let toolStarted = false;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });

  const gateExt = defineExtension({
    name: "handoff-gate-tools",
    tools: [
      Object.assign(
        defineTool({
          name: "hold_human_gate",
          description: "Blocks until the human-verification gate is released.",
          parameters: obj({}),
          replay: "safe",
          execute: async (_args, _api, ctx) => {
            toolStarted = true;
            await Promise.race([
              gate,
              new Promise<void>((_resolve, reject) => {
                ctx.abortSignal?.addEventListener(
                  "abort",
                  () => reject(new Error("aborted")),
                  { once: true },
                );
              }),
            ]);
            return { output: [{ type: "text", text: "gate released" }] };
          },
        }),
        {
          governance: {
            source: { kind: "builtin" as const, extension: "test" },
            trust: "trusted" as const,
            authz: "read" as const,
          },
        },
      ),
    ],
  });

  const { hub: spy } = spyHub();
  const hub = new EventHub(() => {});
  // Handoff 走真实 EventHub（事件断言由管理器级测试覆盖），这里仅需 pendingCount。
  const handoffs = new BrowserHandoffService({ hub, snapshot: dataUrl });
  void spy;

  // 结构代理：向 SubagentManager 暴露 wait-active 接口，未实现成员一律安全 no-op，
  // 等价于 WS-2 将挂起服务注册为 wait source 后的行为。
  const waitSource = new Proxy(handoffs as unknown as Record<string, unknown>, {
    get(target, prop) {
      if (prop === "then") return undefined; // 绝不能呈现 thenable 形状
      const value = Reflect.get(target, prop);
      if (value !== undefined) {
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(handoffs) : value;
      }
      if (typeof prop !== "string") return undefined;
      return (..._args: unknown[]) =>
        prop.startsWith("list") || prop.startsWith("get") || prop.startsWith("pending") ? [] : undefined;
    },
  });

  const faux = fauxProvider({ provider: "faux", models: [{ id: "m1" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const manager = new SubagentManager({
    dataDir: dir,
    workspace,
    models,
    defaultModel: { provider: "faux", modelId: "m1" },
    extensions: [gateExt],
    approvals: waitSource as unknown as ApprovalService,
    hub,
    // 若 WS-2 提供显式 wait source 入口，注入同一服务（未知字段被宽容忽略）。
    ...({ waitSources: [handoffs], extraWaitSources: [handoffs] } as Record<string, unknown>),
    log: () => {},
  } as ConstructorParameters<typeof SubagentManager>[0]);
  (manager as unknown as { addWaitSource?: (s: unknown) => void }).addWaitSource?.(handoffs);
  (manager as unknown as { registerWaitSource?: (s: unknown) => void }).registerWaitSource?.(handoffs);

  try {
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("hold_human_gate", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage("Resumed after human verification."),
    ]);

    const spawned = await manager.spawn({
      task: "Hold the gate until a human resolves the handoff",
      tools: ["hold_human_gate"],
      mode: "background",
      // 执行预算短于挂起时长：若不暂停计时，500ms 内必然超时失败。
      timeoutMs: 300,
    });
    assert.equal(spawned.mode, "background");

    for (let i = 0; i < 200 && !toolStarted; i++) await sleep(10);
    assert.ok(toolStarted, "gate tool should have started");

    // 进入人工接管挂起：执行预算计时必须暂停。
    const handoffPromise = handoffs.requestHandoff({
      kind: "qr_scan",
      title: "扫码继续",
      message: "请扫码完成登录",
      subagentId: spawned.id,
    });
    await sleep(5);
    assert.equal(handoffs.pendingCount, 1);
    const handoffView = handoffs.pendingHandoff();
    assert.ok(handoffView, "pendingHandoff view must be available while suspended");

    // 挂起 500ms（> 300ms 预算）。随后 wait 也用一个短预算：若未暂停早已超时返回。
    await sleep(500);
    const waitPromise = manager.wait([spawned.id], { timeoutMs: 300 });
    await sleep(400); // 超过 wait 预算：暂停中不得提前返回 running/timedOut

    handoffs.resolve(handoffView!.id, { action: "continue" });
    assert.deepEqual(await handoffPromise, { action: "continue" });
    releaseGate();

    const results = await waitPromise;
    assert.equal(results.length, 1);
    assert.equal(
      (results[0] as { timedOut?: boolean }).timedOut ?? false,
      false,
      "wait must NOT time out while the handoff wait was pausing the clock",
    );
    // 挂起恢复后子代理正常跑完：300ms 执行预算没有因挂起被消耗。
    const finals = await manager.wait([spawned.id], { timeoutMs: 5_000 });
    assert.equal(finals[0]!.status, "completed");
    assert.match(finals[0]!.summary, /Resumed after human verification/);
  } finally {
    releaseGate();
    await manager.close();
    hub.close();
    await rm(dir, { recursive: true, force: true });
  }
});
