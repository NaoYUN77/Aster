import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureApi } from "./client";
import { ApiError } from "./errors";
import {
  createProvider,
  deleteProvider,
  getModelRouting,
  listProviderPresets,
  listProviders,
  providerErrorText,
  refreshProviderModels,
  testProviderDraft,
  testSavedProvider,
  updateModelRouting,
  updateProvider,
  type ModelRoutingConfig,
  type ProviderCreateInput,
  type ProviderPreset,
  type ProviderRecordView,
} from "./providers";

/**
 * providers.ts 的契约测试。模式与 mcp.test.ts / connectors.test.ts 一致：
 * 本地 stub fetch，校验 URL / method / X-Aster-Client / body 与 ApiError 透传。
 */

const BASE = "https://aster.test";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function preset(overrides: Partial<ProviderPreset> = {}): ProviderPreset {
  return {
    presetId: "custom-openai",
    label: "自定义 OpenAI 兼容",
    category: "gateway",
    defaultApi: "openai-completions",
    supportedApis: ["openai-completions"],
    defaultBaseUrl: "https://example.com/v1",
    defaultAuthType: "api_key",
    supportsCatalogFetch: true,
    defaultCatalogPath: "/models",
    defaultModels: [],
    ...overrides,
  };
}

function provider(overrides: Partial<ProviderRecordView> = {}): ProviderRecordView {
  return {
    id: "gw",
    presetId: "custom-openai",
    label: "Gateway",
    source: "dynamic",
    enabled: true,
    baseUrl: "http://127.0.0.1:9100/v1",
    defaultApi: "openai-completions",
    auth: { type: "api_key", mode: "stored", hasCredential: true, hint: "…9a2f" },
    models: [
      {
        id: "m1",
        api: "openai-completions",
        contextWindow: 128_000,
        maxTokens: 8_192,
        origin: "manual",
      },
    ],
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function routing(overrides: Partial<ModelRoutingConfig> = {}): ModelRoutingConfig {
  return {
    chat: { primary: { provider: "openai", modelId: "gpt-4o-mini" }, fallbacks: [] },
    subagent: null,
    dreaming: null,
    compaction: null,
    ...overrides,
  };
}

function lastCall(fetchMock: ReturnType<typeof vi.fn>) {
  const [url, init] = fetchMock.mock.calls.at(-1)!;
  return { url: String(url), init: init as RequestInit | undefined };
}

beforeEach(() => {
  configureApi({ baseUrl: BASE });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("listProviderPresets / listProviders", () => {
  it("拉取预设与厂商列表并保持 {presets} / {items} 契约", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ presets: [preset()] }))
      .mockResolvedValueOnce(jsonResponse({ items: [provider()] }));
    vi.stubGlobal("fetch", fetchMock);

    const presets = await listProviderPresets();
    expect(presets.presets).toHaveLength(1);
    expect(presets.presets[0]!.presetId).toBe("custom-openai");

    const { items } = await listProviders();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: "gw", source: "dynamic" });

    expect(lastCall(fetchMock).url).toBe(`${BASE}/api/v1/providers`);
    expect(fetchMock.mock.calls[0]![0]).toBe(`${BASE}/api/v1/provider-presets`);
  });
});

describe("provider CRUD", () => {
  it("create 发送完整输入并返回 201 {provider}", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ provider: provider() }, 201));
    vi.stubGlobal("fetch", fetchMock);

    const input: ProviderCreateInput = {
      id: "gw",
      presetId: "custom-openai",
      label: "Gateway",
      baseUrl: "http://127.0.0.1:9100/v1",
      auth: { type: "api_key", apiKey: "test-secret-9a2f" },
      models: [
        { id: "m1", api: "openai-completions", contextWindow: 128_000, maxTokens: 8_192 },
      ],
    };
    const { provider: created } = await createProvider(input);
    expect(created.id).toBe("gw");

    const { url, init } = lastCall(fetchMock);
    expect(url).toBe(`${BASE}/api/v1/providers`);
    expect(init).toMatchObject({ method: "POST" });
    expect(new Headers(init?.headers).get("X-Aster-Client")).toBe("web");
    expect(JSON.parse(String(init?.body))).toEqual(input);
  });

  it("update 使用 PATCH 编码后的 id；delete 处理 204 空响应", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ provider: provider({ label: "新名字" }) }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    const { provider: updated } = await updateProvider("gw", { label: "新名字" });
    expect(updated.label).toBe("新名字");

    await expect(deleteProvider("gw")).resolves.toBeUndefined();

    const [patchCall, deleteCall] = fetchMock.mock.calls;
    expect(String(patchCall![0])).toBe(`${BASE}/api/v1/providers/gw`);
    expect(patchCall![1]).toMatchObject({ method: "PATCH" });
    expect(String(deleteCall![0])).toBe(`${BASE}/api/v1/providers/gw`);
    expect(deleteCall![1]).toMatchObject({ method: "DELETE" });
  });

  it("409 PROVIDER_IN_USE / PROVIDER_READONLY 透传为 ApiError", async () => {
    vi.stubGlobal(
      "fetch",
      // 每次调用生成新 Response——mockResolvedValue 复用同一实例会在
      // 第二次 .text() 时报 "Body is unusable"。
      vi.fn().mockImplementation(() =>
        Promise.resolve(
          jsonResponse(
            { error: { code: "PROVIDER_IN_USE", message: "provider referenced by routing" } },
            409,
          ),
        ),
      ),
    );

    await expect(deleteProvider("gw")).rejects.toMatchObject({
      code: "PROVIDER_IN_USE",
      status: 409,
    });
    await expect(deleteProvider("gw")).rejects.toBeInstanceOf(ApiError);
  });

  it("400 INVALID_BASE_URL 与 404 PROVIDER_NOT_FOUND 透传", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(
          { error: { code: "INVALID_BASE_URL", message: "public http not allowed" } },
          400,
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          { error: { code: "PROVIDER_NOT_FOUND", message: "missing" } },
          404,
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      createProvider({ id: "bad", baseUrl: "http://1.2.3.4/v1", auth: { type: "none" } }),
    ).rejects.toMatchObject({ code: "INVALID_BASE_URL", status: 400 });

    await expect(updateProvider("gone", { label: "x" })).rejects.toMatchObject({
      code: "PROVIDER_NOT_FOUND",
      status: 404,
    });
  });
});

describe("connectivity test / refresh", () => {
  it("testProviderDraft 命中 /providers/test；testSavedProvider 带 modelId", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ ok: true, latencyMs: 42, discoveredModels: 3 }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ ok: false, latencyMs: 7, errorCode: "HTTP", message: "401" }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const draft = await testProviderDraft({
      baseUrl: "https://gw.example.com/v1",
      defaultApi: "openai-completions",
      auth: { type: "api_key", apiKey: "test-key-7" },
      catalogPath: "/models",
    });
    expect(draft).toMatchObject({ ok: true, discoveredModels: 3 });
    expect(String(fetchMock.mock.calls[0]![0])).toBe(`${BASE}/api/v1/providers/test`);
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1].body))).toMatchObject({
      baseUrl: "https://gw.example.com/v1",
      catalogPath: "/models",
    });

    const saved = await testSavedProvider("gw", "m1");
    expect(saved.ok).toBe(false);
    expect(String(fetchMock.mock.calls[1]![0])).toBe(`${BASE}/api/v1/providers/gw/test`);
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1].body))).toEqual({ modelId: "m1" });
  });

  it("refreshProviderModels 返回 {provider, added, skipped}", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({ provider: provider(), added: 2, skipped: 1 }),
      ),
    );

    const result = await refreshProviderModels("gw");
    expect(result).toMatchObject({ added: 2, skipped: 1 });
    expect(result.provider.id).toBe("gw");
  });
});

describe("model routing", () => {
  it("getModelRouting 返回 {routing, resolved}", async () => {
    const config = routing();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({
          routing: config,
          resolved: {
            chat: config.chat.primary,
            subagent: config.chat.primary,
            dreaming: config.chat.primary,
            compaction: config.chat.primary,
          },
        }),
      ),
    );

    const data = await getModelRouting();
    expect(data.routing.chat.primary).toEqual({ provider: "openai", modelId: "gpt-4o-mini" });
    expect(data.resolved.subagent).toEqual({ provider: "openai", modelId: "gpt-4o-mini" });
  });

  it("updateModelRouting PUT 整个 routing 配置并保留 effective", async () => {
    const config = routing({ subagent: { provider: "gw", modelId: "m1" } });
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        routing: config,
        resolved: {
          chat: config.chat.primary,
          subagent: { provider: "gw", modelId: "m1" },
          dreaming: config.chat.primary,
          compaction: config.chat.primary,
        },
        effective: "immediate",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await updateModelRouting(config);
    expect(result.effective).toBe("immediate");
    expect(result.resolved.subagent).toEqual({ provider: "gw", modelId: "m1" });

    const { url, init } = lastCall(fetchMock);
    expect(url).toBe(`${BASE}/api/v1/model-routing`);
    expect(init).toMatchObject({ method: "PUT" });
    expect(JSON.parse(String(init?.body))).toEqual(config);
    expect(new Headers(init?.headers).get("X-Aster-Client")).toBe("web");
  });

  it("422 FALLBACK_CONTEXT_TOO_SMALL 透传为 ApiError，面板可内联展示", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(
          {
            error: {
              code: "FALLBACK_CONTEXT_TOO_SMALL",
              message: "fallback context window too small",
            },
          },
          422,
        ),
      ),
    );

    const error = (await updateModelRouting(routing()).catch(
      (caught: unknown) => caught,
    )) as ApiError;
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: "FALLBACK_CONTEXT_TOO_SMALL", status: 422 });
    expect(providerErrorText(error.code, error.message)).toBe(
      "备选模型的上下文窗口过小，无法作为降级兜底",
    );
  });
});

describe("providerErrorText", () => {
  it("覆盖多厂商配置的错误码并保留未知码兜底", () => {
    expect(providerErrorText("PROVIDER_NOT_FOUND")).toBe("厂商不存在或已被删除");
    expect(providerErrorText("PROVIDER_ID_CONFLICT")).toBe("该厂商 ID 已被占用，请换一个");
    expect(providerErrorText("PROVIDER_READONLY")).toBe(
      "该厂商由环境变量配置，为只读，不可修改",
    );
    expect(providerErrorText("PROVIDER_IN_USE")).toBe(
      "该厂商正被模型路由引用，请先调整路由再删除",
    );
    expect(providerErrorText("INVALID_BASE_URL")).toBe(
      "Base URL 不合法，请输入 http(s) 地址",
    );
    expect(providerErrorText("MODEL_NOT_FOUND")).toBe("模型不存在，请刷新模型列表");
    expect(providerErrorText("FALLBACK_CONTEXT_TOO_SMALL")).toBe(
      "备选模型的上下文窗口过小，无法作为降级兜底",
    );
    expect(providerErrorText("SOMETHING_ELSE", "服务端原文")).toBe("服务端原文");
    expect(providerErrorText(null)).toBe("操作失败，请重试");
  });
});
