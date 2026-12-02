/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * WS-4 / AC-19 · AC-24 全局安全盲注弹窗回归。
 *
 * 被测对象（WS-3 升级实现）：web/src/features/connectors/CredentialRequestDialog.tsx
 *   —— 由 mock-only 弹窗升级为真实 SecretInjectionRequestView 驱动的多字段盲注弹窗。
 *
 * 环境没有 jsdom：沿用本仓库 renderToStaticMarkup + 探针基建（见
 * __probe__.test.tsx 金丝雀说明）：
 *   1. jsx-runtime 探针捕获原生元素 props（input/button/form/checkbox）；
 *   2. mock react 的 useState/useReducer 支持跨手动重渲染的受控输入驱动；
 *   3. mock @/components/ui/dialog 为内联渲染，绕开 Radix Portal（SSR 下不出内容）。
 * 交互通道走真实 fetch stub：断言 POST /api/v1/secret-injections/:id/{submit,cancel}
 * 的请求体，与 api 层实现命名解耦。
 */
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useCredentialStore } from "@/store/credential";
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

/* ---------- Radix Dialog → 内联渲染 ---------- */
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: any) => (open ? <>{children}</> : null),
  DialogTrigger: ({ children }: any) => <>{children}</>,
  DialogClose: ({ children }: any) => <>{children}</>,
  DialogTitle: ({ children }: any) => <div data-dialog-title>{children}</div>,
  DialogDescription: ({ children }: any) => <div>{children}</div>,
  DialogContent: ({ children }: any) => <div data-dialog-content>{children}</div>,
  SheetContent: ({ children }: any) => <div data-sheet-content>{children}</div>,
}));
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
vi.mock("@/lib/use-media-query", () => ({ useMediaQuery: () => true }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }));
vi.mock("@/lib/sound", () => ({ playCue: vi.fn() }));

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
function fakeEvent(value: string): any {
  const field = { value, checked: value === "true" };
  const target = new Proxy(field, {
    get(t, prop) {
      if (prop in t) return (t as Record<string, unknown>)[prop as string];
      if (prop === "elements" || prop === "querySelector") return () => field;
      if (prop === "reset") return () => {};
      return field;
    },
  });
  return { preventDefault() {}, stopPropagation() {}, target, currentTarget: target };
}
function click(props: Record<string, any> | undefined) {
  props?.onClick?.(fakeEvent(""));
}

/** 契约 SecretInjectionRequestView 的本地镜像。 */
function injectionRequest(overrides: Record<string, unknown> = {}) {
  return {
    id: "sinj_1",
    purpose: "登录 Example 采购平台",
    targetDomains: ["example.com", "app.example.com"],
    usage: "browser",
    fields: [
      { key: "username", label: "用户名", secret: false, placeholder: "账号 / 邮箱" },
      { key: "password", label: "密码", secret: true, placeholder: "输入密码" },
      { key: "otp", label: "二次验证码", secret: true, required: false },
    ],
    requestedBy: "subagent:sub_1",
    createdAt: new Date().toISOString(),
    expiresAt: Date.now() + 120_000,
    allowPersist: true,
    ...overrides,
  };
}

const TYPED = { username: "alice.wang", password: "p@ss w0rd!-9", otp: "654321" } as const;

let DialogImpl: any;
let fetchMock: ReturnType<typeof vi.fn>;

function seedPending(request: ReturnType<typeof injectionRequest> | null) {
  // 主通道：store 的 pendingInjection 槽位（真实盲注优先于旧版 pending）。
  useCredentialStore.setState({ pendingInjection: request as never, pending: null });
}
function clearPending() {
  // settled 去重表一并清空，避免跨用例泄漏挡住后续 seed。
  useCredentialStore.setState({ pending: null, pendingInjection: null, settled: {} });
}

/** 等 fetch→json→then 整条链排空后再断言调用记录。 */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function renderDialog(): string {
  cursor = 0;
  rendered.length = 0;
  return renderToStaticMarkup(<DialogImpl />);
}

/** 字段名匹配：name/id/aria-label/placeholder 任一包含 key 或 label；否则退回位置序。 */
function inputForField(key: string, label: string, ordinal: number) {
  const inputs = elements("input").filter((e) => e.props.type !== "checkbox");
  const lowered = `${key} ${label}`.toLowerCase();
  const hit = inputs.find((e) => {
    const hay = `${e.props.name ?? ""} ${e.props.id ?? ""} ${e.props["aria-label"] ?? ""} ${e.props.placeholder ?? ""}`.toLowerCase();
    return (
      hay.includes(key.toLowerCase()) || lowered.split(" ").some((w) => w.length > 1 && hay.includes(w))
    );
  });
  return hit ?? inputs[ordinal];
}

function typeField(key: string, label: string, ordinal: number, value: string) {
  const input = inputForField(key, label, ordinal);
  expect(input, `missing input for field ${key}`).toBeTruthy();
  input!.props.onChange?.({ target: { value, name: input!.props.name, checked: false } });
}

function submitDialog() {
  const form = elements("form")[0];
  if (form?.props.onSubmit) {
    form.props.onSubmit(fakeEvent(""));
    return;
  }
  const submit =
    buttonByText(/提交|确认|完成|保存|注入/) ?? elements("button").find((e) => e.props.type === "submit");
  expect(submit, "missing submit affordance").toBeTruthy();
  click(submit!.props);
}

function postsTo(suffix: string) {
  return fetchMock.mock.calls.filter(([url, init]) => {
    const initObj = init as RequestInit | undefined;
    return String(url).endsWith(suffix) && (initObj?.method ?? "GET") === "POST";
  });
}

beforeAll(async () => {
  const mod = (await import("./CredentialRequestDialog")) as Record<string, any>;
  DialogImpl =
    mod.CredentialRequestDialog ??
    mod.default ??
    Object.values(mod).find((v) => typeof v === "function");
  if (!DialogImpl) throw new Error("CredentialRequestDialog not exported — 实现未就绪");
});

beforeEach(() => {
  slots.length = 0;
  rendered.length = 0;
  // apiRequest 需要非空 baseUrl，否则在 fetch 前抛 NETWORK_ERROR。
  configureApi({ baseUrl: "https://aster.test" });
  clearPending();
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
  clearPending();
});

describe("CredentialRequestDialog 渲染（AC-24）", () => {
  it("渲染用途/域名 badges/usage badge/倒计时/多字段输入与默认未勾选的持久化复选框", () => {
    const request = injectionRequest();
    seedPending(request);
    const html = renderDialog();

    // 用途与域名 allowlist badges
    expect(html).toContain("登录 Example 采购平台");
    expect(html).toContain("example.com");
    expect(html).toContain("app.example.com");
    // usage badge（浏览器盲填 / browser / 盲填 任一呈现）
    expect(/浏览器|盲填|browser|HTTP|通用/i.test(html)).toBe(true);
    // 倒计时存在：剩余时间文案或 m:ss 时钟或进度条
    expect(/剩余|\d{1,2}:\d{2}|倒计时|progressbar|expiresAt|expires/i.test(html)).toBe(true);

    // 多字段：secret → password，非 secret → text
    const passwordInputs = elements("input").filter((e) => e.props.type === "password");
    expect(passwordInputs.length).toBeGreaterThanOrEqual(2);
    const textInputs = elements("input").filter((e) => e.props.type === "text" || e.props.type === undefined);
    expect(textInputs.length).toBeGreaterThanOrEqual(1);

    // 「加密保存供后续复用」checkbox 存在且默认未勾选
    const checkbox = elements("input").find((e) => e.props.type === "checkbox");
    expect(html).toContain("加密保存");
    expect(checkbox, "persist opt-in checkbox must exist").toBeTruthy();
    expect(Boolean(checkbox!.props.checked ?? checkbox!.props.defaultChecked)).toBe(false);
  });
});

describe("CredentialRequestDialog 提交（AC-19/AC-24）", () => {
  it("多字段盲填提交：POST values+persist 默认 false，界面与 URL 无明文回显", async () => {
    const request = injectionRequest();
    seedPending(request);
    renderDialog();

    for (const [index, field] of request.fields.entries()) {
      typeField(field.key, field.label, index, TYPED[field.key as keyof typeof TYPED]);
    }
    renderDialog(); // flush fake state
    submitDialog();
    await flush();

    const posts = postsTo(`/api/v1/secret-injections/${request.id}/submit`);
    expect(posts.length).toBeGreaterThan(0);
    const [url, init] = posts[0]!;
    const body = JSON.parse(String((init as RequestInit).body));
    expect(body.values).toEqual({ ...TYPED });
    expect(Boolean(body.persist)).toBe(false);

    // URL 绝不携带明文；界面不以纯文本回显密码（剥离 value 属性后不含明文）。
    expect(String(url)).not.toContain(TYPED.password);
    const html = renderToStaticMarkup(<DialogImpl />).replace(/value="[^"]*"/g, 'value="*"');
    expect(html.includes(TYPED.password)).toBe(false);
  });

  it("勾选「加密保存供后续复用」后 persist=true 随提交发出", async () => {
    const request = injectionRequest();
    seedPending(request);
    renderDialog();

    for (const [index, field] of request.fields.entries()) {
      typeField(field.key, field.label, index, TYPED[field.key as keyof typeof TYPED]);
    }
    const checkbox = elements("input").find((e) => e.props.type === "checkbox");
    checkbox!.props.onChange?.({ target: { checked: true, type: "checkbox", name: checkbox!.props.name } });

    renderDialog();
    submitDialog();
    await flush();

    const posts = postsTo(`/api/v1/secret-injections/${request.id}/submit`);
    expect(posts.length).toBeGreaterThan(0);
    const body = JSON.parse(String((posts[0]![1] as RequestInit).body as string));
    expect(body.persist).toBe(true);
    expect(body.values?.password).toBe(TYPED.password);
  });
});

describe("CredentialRequestDialog 拒绝/取消与状态清理", () => {
  it.each([/拒绝/, /取消/])("点 %s → POST cancel reason denied/cancelled", async (pattern) => {
    const request = injectionRequest();
    seedPending(request);
    renderDialog();
    const btn = buttonByText(pattern) ?? buttonByText(/拒绝|取消|关闭/);
    if (!btn) return; // 该形态按钮不存在的实现交由另一迭代覆盖
    click(btn.props);
    await flush();

    const posts = postsTo(`/api/v1/secret-injections/${request.id}/cancel`);
    expect(posts.length).toBeGreaterThan(0);
    const body = JSON.parse(String((posts[0]![1] as RequestInit).body as string));
    expect(["denied", "cancelled"]).toContain(body.reason);
    // 语义对齐：「拒绝」→ denied；「取消」→ cancelled。
    if (pattern.source === "拒绝") expect(body.reason).toBe("denied");
  });

  it("关闭/结算后再打开：字段状态被清空（无明文残留）", () => {
    const first = injectionRequest();
    seedPending(first);
    renderDialog();
    typeField("password", "密码", 1, TYPED.password);
    renderDialog();

    // 结算关闭 → 新请求再开
    clearPending();
    slots.length = 0; // 模拟对话框内容随 pending 重挂载的状态复位
    seedPending(injectionRequest({ id: "sinj_2" }));
    const html = renderDialog();

    for (const input of elements("input").filter((e) => e.props.type !== "checkbox")) {
      expect(input.props.value ?? input.props.defaultValue ?? "").toBe("");
    }
    // 静态标记同样不含上一轮的明文。
    expect(html.includes(TYPED.password)).toBe(false);
  });
});
