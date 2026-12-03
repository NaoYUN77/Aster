/**
 * WS-4 / AC-11 · AC-19 · AC-22 · AC-24 前端 API 层契约回归。
 *
 * 被测对象（WS-3 实现，文件就绪前本文件预期失败/需校准）：
 *   - web/src/api/browser.ts   /api/v1/browser/* 端点封装
 *   - web/src/api/secrets.ts   /api/v1/secret-injections/* 与 /api/v1/secrets 封装
 *
 * 断言口径（契约 §2.3 + client.ts 的 X-Aster-Client 写头约定）：
 *   URL 路径、HTTP 方法、X-Aster-Client 标记头、JSON body 序列化。
 *   对导出函数名做了候选名解析（resolveExport）：实现落地后若命名不同，
 *   只需在此把真实导出名加进候选列表，不需要改断言主体。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureApi } from "./client";

/* eslint-disable @typescript-eslint/no-explicit-any */

const BASE = "https://aster.test";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function lastCall(fetchMock: ReturnType<typeof vi.fn>) {
  const calls = fetchMock.mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  const [url, init] = calls[calls.length - 1]! as [unknown, RequestInit | undefined];
  return { url: String(url), init: init ?? {} };
}

function headerOf(init: RequestInit, name: string): string | null {
  const headers = new Headers(init.headers);
  return headers.get(name);
}

/**
 * 候选名解析：同一端点允许实现采用不同导出名（如 setBrowserTakeover /
 * browserTakeover / postBrowserTakeover）。找不到时显式报错并列出候选，
 * 即「测试需校准」信号。
 */
function resolveExport(mod: object, candidates: string[]): (...args: any[]) => any {
  const record = mod as Record<string, any>;
  for (const name of candidates) {
    if (typeof record[name] === "function") return record[name].bind(mod);
  }
  throw new Error(
    `API module is missing all candidate exports: ${candidates.join(" / ")} — 实现未就绪或需校准导出名`,
  );
}

beforeEach(() => {
  configureApi({ baseUrl: BASE });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("browser api 端点契约", () => {
  it("GET /api/v1/browser/status 与 /screenshot", async () => {
    const browserApi = await import("./browser");
    const getStatus = resolveExport(browserApi, ["getBrowserStatus", "browserStatus", "fetchBrowserStatus"]);
    const getScreenshot = resolveExport(browserApi, [
      "getBrowserScreenshot",
      "browserScreenshot",
      "fetchBrowserScreenshot",
    ]);

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ configured: true, connected: true, mode: "idle" }))
      .mockResolvedValueOnce(jsonResponse({ mimeType: "image/jpeg", data: "AAA" }));
    vi.stubGlobal("fetch", fetchMock);

    await getStatus();
    let call = lastCall(fetchMock);
    expect(call.url).toBe(`${BASE}/api/v1/browser/status`);
    expect((call.init.method ?? "GET").toUpperCase()).toBe("GET");

    await getScreenshot();
    call = lastCall(fetchMock);
    expect(call.url).toBe(`${BASE}/api/v1/browser/screenshot`);
    expect((call.init.method ?? "GET").toUpperCase()).toBe("GET");
  });

  it("POST /api/v1/browser/takeover 序列化 {active} 且带 X-Aster-Client", async () => {
    const browserApi = await import("./browser");
    const takeover = resolveExport(browserApi, [
      "takeoverBrowser",
      "setBrowserTakeover",
      "browserTakeover",
      "postBrowserTakeover",
      "requestBrowserTakeover",
    ]);

    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ mode: "human_takeover" }));
    vi.stubGlobal("fetch", fetchMock);

    await takeover(true);
    let call = lastCall(fetchMock);
    expect(call.url).toBe(`${BASE}/api/v1/browser/takeover`);
    expect(call.init.method).toBe("POST");
    expect(headerOf(call.init, "X-Aster-Client")).toBeTruthy();
    expect(JSON.parse(String(call.init.body))).toEqual({ active: true });

    await takeover(false);
    call = lastCall(fetchMock);
    expect(JSON.parse(String(call.init.body))).toEqual({ active: false });
  });

  it("POST /api/v1/browser/input 原样透传 BrowserInputEvent（AC-11 前端侧）", async () => {
    const browserApi = await import("./browser");
    const sendInput = resolveExport(browserApi, [
      "sendBrowserInput",
      "browserInput",
      "postBrowserInput",
      "dispatchBrowserInput",
    ]);

    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);

    const event = { type: "wheel", x: 100, y: 200, deltaX: 0, deltaY: -120 };
    await sendInput(event);
    const call = lastCall(fetchMock);
    expect(call.url).toBe(`${BASE}/api/v1/browser/input`);
    expect(call.init.method).toBe("POST");
    expect(headerOf(call.init, "X-Aster-Client")).toBeTruthy();
    expect(JSON.parse(String(call.init.body))).toEqual(event);
  });

  it("POST /api/v1/browser/handoffs/:id/resolve 序列化 continue/submit_code/abort", async () => {
    const browserApi = await import("./browser");
    const resolve = resolveExport(browserApi, [
      "resolveBrowserHandoff",
      "resolveHandoff",
      "postBrowserHandoffResolve",
    ]);

    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ handoff: { id: "hand_1" } }));
    vi.stubGlobal("fetch", fetchMock);

    await resolve("hand_1", { action: "continue" });
    let call = lastCall(fetchMock);
    expect(call.url).toBe(`${BASE}/api/v1/browser/handoffs/hand_1/resolve`);
    expect(call.init.method).toBe("POST");
    expect(headerOf(call.init, "X-Aster-Client")).toBeTruthy();
    expect(JSON.parse(String(call.init.body))).toEqual({ action: "continue" });

    await resolve("hand_1", { action: "submit_code", code: "123456" });
    call = lastCall(fetchMock);
    expect(JSON.parse(String(call.init.body))).toEqual({ action: "submit_code", code: "123456" });

    await resolve("hand_1", { action: "abort" });
    call = lastCall(fetchMock);
    expect(JSON.parse(String(call.init.body))).toEqual({ action: "abort" });
  });

  it("POST /api/v1/browser/session/reset 与 /abort", async () => {
    const browserApi = await import("./browser");
    const reset = resolveExport(browserApi, [
      "resetBrowserSession",
      "resetSession",
      "postBrowserSessionReset",
    ]);
    const abort = resolveExport(browserApi, ["abortBrowserTask", "abortBrowser", "postBrowserAbort"]);

    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ ok: true, status: { mode: "idle" } }));
    vi.stubGlobal("fetch", fetchMock);

    await reset();
    let call = lastCall(fetchMock);
    expect(call.url).toBe(`${BASE}/api/v1/browser/session/reset`);
    expect(call.init.method).toBe("POST");
    expect(headerOf(call.init, "X-Aster-Client")).toBeTruthy();

    await abort();
    call = lastCall(fetchMock);
    expect(call.url).toBe(`${BASE}/api/v1/browser/abort`);
    expect(call.init.method).toBe("POST");
    expect(headerOf(call.init, "X-Aster-Client")).toBeTruthy();

    const close = resolveExport(browserApi, ["closeBrowserSession", "closeBrowser"]);
    await close();
    call = lastCall(fetchMock);
    expect(call.url).toBe(`${BASE}/api/v1/browser/close`);
    expect(call.init.method).toBe("POST");
    expect(headerOf(call.init, "X-Aster-Client")).toBeTruthy();
  });

  it("浏览器 SSE 流地址指向 /api/v1/browser/stream（若导出 URL builder）", async () => {
    const browserApi = await import("./browser");
    const builder = ["browserStreamUrl", "browserStreamURL", "browserEventsUrl"].find(
      (name) => typeof (browserApi as any)[name] === "function",
    );
    if (!builder) return; // 可选导出：实现用 EventSource 内联拼接时不强制
    const url = (browserApi as any)[builder](BASE);
    expect(String(url)).toBe(`${BASE}/api/v1/browser/stream`);
  });
});

describe("secret-injections / secrets 端点契约（AC-19/AC-22/AC-24）", () => {
  it("GET /api/v1/secret-injections/pending", async () => {
    const secretsApi = await import("./secrets");
    const listPending = resolveExport(secretsApi, [
      "listPendingSecretInjections",
      "listSecretInjections",
      "pendingSecretInjections",
      "getPendingSecretInjections",
    ]);

    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ pending: [] }));
    vi.stubGlobal("fetch", fetchMock);

    await listPending();
    const call = lastCall(fetchMock);
    expect(call.url).toBe(`${BASE}/api/v1/secret-injections/pending`);
    expect((call.init.method ?? "GET").toUpperCase()).toBe("GET");
  });

  it("POST /api/v1/secret-injections/:id/submit 序列化 values+persist（绝不经 URL 传明文）", async () => {
    const secretsApi = await import("./secrets");
    const submit = resolveExport(secretsApi, [
      "submitSecretInjection",
      "submitInjection",
      "postSecretInjection",
    ]);

    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ ok: true, secret: { id: "sec_1" } }));
    vi.stubGlobal("fetch", fetchMock);

    const values = { username: "alice", password: "s3cret-pw" };
    await submit("sinj_1", { values, persist: true });
    let call = lastCall(fetchMock);
    expect(call.url).toBe(`${BASE}/api/v1/secret-injections/sinj_1/submit`);
    expect(call.init.method).toBe("POST");
    expect(headerOf(call.init, "X-Aster-Client")).toBeTruthy();
    const body = JSON.parse(String(call.init.body));
    expect(body.values).toEqual(values);
    expect(body.persist).toBe(true);
    // 明文只能出现在 body.values，URL 与其他字段绝不携带。
    expect(call.url).not.toContain("s3cret-pw");
    expect(JSON.stringify({ ...body, values: undefined })).not.toContain("s3cret-pw");

    await submit("sinj_1", { values });
    call = lastCall(fetchMock);
    expect(JSON.parse(String(call.init.body)).persist).not.toBe(true);
  });

  it("POST /api/v1/secret-injections/:id/cancel 序列化 reason", async () => {
    const secretsApi = await import("./secrets");
    const cancel = resolveExport(secretsApi, [
      "cancelSecretInjection",
      "cancelInjection",
      "denySecretInjection",
    ]);

    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);

    await cancel("sinj_1", { reason: "denied" });
    const call = lastCall(fetchMock);
    expect(call.url).toBe(`${BASE}/api/v1/secret-injections/sinj_1/cancel`);
    expect(call.init.method).toBe("POST");
    expect(headerOf(call.init, "X-Aster-Client")).toBeTruthy();
    expect(JSON.parse(String(call.init.body))).toEqual({ reason: "denied" });
  });

  it("GET /api/v1/secrets 与 DELETE /api/v1/secrets/:id（吊销）", async () => {
    const secretsApi = await import("./secrets");
    const listSecrets = resolveExport(secretsApi, ["listSecrets", "listSavedSecrets", "getSecrets"]);
    const revoke = resolveExport(secretsApi, [
      "revokeSecret",
      "deleteSecret",
      "removeSecret",
    ]);

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ secrets: [] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, id: "sec_1" }));
    vi.stubGlobal("fetch", fetchMock);

    await listSecrets();
    let call = lastCall(fetchMock);
    expect(call.url).toBe(`${BASE}/api/v1/secrets`);
    expect((call.init.method ?? "GET").toUpperCase()).toBe("GET");

    await revoke("sec_1");
    call = lastCall(fetchMock);
    expect(call.url).toBe(`${BASE}/api/v1/secrets/sec_1`);
    expect(call.init.method).toBe("DELETE");
    expect(headerOf(call.init, "X-Aster-Client")).toBeTruthy();
  });
});
