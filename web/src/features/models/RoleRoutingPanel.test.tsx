import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/errors";
import {
  providerErrorText,
  type ModelRole,
  type ModelRoutingConfig,
  type ProviderModelRef,
  type ProviderRecordView,
} from "@/api/providers";
import { RoleRoutingPanel, type DraftEndpointPool } from "./RoleRoutingPanel";

const hooks = vi.hoisted(() => ({
  useModelRouting: vi.fn(),
  useProviders: vi.fn(),
  useUpdateModelRouting: vi.fn(),
}));

vi.mock("./use-providers", () => hooks);

const OPENAI: ProviderModelRef = { provider: "openai", modelId: "gpt-4o-mini" };
const GW_MODEL: ProviderModelRef = { provider: "gw", modelId: "m1" };

function provider(overrides: Partial<ProviderRecordView> = {}): ProviderRecordView {
  return {
    id: "gw",
    presetId: "custom-openai",
    label: "Completions",
    source: "dynamic",
    enabled: true,
    baseUrl: "http://127.0.0.1:9100/v1",
    defaultApi: "openai-completions",
    auth: { type: "none", hasCredential: true },
    models: [{ id: "m1", api: "openai-completions", contextWindow: 200_000, maxTokens: 8_192 }],
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const PROVIDERS: ProviderRecordView[] = [
  provider({
    id: "openai",
    presetId: "openai",
    label: "OpenAI",
    source: "env",
    auth: { type: "api_key", mode: "env", envVar: "OPENAI_API_KEY", hasCredential: true },
    models: [{ id: "gpt-4o-mini", api: "openai-responses", contextWindow: 128_000, maxTokens: 16_384 }],
  }),
  provider(),
];

function routing(overrides: Partial<ModelRoutingConfig> = {}): ModelRoutingConfig {
  return {
    chat: { primary: OPENAI, fallbacks: [] },
    subagent: null,
    dreaming: null,
    compaction: null,
    ...overrides,
  };
}

function resolvedFor(config: ModelRoutingConfig): Record<ModelRole, ProviderModelRef> {
  return {
    chat: config.chat.primary,
    subagent: config.subagent ?? config.chat.primary,
    dreaming: config.dreaming ?? config.chat.primary,
    compaction: config.compaction ?? config.chat.primary,
  };
}

type MutationStub = {
  mutate: ReturnType<typeof vi.fn>;
  reset: ReturnType<typeof vi.fn>;
  isPending: boolean;
  isSuccess: boolean;
  isError: boolean;
  error: unknown;
};

function mutation(overrides: Partial<MutationStub> = {}): MutationStub {
  return {
    mutate: vi.fn(),
    reset: vi.fn(),
    isPending: false,
    isSuccess: false,
    isError: false,
    error: null,
    ...overrides,
  };
}

type SetupOptions = {
  routing?: ModelRoutingConfig;
  resolved?: Record<ModelRole, ProviderModelRef>;
  providers?: ProviderRecordView[];
  mutation?: Partial<MutationStub>;
  routingPending?: boolean;
  routingError?: Error;
  providersPending?: boolean;
  draftEndpoint?: DraftEndpointPool | null;
};

function renderPanel(opts: SetupOptions = {}): { html: string; mutation: MutationStub } {
  const config = opts.routing ?? routing();
  const mut = mutation(opts.mutation);
  hooks.useModelRouting.mockReturnValue({
    data:
      opts.routingPending || opts.routingError
        ? undefined
        : { routing: config, resolved: opts.resolved ?? resolvedFor(config) },
    isPending: opts.routingPending ?? false,
    isError: opts.routingError !== undefined,
    error: opts.routingError ?? null,
    refetch: vi.fn(),
  });
  hooks.useProviders.mockReturnValue({
    data: opts.providersPending ? undefined : { items: opts.providers ?? PROVIDERS },
    isPending: opts.providersPending ?? false,
    isError: false,
    error: null,
  });
  hooks.useUpdateModelRouting.mockReturnValue(mut);
  return {
    html: renderToStaticMarkup(<RoleRoutingPanel draftEndpoint={opts.draftEndpoint} />),
    mutation: mut,
  };
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("RoleRoutingPanel 渲染契约", () => {
  it("渲染四个角色行（主对话 / 子代理 / 记忆整合 / 上下文压缩）与底部热生效提示", () => {
    const { html } = renderPanel();
    expect(html).toContain("角色模型动态分配");
    expect(html).toContain("主对话");
    expect(html).toContain("子代理");
    expect(html).toContain("记忆整合");
    expect(html).toContain("上下文压缩");
    expect(html).toContain("保存后无重启立即热生效");
    expect(html).toContain("保存并生效");
    expect(html).toContain("gpt-4o-mini");
    expect(countOccurrences(html, "<select")).toBe(4);
  });

  it("subagent 为 null 时默认继承主对话；指定后选中目标模型", () => {
    const { html: inherited } = renderPanel({ routing: routing({ subagent: null }) });
    expect(inherited).toContain("继承主对话");
    expect(countOccurrences(inherited, "openai / gpt-4o-mini")).toBe(4);

    const { html: own } = renderPanel({ routing: routing({ subagent: GW_MODEL }) });
    expect(own).toContain("gw::m1");
    expect(countOccurrences(own, "openai / gpt-4o-mini")).toBe(3);
  });

  it("上方草稿自动识别出的模型实时合入四个角色下拉池", () => {
    const { html } = renderPanel({
      draftEndpoint: {
        providerId: "endpoint-gemini",
        label: "Gemini",
        models: [
          {
            id: "gemini-2.5-pro",
            name: "Gemini 2.5 Pro",
            api: "google-generative-ai",
            contextWindow: 1_048_576,
            maxTokens: 65_536,
            origin: "catalog",
          },
        ],
        hasUnsavedChanges: true,
        canSave: true,
        ensureSaved: vi.fn().mockResolvedValue(null),
      },
    });
    expect(html).toContain("Gemini（刚识别）");
    expect(html).toContain("endpoint-gemini::gemini-2.5-pro");
    expect(html).toContain("Gemini 2.5 Pro");
  });

  it("保存失败内联展示：FALLBACK_CONTEXT_TOO_SMALL 文案可读", () => {
    const text = providerErrorText("FALLBACK_CONTEXT_TOO_SMALL");
    const { html } = renderPanel({
      mutation: {
        isError: true,
        error: new ApiError("FALLBACK_CONTEXT_TOO_SMALL", "fallback too small", 422),
      },
    });
    expect(html).toContain(text);
  });

  it("禁用的厂商不被当作可选路由目标展示", () => {
    const { html } = renderPanel({
      providers: [...PROVIDERS, provider({ id: "off", label: "停用网关", enabled: false })],
    });
    expect(html).not.toContain("停用网关");
  });

  it("加载中渲染骨架而非空表单；路由查询失败时展示重试", () => {
    const { html: pendingHtml } = renderPanel({ routingPending: true });
    expect(pendingHtml).toContain("角色模型动态分配");
    expect(pendingHtml).not.toContain("保存并生效");

    const { html: errorHtml } = renderPanel({ routingError: new ApiError("NETWORK_ERROR", "x", 0) });
    expect(errorHtml).toContain("角色模型动态分配");
    expect(errorHtml).toContain("重试");
  });
});

describe("RoleRoutingPanel 保存契约", () => {
  it("无未保存改动时「保存并生效」禁用；有草稿可保存时启用", () => {
    const { html } = renderPanel();
    const saveButton = html.match(/<button[^>]*>保存并生效<\/button>/)?.[0] ?? "";
    expect(saveButton).toContain('disabled=""');

    const { html: withDraft } = renderPanel({
      draftEndpoint: {
        providerId: "endpoint-responses",
        label: "Responses API",
        models: [
          {
            id: "gpt-5.4",
            api: "openai-responses",
            contextWindow: 400_000,
            maxTokens: 128_000,
            origin: "catalog",
          },
        ],
        hasUnsavedChanges: true,
        canSave: true,
        ensureSaved: vi.fn().mockResolvedValue(null),
      },
    });
    const activeButton = withDraft.match(/<button[^>]*>保存并生效<\/button>/)?.[0] ?? "";
    expect(activeButton).not.toContain('disabled=""');
  });
});
