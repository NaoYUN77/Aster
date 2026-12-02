/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * AC-12 · AC-13 · AC-14 · AC-24 · AC-26 · AC-27 终版三页 Stitch UI 回归：
 * - /browser 100% 全宽工作台（彻底无右侧「操作步骤流」侧栏、含 Chromium 标签/导航栏与 FPS 遥测）
 * - BrowserViewport 精致克制 AI 鼠标指针叠加层（无笨重 `@e15 点击中` 文字徽标，人工接管态自动隐藏）
 * - BrowserDockedStrip 对话页顶部吸附条（无悬浮 PiP、收起/展开切换、遇验证卡自动收起语义）
 * - SecretInjectionCapsule 独立对话内联安全盲注凭据胶囊（提交/拒绝/持久化勾选/零明文回显）
 */
import { MemoryRouter } from "react-router-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureApi } from "@/api/client";
import { useBrowserStore } from "@/store/browser";
import { useCredentialStore } from "@/store/credential";
import type { BrowserStatusSnapshot } from "@/api/browser";
import type { SecretInjectionRequestView } from "@/api/secrets";

const rendered: { type: unknown; props: Record<string, any> }[] = [];
vi.mock("react/jsx-runtime", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, any>;
  const wrap =
    (fn: any) =>
    (type: unknown, props: Record<string, any>, ...rest: unknown[]) => {
      rendered.push({ type, props });
      return fn(type, props, ...rest);
    };
  return {
    ...orig,
    ...(typeof orig.jsx === "function" ? { jsx: wrap(orig.jsx) } : {}),
    ...(typeof orig.jsxs === "function" ? { jsxs: wrap(orig.jsxs) } : {}),
    ...(typeof orig.jsxDEV === "function" ? { jsxDEV: wrap(orig.jsxDEV) } : {}),
  };
});
vi.mock("react/jsx-dev-runtime", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, any>;
  const wrap =
    (fn: any) =>
    (type: unknown, props: Record<string, any>, ...rest: unknown[]) => {
      rendered.push({ type, props });
      return fn(type, props, ...rest);
    };
  return {
    ...orig,
    ...(typeof orig.jsxDEV === "function" ? { jsxDEV: wrap(orig.jsxDEV) } : {}),
    ...(typeof orig.jsx === "function" ? { jsx: wrap(orig.jsx) } : {}),
    ...(typeof orig.jsxs === "function" ? { jsxs: wrap(orig.jsxs) } : {}),
  };
});

const slots: unknown[] = [];
let cursor = 0;
vi.mock("react", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, any>;
  function fakeUseState(init: unknown) {
    const i = cursor++;
    if (i >= slots.length) slots[i] = typeof init === "function" ? (init as () => unknown)() : init;
    const set = (next: unknown) => {
      slots[i] = typeof next === "function" ? (next as (p: unknown) => unknown)(slots[i]) : next;
    };
    return [slots[i], set];
  }
  function fakeUseSyncExternalStore(_sub: unknown, getSnapshot: () => unknown) {
    return getSnapshot();
  }
  const patched = {
    ...(orig.default as object),
    useState: fakeUseState,
    useSyncExternalStore: fakeUseSyncExternalStore,
  };
  return {
    ...orig,
    useState: fakeUseState,
    useSyncExternalStore: fakeUseSyncExternalStore,
    default: patched,
  };
});

vi.mock("zustand", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, any>;
  return {
    ...orig,
    create: (initializer: any) => {
      const store = orig.create(initializer);
      const hook = (selector?: (s: any) => any) =>
        selector ? selector(store.getState()) : store.getState();
      return Object.assign(hook, store);
    },
  };
});
vi.mock("sonner", () => ({ toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }));
vi.mock("@/lib/sound", () => ({ playCue: vi.fn() }));
vi.mock("@/app/AppShell", () => ({ useMobileNav: () => ({ openMobileNav: vi.fn() }) }));

import { BrowserPage } from "./BrowserPage";
import { BrowserViewport } from "./BrowserViewport";
import { BrowserDockedStrip } from "./BrowserDockedStrip";
import { SecretInjectionCapsule } from "../secrets/SecretInjectionCapsule";

function textOf(children: unknown): string {
  if (children == null || typeof children === "boolean") return "";
  if (typeof children === "string" || typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.map(textOf).join("");
  if (typeof children === "object" && children !== null && "props" in children) {
    return textOf((children as { props?: { children?: unknown } }).props?.children);
  }
  return "";
}

function sampleStatus(overrides: Partial<BrowserStatusSnapshot> = {}): BrowserStatusSnapshot {
  return {
    configured: true,
    connected: true,
    mode: "agent_running",
    url: "https://portal.example.com/orders/verify",
    title: "采购平台 — 订单中心",
    viewport: { width: 1280, height: 800 },
    activeSubagentId: "sub_1",
    steps: [],
    pendingHandoff: null,
    targetFps: 15,
    tabs: [
      { id: "t1", url: "https://portal.example.com/orders/verify", title: "采购平台 — 订单中心", active: true },
      { id: "t2", url: "https://github.com/aster", title: "GitHub · Aster", active: false },
    ],
    updatedAt: Date.now(),
    ...overrides,
  };
}

function sampleSecretRequest(overrides: Partial<SecretInjectionRequestView> = {}): SecretInjectionRequestView {
  return {
    id: "sinj_capsule_1",
    purpose: "调用采购平台 API 查询本周异常订单",
    targetDomains: ["api.portal.example.com"],
    usage: "http",
    fields: [
      { key: "token", label: "API Token", secret: true, placeholder: "Authorization: Bearer" },
    ],
    requestedBy: "agent",
    createdAt: new Date().toISOString(),
    expiresAt: Date.now() + 292_000,
    allowPersist: true,
    ...overrides,
  };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

describe("终版三页 Stitch UI & 拟人化光标回归（AC-12/13/24/26/27）", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    slots.length = 0;
    cursor = 0;
    rendered.length = 0;
    configureApi({ baseUrl: "https://aster.test" });
    useBrowserStore.setState({
      status: sampleStatus(),
      statusLoaded: true,
      pendingHandoff: null,
      frameBlob: null,
      frameDataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg",
      frameVersion: 1,
      frameMeta: { width: 1280, height: 800, timestamp: Date.now() },
      cursor: {
        x: 0.65,
        y: 0.35,
        px: 832,
        py: 280,
        label: "@e15 点击中",
        clicking: true,
        visible: true,
        timestamp: Date.now(),
      },
      fps: 15,
      streamState: "open",
      stripExpanded: false,
    });
    useCredentialStore.setState({ pending: null, pendingInjection: null, settled: {} });
    fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("AC-12/AC-27: /browser 为 100% 全宽嵌入式 Chromium 窗口，彻底移除右侧「操作步骤流」侧栏", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={["/browser"]}>
        <BrowserPage />
      </MemoryRouter>,
    );

    expect(html).toContain("实时浏览器");
    expect(html).toContain("接管控制");
    expect(html).toContain("收起到对话");
    expect(html).toContain("截图发到对话");
    expect(html).toContain("清空登录态");
    expect(html).toContain("中止任务");
    expect(html).toContain("采购平台 — 订单中心");
    expect(html).toContain("https://portal.example.com/orders/verify");
    expect(html).toContain("CDP Live");
    expect(html).toContain("15 fps");
    // 彻底移除右侧操作步骤流侧栏
    expect(html).not.toContain("操作步骤流");
    expect(html).not.toContain("折叠步骤面板");
  });

  it("AC-26: BrowserViewport 仅渲染精致 AI 鼠标指针与点击涟漪（不渲染笨重文字徽标），人工接管态隐藏", () => {
    const runningHtml = renderToStaticMarkup(<BrowserViewport variant="workbench" />);
    expect(runningHtml).toContain('data-ai-cursor="true"');
    expect(runningHtml).toContain('data-ai-cursor-ripple="true"');
    // 严禁笨重文字徽标胶囊遮挡画面
    expect(runningHtml).not.toContain("@e15 点击中");

    // 切换为人工接管态：自动隐藏 AI 光标并升档至 30fps
    useBrowserStore.setState({
      status: sampleStatus({ mode: "human_takeover", targetFps: 30 }),
      fps: 30,
    });
    const takeoverHtml = renderToStaticMarkup(<BrowserViewport variant="workbench" />);
    expect(takeoverHtml).not.toContain('data-ai-cursor="true"');
    expect(takeoverHtml).toContain("30 fps");
  });

  it("AC-13: 对话页顶部吸附式浏览器条居中嵌入（绝无悬浮 PiP），支持收起/展开切换", () => {
    const collapsedHtml = renderToStaticMarkup(
      <MemoryRouter>
        <BrowserDockedStrip />
      </MemoryRouter>,
    );
    expect(collapsedHtml).toContain('data-browser-docked-strip="true"');
    expect(collapsedHtml).toContain("portal.example.com");
    expect(collapsedHtml).toContain("展开实时画面");
    expect(collapsedHtml).toContain('aria-expanded="false"');
    // 不得使用悬浮 PiP 定位
    expect(collapsedHtml).not.toContain("悬浮浏览器小窗");
    expect(collapsedHtml).not.toMatch(/\bfixed\b|\babsolute right-3 top-3\b/);

    // 展开后挂载等宽 16:9 实时画布
    useBrowserStore.setState({ stripExpanded: true });
    const expandedHtml = renderToStaticMarkup(
      <MemoryRouter>
        <BrowserDockedStrip />
      </MemoryRouter>,
    );
    expect(expandedHtml).toContain('aria-expanded="true"');
    expect(expandedHtml).toContain("收起实时画面");
    expect(expandedHtml).toContain("aspect-video");
  });

  it("AC-24: SecretInjectionCapsule 独立渲染安全盲注凭据胶囊，支持盲填提交与拒绝且零明文泄露", async () => {
    const req = sampleSecretRequest();
    useCredentialStore.setState({ pendingInjection: req });

    const renderCapsule = () => {
      cursor = 0;
      rendered.length = 0;
      return renderToStaticMarkup(<SecretInjectionCapsule />);
    };

    const html = renderCapsule();
    expect(html).toContain('data-secret-injection-capsule="true"');
    expect(html).toContain("安全盲注凭据");
    expect(html).toContain("仅限 api.portal.example.com");
    expect(html).toContain("HTTP 请求");
    expect(html).toContain("API Token");
    expect(html).toContain("加密保存供后续复用（仅限上述域名）");
    expect(html).toContain("安全注入");
    expect(html).toContain("拒绝");

    // 填明文 + 勾选持久化 + 提交
    const tokenInput = rendered.find((e) => e.type === "input" && e.props.name === "token");
    expect(tokenInput?.props.type).toBe("password");
    const secretVal = "tok_demo_9988776655";
    tokenInput!.props.onChange({ target: { value: secretVal } });
    const checkbox = rendered.find((e) => e.type === "input" && e.props.type === "checkbox");
    expect(checkbox?.props.checked).toBe(false);
    checkbox!.props.onChange({ target: { checked: true } });

    renderCapsule();
    const form = rendered.find((e) => e.type === "form");
    form!.props.onSubmit({ preventDefault() {} });
    await flush();

    const submitCall = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith(`/api/v1/secret-injections/${req.id}/submit`),
    );
    expect(submitCall).toBeTruthy();
    expect(JSON.parse(String((submitCall![1] as RequestInit).body))).toEqual({
      values: { token: secretVal },
      persist: true,
    });

    // 重新打开另一条请求：点击拒绝触发 cancel(denied)
    const req2 = sampleSecretRequest({ id: "sinj_capsule_2" });
    useCredentialStore.setState({ pendingInjection: req2 });
    slots.length = 0;
    renderCapsule();
    const denyBtn = rendered.find(
      (e) => e.type === "button" && /拒绝/.test(textOf(e.props.children)),
    );
    expect(denyBtn).toBeTruthy();
    denyBtn!.props.onClick();
    await flush();

    const cancelCall = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith(`/api/v1/secret-injections/${req2.id}/cancel`),
    );
    expect(cancelCall).toBeTruthy();
    expect(JSON.parse(String((cancelCall![1] as RequestInit).body))).toEqual({ reason: "denied" });
  });
});
