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
import { RoleRoutingPanel } from "./RoleRoutingPanel";

/**
 * WS-4 contract test for WS-3's RoleRoutingPanel.
 *
 * WS-3 落地的是 hooks 容器（useModelRouting/useProviders/useUpdateModelRouting，
 * 与 ModelPicker 同构），无受控 props；因此这里 mock ./use-providers 直接注入
 * 查询/突变状态，用 renderToStaticMarkup 做静态断言（本仓库 vitest 跑在 node
 * 环境，无 DOM、无 testing-library）。
 *
 * 交互契约（编辑 → PUT body）由 api/providers.test.ts 的 updateModelRouting
 * 测试兜底：PUT /api/v1/model-routing 的 body 是裸 ModelRoutingConfig。
 */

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
    label: "网关 Alpha",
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
  return { html: renderToStaticMarkup(<RoleRoutingPanel />), mutation: mut };
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("RoleRoutingPanel 渲染契约", () => {
  it("渲染四个角色：chat 主模型 + subagent/dreaming/compaction", () => {
    const { html } = renderPanel();
    // 主对话模型的可选值里应包含 provider::modelId 编码。
    expect(html).toContain("gpt-4o-mini");
    expect(html).toMatch(/主对话|主模型/i);
    expect(html).toMatch(/子代理|subagent/i);
    expect(html).toMatch(/上下文压缩|compaction/i);
  });

  it("subagent 为 null 时显示「继承主对话」；设置后渲染独立 select", () => {
    const { html: inherited } = renderPanel({ routing: routing({ subagent: null }) });
    expect(inherited).toContain("继承主对话");
    // 全部继承：只有主对话一个 select；chat「生效」+ 3 处角色 resolved 文案。
    expect(countOccurrences(inherited, "<select")).toBe(1);
    expect(countOccurrences(inherited, "openai / gpt-4o-mini")).toBe(4);

    const { html: own } = renderPanel({ routing: routing({ subagent: GW_MODEL }) });
    expect(own).toContain("m1");
    expect(own).toContain("网关 Alpha");
    // subagent 独立指定后多出一个 select，resolved 文案少一处。
    expect(countOccurrences(own, "<select")).toBe(2);
    expect(countOccurrences(own, "openai / gpt-4o-mini")).toBe(3);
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
    // enabled:false 的厂商不能被路由引用，整组 optgroup 不应出现。
    expect(html).not.toContain("停用网关");
  });

  it("加载中渲染骨架而非空表单；路由查询失败时展示重试", () => {
    const { html: pendingHtml } = renderPanel({ routingPending: true });
    expect(pendingHtml).toContain("角色路由");
    expect(pendingHtml).not.toContain("保存路由");

    const { html: errorHtml } = renderPanel({ routingError: new ApiError("NETWORK_ERROR", "x", 0) });
    expect(errorHtml).toContain("角色路由");
    expect(errorHtml).toContain("重试");
  });
});

describe("RoleRoutingPanel 保存契约", () => {
  it("保存按钮存在且未编辑时禁用（脏检查保护 PUT）", () => {
    const { html } = renderPanel();
    expect(html).toContain("保存路由");
    // dirty=false 时按钮 disabled，避免无意义 PUT。
    const saveButton = html.match(/<button[^>]*>[^]*?保存路由[^]*?<\/button>/)?.[0] ?? "";
    expect(saveButton).toContain("disabled");
  });
});
