/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * WS-4 / AC-09 · AC-14 对话框内嵌扫码/验证码接管卡片回归。
 *
 * 被测对象（WS-3 实现）：web/src/features/browser/BrowserHandoffCard.tsx
 *
 * 测试环境没有 jsdom/testing-library。交互驱动用本仓库既有的
 * renderToStaticMarkup 风格 + 两件探针基建（与 __probe__.test.tsx 金丝雀一致）：
 *   1. jsx-runtime 探针捕获渲染出的原生元素 props（拿到 button/input/form 的
 *      onClick / onChange / onSubmit 与 img/a 属性）；
 *   2. mock react 的 useState/useReducer —— 按调用顺序索引、跨手动重渲染保留，
 *      使受控输入的「输入→提交」链路可在无 DOM 下驱动。
 * 若金丝雀失败，本文件交互断言一律按「测试需校准」处理而非实现缺陷。
 *
 * 通道兜底：卡片可能直接调 @/api/browser（走 fetch，本测试 stub 全局 fetch 断言
 * 真实请求体），也可能沿用 ConnectorCard 式回调 props（onResolve/onOpen），
 * 两种接线都被断言覆盖。
 */
import { useLocation, MemoryRouter } from "react-router-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { configureApi } from "@/api/client";

/* ---------- jsx 探针 ---------- */
const rendered: { type: unknown; props: Record<string, any> }[] = [];
const record = (type: unknown, props: Record<string, any>) => {
  rendered.push({ type, props });
};
vi.mock("react/jsx-runtime", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, any>;
  const wrap =
    (fn: any) =>
    (type: unknown, props: Record<string, any>, ...rest: unknown[]) => {
      record(type, props);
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
      record(type, props);
      return fn(type, props, ...rest);
    };
  return {
    ...orig,
    ...(typeof orig.jsxDEV === "function" ? { jsxDEV: wrap(orig.jsxDEV) } : {}),
    ...(typeof orig.jsx === "function" ? { jsx: wrap(orig.jsx) } : {}),
    ...(typeof orig.jsxs === "function" ? { jsxs: wrap(orig.jsxs) } : {}),
  };
});

/* ---------- fake useState/useReducer（跨 render 保留） ---------- */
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
  function fakeUseReducer(
    reducer: (s: unknown, a: unknown) => unknown,
    init: unknown,
    create?: (v: unknown) => unknown,
  ) {
    const i = cursor++;
    if (i >= slots.length) slots[i] = create ? create(init) : init;
    return [slots[i], (action: unknown) => (slots[i] = reducer(slots[i], action))];
  }
  function fakeUseSyncExternalStore(_sub: unknown, getSnapshot: () => unknown) {
    return getSnapshot();
  }
  const patched = {
    ...(orig.default as object),
    useState: fakeUseState,
    useReducer: fakeUseReducer,
    useSyncExternalStore: fakeUseSyncExternalStore,
  };
  return {
    ...orig,
    useState: fakeUseState,
    useReducer: fakeUseReducer,
    useSyncExternalStore: fakeUseSyncExternalStore,
    default: patched,
  };
});

/* ---------- 外部依赖打桩 ---------- */
vi.mock("sonner", () => ({ toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }));
vi.mock("@/lib/sound", () => ({ playCue: vi.fn() }));

/* ---------- useNavigate 记录器：SSR 下 navigate() 不可观测，改为记录调用 ---------- */
const navigations: string[] = [];
vi.mock("react-router-dom", async (importOriginal) => {
  const orig = (await importOriginal()) as Record<string, any>;
  return {
    ...orig,
    useNavigate: () => {
      const nav = orig.useNavigate();
      return (...args: unknown[]) => {
        navigations.push(String(args[0]));
        try {
          nav(...args);
        } catch {
          /* SSR 环境下真实 navigate 为 no-op */
        }
      };
    },
  };
});

/* ---------- 探针工具 ---------- */
function textOf(children: unknown): string {
  if (children == null || typeof children === "boolean") return "";
  if (typeof children === "string" || typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.map(textOf).join("");
  if (typeof children === "object" && children !== null && "props" in children) {
    return textOf((children as { props?: { children?: unknown } }).props?.children);
  }
  return "";
}
function elements(type: string) {
  return rendered.filter((e) => e.type === type);
}
function buttonByText(pattern: RegExp) {
  return elements("button").find((e) => pattern.test(textOf(e.props.children)));
}
function fakeEvent(): any {
  const target = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === "elements") {
          return new Proxy(
            { namedItem: () => ({ value: "" }) },
            { get: (t, p) => (p === "namedItem" ? t.namedItem : { value: "" }) },
          );
        }
        if (prop === "querySelector") return () => ({ value: "" });
        if (prop === "reset") return () => {};
        return { value: "" };
      },
    },
  );
  return { preventDefault() {}, stopPropagation() {}, target, currentTarget: target };
}
function click(props: Record<string, any> | undefined) {
  props?.onClick?.(fakeEvent());
}

/** 契约 BrowserHandoffView 的本地镜像（web 侧不直接 import 后端文件）。 */
function handoff(overrides: Record<string, unknown> = {}) {
  return {
    id: "hand_1",
    subagentId: "sub_1",
    kind: "qr_scan",
    title: "需要你介入 · 扫码登录",
    message: "请用手机扫码完成登录",
    url: "https://portal.example.com/login",
    snapshotDataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg",
    createdAt: new Date().toISOString(),
    status: "pending",
    ...overrides,
  };
}

let Card: any;
let currentPath = "";
let fetchMock: ReturnType<typeof vi.fn>;
let onResolveSpy: ReturnType<typeof vi.fn>;
let onAbortSpy: ReturnType<typeof vi.fn>;
let onOpenSpy: ReturnType<typeof vi.fn>;

function LocationProbe() {
  currentPath = useLocation().pathname;
  return null;
}

async function browserStore(): Promise<any> {
  try {
    const mod = (await import("@/store/browser")) as Record<string, any>;
    return mod.useBrowserStore ?? mod.browserStore ?? null;
  } catch {
    return null;
  }
}

async function seedStore(view: ReturnType<typeof handoff>) {
  const store = await browserStore();
  // useBrowserStore.pendingHandoff（实现已锁定）；纯 props 驱动的变体忽略 store。
  store?.setState?.({ pendingHandoff: view });
}

/** 等 fetch→json→then 整条微任务/宏任务链排空后再断言调用记录。 */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function renderCard(view: ReturnType<typeof handoff>): string {
  cursor = 0;
  rendered.length = 0;
  return renderToStaticMarkup(
    <MemoryRouter>
      <>
        <Card handoff={view} onResolve={onResolveSpy} onAbort={onAbortSpy} onOpen={onOpenSpy} />
        <LocationProbe />
      </>
    </MemoryRouter>,
  );
}

function postedResolves() {
  return fetchMock.mock.calls.filter(([url, init]) => {
    const initObj = init as RequestInit | undefined;
    return String(url).includes("/resolve") && (initObj?.method ?? "GET") === "POST";
  });
}

/** 断言语义：handoff 已按预期 action 被 resolve（fetch 通道或回调通道任一）。 */
function expectResolved(expected: Record<string, unknown>, handoffId: string) {
  const calls = postedResolves();
  if (calls.length > 0) {
    const [url, init] = calls[calls.length - 1]!;
    expect(String(url)).toContain(`/api/v1/browser/handoffs/${handoffId}/resolve`);
    expect(JSON.parse(String((init as RequestInit).body))).toMatchObject(expected);
    return;
  }
  for (const spy of [onResolveSpy, onAbortSpy]) {
    const hit = spy.mock.calls.find((args) =>
      JSON.stringify(args).includes(`"${String(expected.action)}"`),
    );
    if (hit) {
      if (expected.code !== undefined) {
        expect(JSON.stringify(hit)).toContain(String(expected.code));
      }
      return;
    }
  }
  throw new Error(
    `no resolve channel observed for action ${JSON.stringify(expected)} — ` +
      "卡片既未发起 fetch 也未调用注入的 onResolve 回调，需要校准卡片接线方式",
  );
}

beforeAll(async () => {
  const mod = (await import("./BrowserHandoffCard")) as Record<string, any>;
  Card =
    mod.BrowserHandoffCard ??
    mod.default ??
    Object.values(mod).find((v) => typeof v === "function");
  if (!Card) throw new Error("BrowserHandoffCard not exported — 实现未就绪");
});

beforeEach(async () => {
  slots.length = 0;
  rendered.length = 0;
  navigations.length = 0;
  currentPath = "";
  // apiRequest 需要非空 baseUrl，否则在 fetch 前抛 NETWORK_ERROR。
  configureApi({ baseUrl: "https://aster.test" });
  (await browserStore())?.setState?.({ pendingHandoff: null });
  onResolveSpy = vi.fn();
  onAbortSpy = vi.fn();
  onOpenSpy = vi.fn();
  fetchMock = vi.fn().mockResolvedValue(
    new Response(JSON.stringify({ handoff: handoff({ status: "resolved" }) }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  );
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("BrowserHandoffCard 渲染（AC-14）", () => {
  it("qr_scan：展示标题/说明/页面快照与操作按钮", async () => {
    const view = handoff();
    await seedStore(view);
    const html = renderCard(view);
    expect(html).toContain("需要你介入");
    expect(html).toContain("请用手机扫码完成登录");

    const img = elements("img").find((e) => String(e.props.src ?? "").startsWith("data:image/"));
    expect(img, "card must render the page snapshot for QR display").toBeTruthy();
    expect(String(img!.props.src)).toBe(view.snapshotDataUrl);

    expect(buttonByText(/我已扫码/) ?? buttonByText(/继续/)).toBeTruthy();
    expect(buttonByText(/中止任务|中止|取消任务/)).toBeTruthy();
  });

  it("verification_code：渲染验证码输入框与提交按钮", async () => {
    const view = handoff({ kind: "verification_code", codeHint: "6 位数字" });
    await seedStore(view);
    renderCard(view);
    const input = elements("input").find(
      (e) => e.props.type === "text" || e.props.type === undefined || e.props.inputMode === "numeric",
    );
    expect(input, "verification_code handoff must render a code input").toBeTruthy();
    expect(buttonByText(/提交验证码/) ?? elements("button").find((e) => e.props.type === "submit")).toBeTruthy();
  });
});

describe("BrowserHandoffCard 三路径 resolve（AC-09）", () => {
  it("点「我已扫码，继续执行」→ resolve {action:continue}", async () => {
    const view = handoff();
    await seedStore(view);
    renderCard(view);
    const btn = buttonByText(/我已扫码/) ?? buttonByText(/继续执行|继续/);
    expect(btn).toBeTruthy();
    click(btn!.props);
    await flush();
    expectResolved({ action: "continue" }, view.id);
  });

  it("输入验证码后「提交验证码并继续」→ resolve {action:submit_code,code}", async () => {
    const view = handoff({ kind: "verification_code" });
    await seedStore(view);
    renderCard(view);

    const input = elements("input").find(
      (e) => e.props.type === "text" || e.props.type === undefined || e.props.inputMode === "numeric",
    );
    expect(input).toBeTruthy();
    input!.props.onChange?.({ target: { value: "123456", name: input!.props.name } });

    renderCard(view); // 二次渲染：让受控 value 反映 fake useState 的新值
    const submitBtn =
      buttonByText(/提交验证码/) ?? elements("button").find((e) => e.props.type === "submit");
    const form = elements("form")[0];
    if (submitBtn?.props.onClick) {
      click(submitBtn.props);
    } else if (form?.props.onSubmit) {
      form.props.onSubmit(fakeEvent());
    } else if (submitBtn) {
      click(submitBtn.props);
    } else {
      throw new Error("未找到提交验证码的按钮或表单 — 需要校准选择器");
    }

    await flush();
    expectResolved({ action: "submit_code", code: "123456" }, view.id);
  });

  it("「中止任务」→ resolve {action:abort}", async () => {
    const view = handoff();
    await seedStore(view);
    renderCard(view);
    const btn = buttonByText(/中止任务|中止|取消任务/);
    expect(btn).toBeTruthy();
    click(btn!.props);
    await flush();
    expectResolved({ action: "abort" }, view.id);
  });
});

describe("BrowserHandoffCard 全屏接管入口", () => {
  it("「全屏浏览器接管 ↗」指向 /browser（链接或路由导航）", async () => {
    const view = handoff();
    await seedStore(view);
    renderCard(view);
    const anchor = elements("a").find(
      (e) =>
        /全屏|接管/.test(textOf(e.props.children)) ||
        String(e.props.href ?? "").includes("/browser"),
    );
    if (anchor) {
      expect(String(anchor.props.href)).toContain("/browser");
      return;
    }
    const btn = buttonByText(/全屏/);
    expect(btn, "需要全屏接管入口（链接或按钮）").toBeTruthy();
    click(btn!.props);
    renderCard(view); // flush fake state
    await flush();
    expect(
      currentPath === "/browser" ||
        navigations.includes("/browser") ||
        onOpenSpy.mock.calls.length > 0,
      "全屏入口应导航到 /browser（Link/navigate）或回调 onOpen",
    ).toBe(true);
  });
});
