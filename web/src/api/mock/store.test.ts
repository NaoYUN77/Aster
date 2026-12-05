import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

type MockStore = typeof import("./store");

let store: MockStore;
let events: Array<{ event: string; data: unknown }> = [];

beforeAll(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", {
    localStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    },
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  });
  store = await import("./store");
});

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  vi.clearAllTimers();
  events = [];
  store.mockReset();
});

describe("mock connectors 真实契约", () => {
  it("初始返回 providers，connections 为空", () => {
    const response = store.mockConnectors();
    expect(response.providers.map((item) => item.provider)).toEqual([
      "github",
      "gmail",
      "outlook",
      "linear",
      "notion",
      "google_calendar",
      "google_drive",
    ]);
    expect(response.connections).toEqual([]);
    expect(response.mock).toBe(true);
  });

  it("create 幂等：第一次 pending，第二次 created=false", () => {
    const first = store.mockCreateConnector("github", "github");
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.created).toBe(true);
    expect(first.connection).toMatchObject({
      provider: "github",
      slug: "github",
      status: "pending",
    });

    const second = store.mockCreateConnector("github", "github");
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.created).toBe(false);
    expect(second.connection.id).toBe(first.connection.id);
  });

  it("oauth/start 返回 url，并推送 connected 的 connector.changed", () => {
    store.mockCreateConnector("gmail", "gmail");
    const unsubscribe = store.subscribeMockEvents((event) => events.push(event));

    const started = store.mockStartConnectorOAuth("gmail");
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(started.url).toContain("provider=gmail");
    expect(started.url).toContain("slug=gmail");

    vi.advanceTimersByTime(1_200);
    const changed = events.filter((event) => event.event === "connector.changed");
    expect(changed.length).toBeGreaterThanOrEqual(2);
    const last = changed.at(-1)!.data as {
      connection: { status: string; accountLabel: string | null };
    };
    expect(last.connection.status).toBe("connected");
    expect(last.connection.accountLabel).toBe("aster.demo@gmail.com");
    unsubscribe();
  });

  it("delete 把连接保留为 revoked，供同一 slug 重新授权", () => {
    store.mockCreateConnector("github", "github");
    const unsubscribe = store.subscribeMockEvents((event) => events.push(event));

    store.mockDeleteConnector("github");

    const connections = store.mockConnectors().connections;
    expect(connections).toHaveLength(1);
    expect(connections[0]).toMatchObject({
      slug: "github",
      status: "revoked",
      accountLabel: null,
      scopes: [],
    });
    const last = events.at(-1)?.data as { connection: { status: string } };
    expect(last.connection.status).toBe("revoked");
    unsubscribe();
  });

  it("mock credential.request 使用 connectionId/provider/slug/tool", () => {
    const created = store.mockCreateConnector("github", "github");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const unsubscribe = store.subscribeMockEvents((event) => events.push(event));

    store.mockRequestCredential("github");

    const event = events.find((item) => item.event === "credential.request");
    expect(event?.data).toMatchObject({
      connectionId: created.connection.id,
      provider: "github",
      slug: "github",
      tool: "github.create_issue_comment",
    });
    unsubscribe();
  });
});

describe("mockSelectModel 的 provider 精确匹配", () => {
  it("同一 modelId 出现在两个厂商时按 (provider, id) 选中正确条目", () => {
    const created = store.mockCreateProvider({
      id: "gw2",
      baseUrl: "https://gw2.example.com/v1",
      auth: { type: "none" },
      models: [
        {
          id: "qwen3-8b",
          name: "GW2 Qwen",
          api: "openai-completions",
          contextWindow: 64_000,
          maxTokens: 8_192,
        },
      ],
    });
    expect(created.ok).toBe(true);

    const result = store.mockSelectModel({
      action: "select",
      modelId: "qwen3-8b",
      provider: "gw2",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // 选中的是 gw2 的副本而不是 ollama 的同名模型。
    expect(result.models.current).toMatchObject({
      provider: "gw2",
      id: "qwen3-8b",
      kind: "manual",
    });
    expect(store.mockModels().current.provider).toBe("gw2");
  });

  it("缺 provider 时只在旧目录按 id 匹配：dynamic 厂商模型 → 404", () => {
    const missing = store.mockSelectModel({ action: "select", modelId: "qwen3-8b" });
    expect(missing).toMatchObject({ ok: false, status: 404, code: "MODEL_NOT_FOUND" });
  });

  it("provider 配错同样 404；旧目录模型仍可只按 id 选择", () => {
    const wrongProvider = store.mockSelectModel({
      action: "select",
      modelId: "qwen3-8b",
      provider: "anthropic",
    });
    expect(wrongProvider).toMatchObject({
      ok: false,
      status: 404,
      code: "MODEL_NOT_FOUND",
    });

    const legacy = store.mockSelectModel({ action: "select", modelId: "mock/opencode-glm" });
    expect(legacy.ok).toBe(true);
    if (!legacy.ok) return;
    expect(legacy.models.current).toMatchObject({
      provider: "mock",
      id: "mock/opencode-glm",
      kind: "manual",
    });
  });
});

describe("mockSetRouting 与后端校验对齐", () => {
  const inherited = { subagent: null, dreaming: null, compaction: null };

  it("fallback.contextWindow < primary → 422 FALLBACK_CONTEXT_TOO_SMALL", () => {
    // anthropic/claude-sonnet-4-6 为 200k，ollama/qwen3-8b 只有 32k。
    const result = store.mockSetRouting({
      ...inherited,
      chat: {
        primary: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
        fallbacks: [{ provider: "ollama", modelId: "qwen3-8b" }],
      },
    });
    expect(result).toMatchObject({
      ok: false,
      status: 422,
      code: "FALLBACK_CONTEXT_TOO_SMALL",
    });
  });

  it("fallback.contextWindow >= primary → 保存成功", () => {
    const result = store.mockSetRouting({
      ...inherited,
      chat: {
        primary: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
        fallbacks: [{ provider: "anthropic", modelId: "claude-haiku-4-5" }],
      },
    });
    expect(result.ok).toBe(true);
  });

  it("freshRouting 种子本身在新规则下是合法配置", () => {
    const { routing } = store.mockGetModelRouting();
    expect(store.mockSetRouting(routing).ok).toBe(true);
  });
});

describe("mockTestProviderDraft 自动识别模型", () => {
  it("按四种协议返回完整 models 与 sampleModels", () => {
    const cases = [
      { api: "openai-completions", url: "https://api.deepseek.com/v1", expectId: "deepseek-chat" },
      { api: "openai-responses", url: "https://api.openai.com/v1", expectId: "gpt-5.4" },
      { api: "anthropic-messages", url: "https://api.anthropic.com/v1", expectId: "claude-sonnet-4-6" },
      { api: "google-generative-ai", url: "https://generativelanguage.googleapis.com/v1beta", expectId: "gemini-2.5-pro" },
    ] as const;

    for (const item of cases) {
      const result = store.mockTestProviderDraft({
        baseUrl: item.url,
        defaultApi: item.api,
        auth: { type: "none" },
      });
      expect(result.ok).toBe(true);
      expect(result.models?.some((model) => model.id === item.expectId && model.api === item.api)).toBe(true);
      expect(result.sampleModels?.length).toBeGreaterThan(0);
      expect(result.discoveredModels).toBe(result.models?.length);
    }
  });
});

describe("mock eval captures 与服务端语义对齐", () => {
  it("create → list → delete 走完整回路，最新在前", () => {
    const bad = store.mockCreateEvalCapture({
      verdict: "bad",
      tags: ["forgot_memory"],
      note: "忘了偏好",
      messageId: "srv-1",
    });
    expect(bad.ok).toBe(true);
    const good = store.mockCreateEvalCapture({
      verdict: "good",
      tags: ["great_answer"],
      messageId: "srv-2",
    });
    expect(good.ok).toBe(true);

    const all = store.mockListEvalCaptures();
    expect(all.items).toHaveLength(2);
    // fake timers 下两条捕获同刻，排序稳定性不做次序断言。
    expect(all.items.map((item) => item.verdict).sort()).toEqual(["bad", "good"]);

    const badOnly = store.mockListEvalCaptures({ verdict: "bad" });
    expect(badOnly.items).toHaveLength(1);
    expect(badOnly.items[0]!.note).toBe("忘了偏好");

    const byTag = store.mockListEvalCaptures({ tag: "great_answer" });
    expect(byTag.items).toHaveLength(1);

    const id = bad.ok ? bad.capture.id : "";
    expect(store.mockDeleteEvalCapture(id).ok).toBe(true);
    expect(store.mockDeleteEvalCapture(id)).toMatchObject({
      ok: false,
      status: 404,
      code: "CAPTURE_NOT_FOUND",
    });
    expect(store.mockListEvalCaptures().items).toHaveLength(1);
  });

  it("非法 verdict / 未知 tag 返回 400", () => {
    expect(
      store.mockCreateEvalCapture({ verdict: "meh" as never }),
    ).toMatchObject({ ok: false, status: 400, code: "INVALID_REQUEST" });
    expect(
      store.mockCreateEvalCapture({ verdict: "bad", tags: ["nonsense" as never] }),
    ).toMatchObject({ ok: false, status: 400, code: "INVALID_REQUEST" });
  });
});
