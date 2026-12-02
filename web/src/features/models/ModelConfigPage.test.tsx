import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConfiguredModel, ProviderRecordView } from "@/api/providers";
import {
  findProviderForProtocol,
  isValidEndpointUrl,
  mergeProtocolModels,
  ModelConfigPage,
  PROTOCOL_SLOTS,
} from "./ModelConfigPage";

const hooks = vi.hoisted(() => ({
  useProviders: vi.fn(),
  useCreateProvider: vi.fn(),
  useUpdateProvider: vi.fn(),
  useDeleteProvider: vi.fn(),
  useProviderTest: vi.fn(),
  useModelRouting: vi.fn(),
  useUpdateModelRouting: vi.fn(),
}));

vi.mock("./use-providers", () => hooks);

function stubMutation() {
  return {
    mutate: vi.fn(),
    mutateAsync: vi.fn(),
    reset: vi.fn(),
    isPending: false,
    isSuccess: false,
    isError: false,
    error: null,
  };
}

const ENV_PROVIDER: ProviderRecordView = {
  id: "anthropic",
  presetId: "anthropic",
  label: "Anthropic",
  source: "env",
  enabled: true,
  baseUrl: "https://api.anthropic.com",
  defaultApi: "anthropic-messages",
  auth: { type: "api_key", mode: "env", envVar: "ANTHROPIC_API_KEY", hasCredential: true },
  models: [
    {
      id: "claude-sonnet-4-6",
      name: "Claude Sonnet 4.6",
      api: "anthropic-messages",
      contextWindow: 200_000,
      maxTokens: 64_000,
      origin: "preset",
    },
  ],
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const DYNAMIC_COMPLETIONS: ProviderRecordView = {
  id: "endpoint-completions",
  presetId: null,
  label: "Completions",
  source: "dynamic",
  enabled: true,
  baseUrl: "https://api.deepseek.com/v1",
  defaultApi: "openai-completions",
  auth: { type: "api_key", mode: "stored", hasCredential: true, hint: "sk-···9a2f" },
  models: [
    {
      id: "deepseek-chat",
      name: "DeepSeek V3",
      api: "openai-completions",
      contextWindow: 128_000,
      maxTokens: 8_192,
      origin: "catalog",
    },
  ],
  updatedAt: "2026-01-01T00:00:00.000Z",
};

beforeEach(() => {
  vi.clearAllMocks();
  hooks.useCreateProvider.mockReturnValue(stubMutation());
  hooks.useUpdateProvider.mockReturnValue(stubMutation());
  hooks.useDeleteProvider.mockReturnValue(stubMutation());
  hooks.useProviderTest.mockReturnValue(stubMutation());
  hooks.useUpdateModelRouting.mockReturnValue(stubMutation());
  hooks.useProviders.mockReturnValue({
    data: { items: [ENV_PROVIDER, DYNAMIC_COMPLETIONS] },
    isPending: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  });
  hooks.useModelRouting.mockReturnValue({
    data: {
      routing: {
        chat: { primary: { provider: "endpoint-completions", modelId: "deepseek-chat" }, fallbacks: [] },
        subagent: null,
        dreaming: null,
        compaction: null,
      },
      resolved: {
        chat: { provider: "endpoint-completions", modelId: "deepseek-chat" },
        subagent: { provider: "endpoint-completions", modelId: "deepseek-chat" },
        dreaming: { provider: "endpoint-completions", modelId: "deepseek-chat" },
        compaction: { provider: "endpoint-completions", modelId: "deepseek-chat" },
      },
    },
    isPending: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  });
});

describe("ModelConfigPage 协议优先极简工作台", () => {
  it("渲染四种简洁协议标签（无 OpenAI 前缀）与核心输入控件", () => {
    const html = renderToStaticMarkup(<ModelConfigPage />);
    expect(html).toContain("接口连接配置");
    expect(html).toContain("Completions");
    expect(html).toContain("Responses API");
    expect(html).toContain("Anthropic");
    expect(html).toContain("Gemini");
    expect(html).not.toContain("OpenAI (Completions)");
    expect(html).not.toContain("OpenAI (Responses");
    expect(html).not.toContain("添加厂商");
    expect(html).toContain("Base URL");
    expect(html).toContain("API Key");
    expect(html).toContain("重新识别");
    expect(html).toContain("角色模型动态分配");
    expect(html).toContain("保存后无重启立即热生效");
    expect(html).toContain("保存并生效");
  });

  it("环境变量只读来源默认以紧凑折叠条收敛在底部", () => {
    const html = renderToStaticMarkup(<ModelConfigPage />);
    expect(html).toContain("环境变量内置来源（1 个 · 只读）");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("$ANTHROPIC_API_KEY");
  });

  it("纯工具函数：协议槽位匹配、URL 校验与模型列表去重合并", () => {
    expect(PROTOCOL_SLOTS.map((slot) => slot.slotId)).toEqual([
      "endpoint-completions",
      "endpoint-responses",
      "endpoint-anthropic",
      "endpoint-gemini",
    ]);

    expect(findProviderForProtocol([ENV_PROVIDER, DYNAMIC_COMPLETIONS], "openai-completions")?.id).toBe(
      "endpoint-completions",
    );
    // env 来源不应占掉动态协议槽位。
    expect(findProviderForProtocol([ENV_PROVIDER], "anthropic-messages")).toBeUndefined();

    expect(isValidEndpointUrl("https://api.openai.com/v1")).toBe(true);
    expect(isValidEndpointUrl("http://127.0.0.1:11434/v1")).toBe(true);
    expect(isValidEndpointUrl("ftp://example.com")).toBe(false);
    expect(isValidEndpointUrl("not a url")).toBe(false);

    const discovered: ConfiguredModel[] = [
      { id: "m1", api: "openai-completions", contextWindow: 128_000, maxTokens: 8_192, origin: "catalog" },
    ];
    const manual: ConfiguredModel[] = [
      { id: "m1", api: "openai-completions", contextWindow: 128_000, maxTokens: 8_192, origin: "manual" },
      { id: "custom-m2", api: "openai-completions", contextWindow: 128_000, maxTokens: 8_192, origin: "manual" },
    ];
    expect(mergeProtocolModels(discovered, manual).map((m) => [m.id, m.origin])).toEqual([
      ["m1", "catalog"],
      ["custom-m2", "manual"],
    ]);
  });
});
