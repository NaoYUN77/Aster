import type { ModelRef, ModelUsage, ModelsResponse, SelectableModel, UiMessage } from "../types";
import type { LiveStreamSnapshot } from "../events";
import type {
  BrowserHandoffResolveInput,
  BrowserHandoffView,
  BrowserStatusSnapshot,
  BrowserStepItem,
} from "../browser";
import type {
  SavedSecretMetadata,
  SecretInjectionRequestView,
  SecretInjectionCancelReason,
} from "../secrets";
import type {
  ConfiguredModel,
  DynamicModelEntry,
  ModelRole,
  ModelRoutingConfig,
  ModelRoutingUpdate,
  ProviderAuthInput,
  ProviderAuthView,
  ProviderAwareSelectable,
  ProviderCreateInput,
  ProviderModelRef,
  ProviderPreset,
  ProviderRecordView,
  ProviderTestInput,
  ProviderTestResult,
  ProviderUpdateInput,
  ProvidersChangedAction,
  SupportedApi,
} from "../providers";
import type {
  McpServerSummary,
  McpSignInCompleteResult,
  McpSignInStartResult,
} from "../mcp";
import type {
  AutomationsResponse,
  ReminderItem,
  RoutineItem,
  RoutineRunItem,
  WatchDigestItem,
  WatcherItem,
} from "../automations";
import type {
  UsageBudgetState,
  UsageCallItem,
  UsageRange,
  UsageSource,
  UsageSummaryResponse,
} from "../usage";
import type {
  EvalCaptureInput,
  EvalCaptureRecord,
  EvalFeedbackTag,
  EvalVerdict,
} from "../evals";
import type {
  ReplyStylePreset,
  ReplyStylePresetInfo,
  ReplyStyleResponse,
} from "../style";
import {
  MOCK_FALLBACK,
  MOCK_OWNER_ID,
  MOCK_PASSWORD,
  MOCK_PRIMARY,
  MOCK_SELECTABLE,
  MOCK_UNSTABLE_MODEL_ID,
  buildModelsResponse,
  seedMessages,
} from "./fixtures";

const STORAGE_KEY = "aster.mock.state.v1";
const SESSION_TTL = 30 * 86_400_000;

export type MockRequestStatus = "queued" | "running" | "done" | "failed" | "aborted";

export type MockRequest = {
  requestId: string;
  clientMessageId: string;
  text: string;
  status: MockRequestStatus;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  errorCode?: string;
};

/** 选中的模型按 (provider, id) 精确定位：跨厂商可能出现同名 modelId。 */
type Selection = { id: string; provider: string; kind: "manual" | "auto" } | null;

export type MockConnectorStatus = "pending" | "connected" | "error" | "revoked";

/** 与后端 `ConnectorConnection` 同形；mock 也只暴露这些安全字段。 */
export type MockConnectorConnection = {
  id: string;
  provider:
    | "github"
    | "gmail"
    | "outlook"
    | "linear"
    | "notion"
    | "google_calendar"
    | "google_drive";
  slug: string;
  status: MockConnectorStatus;
  accountLabel: string | null;
  scopes: string[];
  createdAt: string;
  updatedAt: string;
  lastErrorCode: string | null;
};

type MockState = {
  messages: UiMessage[];
  sessions: Record<string, number>;
  selection: Selection;
  requests: MockRequest[];
  modelVersion: number;
  seededAt: number;
  /** 按 slug 保存；没有记录 = 尚未创建连接。 */
  connectors: Record<string, MockConnectorConnection>;
  /** 多厂商模型配置：env（只读）+ dynamic（可增删改）。 */
  providers: ProviderRecordView[];
  routing: ModelRoutingConfig;
  /** 一键 Bad Case / Golden 捕获；与服务端 eval-captures JSON 文件同形。 */
  evalCaptures: EvalCaptureRecord[];
  /** 回复风格设置；与服务端 reply-style.json 同形。 */
  replyStyle: { preset: ReplyStylePreset; customInstructions: string; updatedAt: string | null };
};

const CONNECTOR_DEFS = [
  {
    provider: "github",
    displayName: "GitHub",
    transport: "oauth",
    defaultScopes: ["repo", "read:user"],
    tools: ["github.search_repositories", "github.create_issue_comment"],
    description: "可读取仓库、Issue 与 Pull Request，也可创建 Issue 与评论。",
    accountLabel: "aster-dev",
  },
  {
    provider: "gmail",
    displayName: "Gmail",
    transport: "oauth",
    defaultScopes: ["https://www.googleapis.com/auth/gmail.modify", "https://www.googleapis.com/auth/gmail.send"],
    tools: ["gmail.search", "gmail.read"],
    description: "支持邮件检索与发送，不会删除邮件。",
    accountLabel: "aster.demo@gmail.com",
  },
  {
    provider: "outlook",
    displayName: "Outlook",
    transport: "oauth",
    defaultScopes: ["offline_access", "User.Read", "Mail.ReadWrite", "Mail.Send"],
    tools: [
      "connector_outlook_list_messages",
      "connector_outlook_search_messages",
      "connector_outlook_get_message",
    ],
    description: "支持邮件检索、发送与回复，不会删除邮件。",
    accountLabel: "aster.demo@outlook.com",
  },
  {
    provider: "linear",
    displayName: "Linear",
    transport: "oauth",
    defaultScopes: ["read", "write"],
    tools: [
      "connector_linear_list_issues",
      "connector_linear_search_issues",
      "connector_linear_get_issue",
    ],
    description: "支持 Issue 读取、创建与更新，不会删除 Issue。",
    accountLabel: "aster.demo@linear.app",
  },
  {
    provider: "notion",
    displayName: "Notion",
    transport: "oauth",
    defaultScopes: [],
    tools: ["connector_notion_search", "connector_notion_get_page"],
    description: "支持页面与数据库的读取与写入，不会删除内容。",
    accountLabel: "Aster Workspace",
  },
  {
    provider: "google_calendar",
    displayName: "Google Calendar",
    transport: "oauth",
    defaultScopes: [
      "openid",
      "email",
      "https://www.googleapis.com/auth/calendar",
    ],
    tools: [
      "connector_google_calendar_list_events",
      "connector_google_calendar_get_event",
    ],
    description: "支持日程读取与创建，不会删除日程。",
    accountLabel: "aster.demo@gmail.com",
  },
  {
    provider: "google_drive",
    displayName: "Google Drive",
    transport: "oauth",
    defaultScopes: [
      "openid",
      "email",
      "https://www.googleapis.com/auth/drive.file",
    ],
    tools: [
      "connector_google_drive_search_files",
      "connector_google_drive_get_file",
    ],
    description: "支持文件检索与读写（仅限 Aster 创建或打开的文件），不会删除文件。",
    accountLabel: "aster.demo@gmail.com",
  },
] as const;

function connectorDef(provider: string) {
  return CONNECTOR_DEFS.find((item) => item.provider === provider) ?? null;
}

function freshConnectors(): Record<string, MockConnectorConnection> {
  return {};
}

/* ------------------------------------------------------------------ */
/* 多厂商模型配置（mock 种子数据）                                        */
/* ------------------------------------------------------------------ */

const MOCK_PROVIDER_PRESETS: ProviderPreset[] = [
  {
    presetId: "openai",
    label: "OpenAI",
    category: "official",
    defaultApi: "openai-responses",
    supportedApis: ["openai-responses", "openai-completions"],
    defaultBaseUrl: "https://api.openai.com",
    defaultAuthType: "api_key",
    supportsCatalogFetch: true,
    defaultCatalogPath: "/v1/models",
    defaultModels: [
      {
        id: "gpt-5.4-mini",
        name: "GPT-5.4 mini",
        api: "openai-responses",
        contextWindow: 400_000,
        maxTokens: 128_000,
        origin: "preset",
      },
    ],
  },
  {
    presetId: "anthropic",
    label: "Anthropic",
    category: "official",
    defaultApi: "anthropic-messages",
    supportedApis: ["anthropic-messages"],
    defaultBaseUrl: "https://api.anthropic.com",
    defaultAuthType: "api_key",
    supportsCatalogFetch: true,
    defaultCatalogPath: "/v1/models",
    defaultModels: [
      {
        id: "claude-sonnet-4-6",
        name: "Claude Sonnet 4.6",
        api: "anthropic-messages",
        contextWindow: 200_000,
        maxTokens: 64_000,
        origin: "preset",
      },
      {
        id: "claude-haiku-4-5",
        name: "Claude Haiku 4.5",
        api: "anthropic-messages",
        contextWindow: 200_000,
        maxTokens: 16_000,
        origin: "preset",
      },
    ],
  },
  {
    presetId: "deepseek",
    label: "DeepSeek",
    category: "official",
    defaultApi: "openai-completions",
    supportedApis: ["openai-completions"],
    defaultBaseUrl: "https://api.deepseek.com",
    defaultAuthType: "api_key",
    supportsCatalogFetch: true,
    defaultCatalogPath: "/models",
    defaultModels: [
      {
        id: "deepseek-chat",
        name: "DeepSeek V3",
        api: "openai-completions",
        contextWindow: 128_000,
        maxTokens: 8_192,
        origin: "preset",
      },
      {
        id: "deepseek-reasoner",
        name: "DeepSeek R1",
        api: "openai-completions",
        contextWindow: 128_000,
        maxTokens: 8_192,
        reasoning: true,
        origin: "preset",
      },
    ],
  },
  {
    presetId: "openrouter",
    label: "OpenRouter",
    category: "gateway",
    defaultApi: "openai-completions",
    supportedApis: ["openai-completions"],
    defaultBaseUrl: "https://openrouter.ai/api",
    defaultAuthType: "api_key",
    supportsCatalogFetch: true,
    defaultCatalogPath: "/v1/models",
    defaultModels: [],
  },
  {
    presetId: "ollama",
    label: "Ollama（本地）",
    category: "local",
    defaultApi: "openai-completions",
    supportedApis: ["openai-completions"],
    defaultBaseUrl: "http://127.0.0.1:11434",
    defaultAuthType: "none",
    supportsCatalogFetch: true,
    defaultCatalogPath: "/v1/models",
    defaultModels: [],
  },
  {
    presetId: "custom-openai",
    label: "自定义 OpenAI 兼容",
    category: "gateway",
    defaultApi: "openai-completions",
    supportedApis: ["openai-completions", "openai-responses"],
    defaultBaseUrl: "",
    defaultAuthType: "api_key",
    supportsCatalogFetch: true,
    defaultCatalogPath: "/v1/models",
    defaultModels: [],
  },
];

function freshProviders(): ProviderRecordView[] {
  const now = new Date().toISOString();
  return [
    {
      id: "anthropic",
      presetId: "anthropic",
      label: "Anthropic",
      source: "env",
      enabled: true,
      baseUrl: "https://api.anthropic.com",
      defaultApi: "anthropic-messages",
      auth: {
        type: "api_key",
        mode: "env",
        envVar: "ANTHROPIC_API_KEY",
        hasCredential: true,
      },
      models: [
        {
          id: "claude-sonnet-4-6",
          name: "Claude Sonnet 4.6",
          api: "anthropic-messages",
          contextWindow: 200_000,
          maxTokens: 64_000,
          origin: "preset",
        },
        {
          id: "claude-haiku-4-5",
          name: "Claude Haiku 4.5",
          api: "anthropic-messages",
          contextWindow: 200_000,
          maxTokens: 16_000,
          origin: "preset",
        },
      ],
      updatedAt: now,
    },
    {
      id: "ollama",
      presetId: "ollama",
      label: "Ollama 本地",
      source: "dynamic",
      enabled: true,
      baseUrl: "http://127.0.0.1:11434",
      defaultApi: "openai-completions",
      auth: { type: "none", hasCredential: true },
      catalog: { path: "/v1/models" },
      models: [
        {
          id: "qwen3-8b",
          name: "Qwen3 8B",
          api: "openai-completions",
          contextWindow: 32_768,
          maxTokens: 8_192,
          origin: "catalog",
        },
        {
          id: "llama3.1-8b",
          name: "Llama 3.1 8B",
          api: "openai-completions",
          contextWindow: 131_072,
          maxTokens: 8_192,
          origin: "catalog",
        },
      ],
      updatedAt: now,
    },
  ];
}

function freshRouting(): ModelRoutingConfig {
  return {
    chat: {
      primary: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
      // 后端要求 fallback.contextWindow >= primary.contextWindow（422
      // FALLBACK_CONTEXT_TOO_SMALL）；qwen3-8b 只有 32k，种子改用同厂商 200k 模型。
      fallbacks: [{ provider: "anthropic", modelId: "claude-haiku-4-5" }],
    },
    subagent: null,
    dreaming: null,
    compaction: null,
  };
}

function sanitizeProviders(value: unknown): ProviderRecordView[] | null {
  if (!Array.isArray(value)) return null;
  const items = value.filter(
    (item): item is ProviderRecordView =>
      typeof item === "object" &&
      item !== null &&
      typeof (item as ProviderRecordView).id === "string" &&
      Array.isArray((item as ProviderRecordView).models),
  );
  return items;
}

function sanitizeRouting(value: unknown): ModelRoutingConfig | null {
  if (typeof value !== "object" || value === null) return null;
  const routing = value as Partial<ModelRoutingConfig>;
  const primary = routing.chat?.primary;
  if (
    !primary ||
    typeof primary.provider !== "string" ||
    typeof primary.modelId !== "string" ||
    !Array.isArray(routing.chat?.fallbacks)
  ) {
    return null;
  }
  return value as ModelRoutingConfig;
}

type MockEvent = { event: string; data: unknown };
type Listener = (event: MockEvent) => void;

const listeners = new Set<Listener>();
const timers = new Map<string, number[]>();

function freshState(): MockState {
  const now = Date.now();
  return {
    messages: seedMessages(now),
    sessions: {},
    selection: null,
    requests: [],
    modelVersion: 1,
    seededAt: now,
    connectors: freshConnectors(),
    providers: freshProviders(),
    routing: freshRouting(),
    evalCaptures: [],
    replyStyle: { preset: "crisp", customInstructions: "", updatedAt: null },
  };
}

function load(): MockState {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return freshState();
    const parsed = JSON.parse(raw) as Partial<MockState>;
    if (!Array.isArray(parsed.messages) || parsed.messages.length === 0) return freshState();
    const state: MockState = {
      ...freshState(),
      ...parsed,
      messages: parsed.messages,
      sessions: parsed.sessions ?? {},
      requests: parsed.requests ?? [],
      selection: parsed.selection ?? null,
      modelVersion: parsed.modelVersion ?? 1,
      connectors: Object.fromEntries(
        Object.entries(parsed.connectors ?? {}).filter(([slug, value]) => {
          const item = value as Partial<MockConnectorConnection> | null;
          return (
            item !== null &&
            typeof item === "object" &&
            item.slug === slug &&
            (item.provider === "github" ||
              item.provider === "gmail" ||
              item.provider === "outlook" ||
              item.provider === "linear" ||
              item.provider === "notion" ||
              item.provider === "google_calendar" ||
              item.provider === "google_drive") &&
            typeof item.status === "string"
          );
        }),
      ) as Record<string, MockConnectorConnection>,
      providers: sanitizeProviders(parsed.providers) ?? freshProviders(),
      routing: sanitizeRouting(parsed.routing) ?? freshRouting(),
      evalCaptures: Array.isArray(parsed.evalCaptures) ? parsed.evalCaptures : [],
      replyStyle: sanitizeReplyStyle(parsed.replyStyle) ?? {
        preset: "crisp",
        customInstructions: "",
        updatedAt: null,
      },
    };
    // 模拟后端重启恢复：未完成的请求置为失败，不自动重放。
    for (const request of state.requests) {
      if (request.status === "queued" || request.status === "running") {
        request.status = "failed";
        request.errorCode = "PROCESS_INTERRUPTED";
        request.finishedAt = Date.now();
      }
    }
    return state;
  } catch {
    return freshState();
  }
}

let state: MockState = load();

function persist(): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    /* mock 持久化失败不影响主流程 */
  }
}

export function mockReset(): void {
  for (const list of timers.values()) list.forEach((timer) => window.clearTimeout(timer));
  timers.clear();
  state = freshState();
  resetMockBrowser();
  persist();
}

export function subscribeMockEvents(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit(event: string, data: unknown): void {
  for (const listener of listeners) {
    try {
      listener({ event, data });
    } catch {
      /* ignore listener failure */
    }
  }
}

/* ------------------------------------------------------------------ */
/* 认证                                                                */
/* ------------------------------------------------------------------ */

export function mockLogin(password: string): { token: string; expiresAt: number } | null {
  if (password !== MOCK_PASSWORD) return null;
  const token = `mock_token_${crypto.randomUUID()}`;
  const expiresAt = Date.now() + SESSION_TTL;
  state.sessions[token] = expiresAt;
  persist();
  return { token, expiresAt };
}

export function mockLogout(token: string): void {
  delete state.sessions[token];
  persist();
}

export function mockAuthorized(authorization: string | null): { token: string; ownerId: string; expiresAt: number } | null {
  if (!authorization?.startsWith("Bearer ")) return null;
  const token = authorization.slice("Bearer ".length);
  const expiresAt = state.sessions[token];
  if (!expiresAt || expiresAt < Date.now()) return null;
  return { token, ownerId: MOCK_OWNER_ID, expiresAt };
}

/* ------------------------------------------------------------------ */
/* 模型                                                                */
/* ------------------------------------------------------------------ */

/** 厂商池（env + dynamic）里的模型 → catalog selectable 条目，供 ModelPicker 按厂商分组。 */
function providerSelectable(): ProviderAwareSelectable[] {
  return state.providers
    .filter((provider) => provider.enabled)
    .flatMap((provider) =>
      provider.models.map((model) => ({
        provider: provider.id,
        id: model.id,
        name: model.name ?? model.id,
        label: model.name ?? model.id,
        supplier: "other",
        family: "other",
        ...(model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {}),
        providerLabel: provider.label,
        origin: provider.source,
      })),
    );
}

function allSelectable(): ProviderAwareSelectable[] {
  return [...MOCK_SELECTABLE, ...providerSelectable()];
}

function selectableById(modelId: string): ProviderAwareSelectable | undefined {
  return allSelectable().find((model) => model.id === modelId);
}

function selectableByRef(
  provider: string,
  modelId: string,
): ProviderAwareSelectable | undefined {
  return allSelectable().find(
    (model) => model.provider === provider && model.id === modelId,
  );
}

function activeModelRef(): ModelRef {
  if (!state.selection) return MOCK_PRIMARY;
  const model = selectableByRef(state.selection.provider, state.selection.id);
  if (!model) return MOCK_PRIMARY;
  return { provider: model.provider, id: model.id, label: model.label, name: model.name };
}

export function mockModels(): ModelsResponse {
  const base = buildModelsResponse(state.selection);
  // fixtures.buildModelsResponse 只认识 MOCK_SELECTABLE；选中厂商池模型时补齐 current。
  const selected = state.selection
    ? selectableByRef(state.selection.provider, state.selection.id)
    : undefined;
  const current =
    state.selection && selected
      ? {
          provider: selected.provider,
          id: selected.id,
          name: selected.name,
          label: selected.label,
          kind: state.selection.kind,
        }
      : base.current;
  return {
    ...base,
    current,
    selectable: [
      ...base.selectable,
      ...(providerSelectable() as SelectableModel[]),
    ],
  };
}

export function mockSelectModel(
  input:
    | { action: "select"; modelId: string; provider?: string }
    | { action: "primary" },
):
  | { ok: true; models: ModelsResponse; effective: "immediate" | "next_request" }
  | { ok: false; status: number; code: string; message: string } {
  if (input.action === "select") {
    // 与后端 select(modelId, provider ?? primaryProvider) 对齐：
    // 带 provider → 全目录 (provider, id) 精确匹配；不带 → 只在旧目录按 id 查找，
    // 动态厂商模型必须显式带 provider，否则 404。
    const model =
      input.provider !== undefined
        ? selectableByRef(input.provider, input.modelId)
        : MOCK_SELECTABLE.find((item) => item.id === input.modelId);
    if (!model) {
      return { ok: false, status: 404, code: "MODEL_NOT_FOUND", message: "模型不存在" };
    }
    state.selection = { id: model.id, provider: model.provider, kind: "manual" };
  } else {
    state.selection = null;
  }

  const active = hasActiveRequest();
  state.modelVersion += 1;
  persist();

  const models = mockModels();
  emit("model.changed", { current: models.current, version: state.modelVersion });
  return { ok: true, models, effective: active ? "next_request" : "immediate" };
}

function hasActiveRequest(): boolean {
  return state.requests.some(
    (request) => request.status === "queued" || request.status === "running",
  );
}

/* ------------------------------------------------------------------ */
/* 历史                                                                */
/* ------------------------------------------------------------------ */

export function mockMessages(
  before: string | null,
  limit: number,
): { messages: UiMessage[]; nextCursor: string | null; hasMore: boolean } {
  const sorted = [...state.messages].sort(
    (left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id),
  );
  let end = sorted.length;
  if (before) {
    const index = sorted.findIndex((message) => message.id === before);
    end = index === -1 ? sorted.length : index;
  }
  const start = Math.max(0, end - limit);
  const page = sorted.slice(start, end);
  const hasMore = start > 0;
  return {
    messages: page,
    nextCursor: hasMore ? page[0]?.id ?? null : null,
    hasMore,
  };
}

/* ------------------------------------------------------------------ */
/* 请求                                                                */
/* ------------------------------------------------------------------ */

const REPLY_POOL = [
  "收到。这是 **MSW mock** 的回复，用于在真实后端就绪前验证 UI。\n\n- 消息列表与状态更新正常\n- 停止按钮可用\n- 历史分页按 entry cursor 工作",
  "已处理完成。\n\n```ts\n// 选择模型不产生聊天消息，也不调用模型\nexport async function selectModel(modelId: string, provider?: string) {\n  return api.POST(\"/models/select\", {\n    body: { action: \"select\", modelId, provider },\n  });\n}\n```",
  "明白。补充两点：\n\n1. 三端共用同一份 `web/dist`\n2. 模型列表只信 `/api/v1/models`，不硬编码 id\n\n> 当前回复来自 mock，未调用真实模型。",
  "这是一个 mock 回复。你可以试试右上角的 **模型** 按钮，切换到「GLM Mock」再发一条消息，会看到一次手动模型降级的提示。",
];

let replyIndex = 0;

function nextReply(text: string): { text: string; tool?: { name: string; status: "done" | "failed" } } {
  const command = text.trim();
  if (command.startsWith("$model")) {
    if (command === "$model list") {
      const catalog = allSelectable();
      return {
        text: `可切模型（实时目录，共 ${catalog.length} 个）：\n\n${catalog.map(
          (model) =>
            `- \`[${model.providerLabel ?? model.supplier}]\` ${model.id}（${model.name}）`,
        ).join("\n")}`,
      };
    }
    if (command === "$model primary") {
      state.selection = null;
      state.modelVersion += 1;
      const models = mockModels();
      emit("model.changed", { current: models.current, version: state.modelVersion });
      return { text: "已切回主模型。下一次回复生效。" };
    }
    if (command === "$model") {
      const models = mockModels();
      return {
        text: `当前模型：${models.current.label}（${models.current.kind === "primary" ? "主模型" : "手动指定"}）\n默认链：${models.chain.map((model) => model.label).join(" → ")}`,
      };
    }
    const target = command.slice("$model".length).trim();
    const model = selectableById(target);
    if (model) {
      state.selection = { id: model.id, provider: model.provider, kind: "manual" };
      state.modelVersion += 1;
      const models = mockModels();
      emit("model.changed", { current: models.current, version: state.modelVersion });
      return { text: `已切换到 ${model.label}。下一次回复生效。` };
    }
    return { text: `没有找到模型 ${target}。发 $model list 查看可切模型。` };
  }

  if (command === "$demo subagent") {
    mockTriggerSubagentDemo();
    return { text: "已启动 2 个演示子任务：一个正在读取工作区，一个正在等待审批。可以点击输入框上方的胶囊条展开或中止。" };
  }
  if (command === "$demo approval") {
    mockTriggerApprovalDemo();
    return { text: "已触发一次敏感操作审批演示弹窗。" };
  }
  if (command === "$demo browser") {
    mockTriggerBrowserDemo();
    return {
      text: "已模拟 Agent 按需启动浏览器：对话顶部已展开紧凑实时窗口，可直接收起/放大/接管或关闭释放内存。",
    };
  }
  if (command === "$demo handoff") {
    mockTriggerHandoffDemo();
    return {
      text: "已触发浏览器人工接管演示（验证码）：聊天流中会出现琥珀色接管卡片，导航点变为 amber 脉冲。",
    };
  }
  if (command === "$demo secret") {
    mockTriggerSecretInjectionDemo();
    return {
      text: "已触发安全盲注演示弹窗：多字段表单（用户名 + 密码 + 可选验证码），可勾选加密保存后到「连接」页吊销。",
    };
  }

  const reply = REPLY_POOL[replyIndex % REPLY_POOL.length]!;
  replyIndex += 1;
  const withTool = replyIndex % 4 === 0;
  return {
    text: reply,
    ...(withTool ? { tool: { name: "web_search", status: "done" as const } } : {}),
  };
}

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
}

export function mockSendMessage(
  clientMessageId: string,
  text: string,
): { requestId: string; status: "queued" } | { error: string } {
  if (text.trim() === "") return { error: "INVALID_REQUEST" };
  if (text.length > 32_000) return { error: "TEXT_TOO_LONG" };

  const existing = state.requests.find((request) => request.clientMessageId === clientMessageId);
  if (existing) return { requestId: existing.requestId, status: "queued" };

  const requestId = makeId("req");
  const now = Date.now();
  const request: MockRequest = {
    requestId,
    clientMessageId,
    text,
    status: "queued",
    createdAt: now,
  };
  state.requests.push(request);

  // 与服务端一致：`$model` 是命令，不产生 durable user entry。
  // 本地用户气泡只能靠客户端自己保留，历史里不会再出现。
  if (!text.trim().startsWith("$model")) {
    state.messages.push({
      id: makeId("entry"),
      role: "user",
      text,
      createdAt: now,
      status: "complete",
      requestId,
      clientMessageId,
      model: null,
      errorCode: null,
      tool: null,
    });
  }

  persist();
  emit("request.queued", { requestId, clientMessageId });
  scheduleRequest(request);
  return { requestId, status: "queued" };
}

let currentLiveStream: LiveStreamSnapshot = {
  running: false,
  text: "",
  thinking: "",
  tools: [],
  compacting: false,
};

function updateMockLiveStream(next: LiveStreamSnapshot): void {
  currentLiveStream = next;
  emit("live.stream", next);
}

function scheduleRequest(request: MockRequest): void {
  const modelLabel = activeModelRef().label;
  const started = window.setTimeout(() => {
    if (request.status !== "queued") return;
    request.status = "running";
    request.startedAt = Date.now();
    persist();
    emit("request.running", { requestId: request.requestId });
    updateMockLiveStream({
      running: true,
      text: "",
      thinking: `正在分析请求「${request.text.slice(0, 32)}」并检索相关上下文…`,
      model: modelLabel,
      tools: [{ callId: `call_${request.requestId}_1`, name: "read_workspace", status: "running" }],
      compacting: false,
    });
  }, 650);

  const midStream = window.setTimeout(() => {
    if (request.status !== "running") return;
    const preview = nextReply(request.text).text;
    const half = preview.slice(0, Math.max(18, Math.floor(preview.length * 0.55)));
    updateMockLiveStream({
      running: true,
      text: half,
      thinking: `正在分析请求「${request.text.slice(0, 32)}」并检索相关上下文…\n已完成工具读取，开始组织简洁答复。`,
      model: modelLabel,
      tools: [{ callId: `call_${request.requestId}_1`, name: "read_workspace", status: "done" }],
      compacting: false,
    });
  }, 1500);

  const finished = window.setTimeout(() => finishRequest(request), 2600);
  timers.set(request.requestId, [started, midStream, finished]);
}

function clearTimers(requestId: string): void {
  const list = timers.get(requestId);
  if (list) {
    list.forEach((timer) => window.clearTimeout(timer));
    timers.delete(requestId);
  }
}

function finishRequest(request: MockRequest): void {
  clearTimers(request.requestId);
  if (request.status !== "running" && request.status !== "queued") return;

  const requestedRef = activeModelRef();
  const requestedKind = state.selection?.kind ?? "primary";

  // 演示：手动选择的“GLM Mock”模拟不可用，由主模型回答，degraded=true。
  const degraded =
    state.selection?.provider === MOCK_PRIMARY.provider &&
    state.selection.id === MOCK_UNSTABLE_MODEL_ID;
  const actual: ModelRef = degraded ? MOCK_PRIMARY : requestedRef;
  const kind = requestedKind;

  const usage: ModelUsage = {
    requested: { ...requestedRef, kind: requestedKind },
    actual,
    kind,
    degraded,
  };

  const reply = nextReply(request.text);
  const message: UiMessage = {
    id: makeId("entry"),
    role: "assistant",
    text: degraded
      ? `（${requestedRef.label} 不可用，本次由 ${actual.label} 回答。）\n\n${reply.text}`
      : reply.text,
    createdAt: Date.now(),
    status: "complete",
    requestId: request.requestId,
    clientMessageId: request.clientMessageId,
    model: actual,
    errorCode: null,
    tool: null,
  };

  state.messages.push(message);
  if (reply.tool) {
    state.messages.push({
      id: makeId("entry"),
      role: "system",
      text: "",
      createdAt: Date.now(),
      status: "complete",
      requestId: request.requestId,
      model: null,
      errorCode: null,
      tool: reply.tool,
    });
  }

  request.status = "done";
  request.finishedAt = Date.now();
  currentLiveStream = { running: false, text: "", thinking: "", tools: [], compacting: false };
  persist();
  emit("live.stream", currentLiveStream);
  emit("request.done", { requestId: request.requestId, message, model: usage });
}

export function mockAbort(requestId: string): { ok: boolean; status: number; code?: string } {
  const request = state.requests.find((item) => item.requestId === requestId);
  if (!request) return { ok: false, status: 404, code: "NOT_FOUND" };
  if (request.status !== "queued" && request.status !== "running") {
    return { ok: false, status: 409, code: "CONFLICT" };
  }

  clearTimers(requestId);
  request.status = "aborted";
  request.finishedAt = Date.now();
  currentLiveStream = { running: false, text: "", thinking: "", tools: [], compacting: false };

  // 与服务端修复对齐：停止后不再追加空的 assistant 占位消息，
  // 界面上只在用户消息下显示“已停止”。

  persist();
  emit("live.stream", currentLiveStream);
  emit("request.aborted", { requestId });
  return { ok: true, status: 200 };
}

export function mockActiveRequest(): { requestId: string; status: string; clientMessageId: string } | null {
  const active = [...state.requests]
    .reverse()
    .find((request) => request.status === "running" || request.status === "queued");
  if (!active) return null;
  return {
    requestId: active.requestId,
    status: active.status,
    clientMessageId: active.clientMessageId,
  };
}

export function mockSnapshot(): {
  activeRequest: unknown;
  modelVersion: number;
  live: LiveStreamSnapshot;
  browser: BrowserStatusSnapshot;
  pendingSecretInjections: SecretInjectionRequestView[];
} {
  return {
    activeRequest: mockActiveRequest(),
    modelVersion: state.modelVersion,
    live: currentLiveStream,
    browser: browserSnapshot(),
    pendingSecretInjections: [...mockPendingInjections.values()],
  };
}

/* ------------------------------------------------------------------ */
/* Connectors（仅 mock：状态保存在 mock 服务端，不写客户端存储）        */
/* ------------------------------------------------------------------ */

function providerView(def: (typeof CONNECTOR_DEFS)[number]) {
  return {
    provider: def.provider,
    displayName: def.displayName,
    transport: def.transport,
    defaultScopes: [...def.defaultScopes],
    tools: [...def.tools],
  };
}

export function mockConnectors() {
  return {
    providers: CONNECTOR_DEFS.map(providerView),
    connections: Object.values(state.connectors),
    mock: true,
  };
}

export function mockCreateConnector(
  provider: string,
  slug: string,
):
  | { ok: true; connection: MockConnectorConnection; created: boolean }
  | { ok: false; status: number; code: string; message: string } {
  const def = connectorDef(provider);
  if (!def) {
    return { ok: false, status: 404, code: "CONNECTOR_NOT_FOUND", message: "连接器不存在" };
  }

  const existing = state.connectors[slug];
  if (existing) {
    if (existing.provider !== provider) {
      return {
        ok: false,
        status: 409,
        code: "CONNECTOR_NOT_CONFIGURED",
        message: "该 slug 已被其他连接器占用",
      };
    }
    return { ok: true, connection: existing, created: false };
  }

  const now = new Date().toISOString();
  const connection: MockConnectorConnection = {
    id: makeId("conn"),
    provider: def.provider,
    slug,
    status: "pending",
    accountLabel: null,
    scopes: [...def.defaultScopes],
    createdAt: now,
    updatedAt: now,
    lastErrorCode: null,
  };
  state.connectors[slug] = connection;
  persist();
  emit("connector.changed", { connection });
  return { ok: true, connection, created: true };
}

export function mockStartConnectorOAuth(
  slug: string,
):
  | { ok: true; url: string }
  | { ok: false; status: number; code: string; message: string } {
  const connection = state.connectors[slug];
  const def = connection ? connectorDef(connection.provider) : null;
  if (!connection || !def) {
    return { ok: false, status: 404, code: "CONNECTOR_NOT_FOUND", message: "连接器不存在" };
  }

  connection.status = "pending";
  connection.updatedAt = new Date().toISOString();
  persist();
  emit("connector.changed", { connection });

  // Mock 浏览器回调：不依赖真实 OAuth，延时后模拟授权完成。
  const timerKey = `oauth:${slug}`;
  const previous = timers.get(timerKey);
  previous?.forEach((timer) => window.clearTimeout(timer));
  const timer = window.setTimeout(() => {
    const latest = state.connectors[slug];
    if (!latest) return;
    latest.status = "connected";
    latest.accountLabel = def.accountLabel;
    latest.scopes = [...def.defaultScopes];
    latest.updatedAt = new Date().toISOString();
    latest.lastErrorCode = null;
    persist();
    emit("connector.changed", { connection: latest });
    timers.delete(timerKey);
  }, 1_200);
  timers.set(timerKey, [timer]);

  return {
    ok: true,
    url: `https://example.com/mock-oauth?provider=${encodeURIComponent(
      connection.provider,
    )}&slug=${encodeURIComponent(slug)}`,
  };
}

export function mockDeleteConnector(
  slug: string,
): { ok: true } {
  const connection = state.connectors[slug];
  if (connection) {
    // 取消可能仍在等待的 mock 授权回调，避免断开后又被定时器连回去。
    const timerKey = `oauth:${slug}`;
    timers.get(timerKey)?.forEach((timer) => window.clearTimeout(timer));
    timers.delete(timerKey);
    // 与服务端一致：行保留为 revoked，供同一 slug 重新授权。
    connection.status = "revoked";
    connection.accountLabel = null;
    connection.scopes = [];
    connection.updatedAt = new Date().toISOString();
    persist();
    emit("connector.changed", { connection });
  }
  return { ok: true };
}

/** 模拟服务端发起一次安全注入请求，通过 SSE 推给所有端（仅 mock）。 */
export function mockRequestCredential(
  connectorId = "github",
): { requestId: string } | { error: "CONNECTOR_NOT_FOUND" } {
  const def = connectorDef(connectorId);
  if (!def) return { error: "CONNECTOR_NOT_FOUND" };

  const connection = state.connectors[def.provider];
  const requestId = makeId("cred");
  const tool =
    def.provider === "github"
      ? "github.create_issue_comment"
      : def.provider === "linear"
        ? "linear.search_issues"
        : `${def.provider}.search`;
  emit("credential.request", {
    connectionId: connection?.id ?? `mock_${def.provider}`,
    provider: def.provider,
    slug: def.provider,
    tool,
    requestId,
  });
  return { requestId };
}

const mockSubagents = new Map<
  string,
  {
    id: string;
    task: string;
    status: "running" | "waiting_approval" | "completed" | "failed" | "cancelled";
    currentTool: string | null;
    startedAt: number;
    finishedAt: number | null;
  }
>();

const mockApprovals = new Map<string, Record<string, unknown>>();

export function mockTriggerSubagentDemo(): void {
  const now = Date.now();
  const sub1 = {
    id: "sub_demo_read",
    task: "巡检 workspace 文件结构并汇总关键改动",
    status: "running" as const,
    currentTool: "read",
    startedAt: now - 8_000,
    finishedAt: null,
  };
  const sub2 = {
    id: "sub_demo_write",
    task: "修复测试断言并生成 sub-test.txt",
    status: "waiting_approval" as const,
    currentTool: "write",
    startedAt: now - 14_000,
    finishedAt: null,
  };
  const subAprId = `apr_sub_demo_${now.toString(36)}`;
  const subApproval = {
    id: subAprId,
    status: "pending",
    caller: { kind: "subagent", subagentId: sub2.id, task: sub2.task },
    toolName: "write",
    args: { path: "sub-test.txt", content: "hello from sub-agent" },
    rule: "subagent_write_escalation",
    reason: "Sub-agent (sub_demo_write) 未获得工作区写权限或写锁，尝试执行 write",
    categoryKey: "subagent:write:write_escalation",
    summary: "write (subagent sub_demo_write)",
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 30 * 60_000).toISOString(),
    resolvedAt: null,
    decisionReason: null,
  };
  mockSubagents.set(sub1.id, sub1);
  mockSubagents.set(sub2.id, sub2);
  mockApprovals.set(subAprId, subApproval);
  emit("subagent.updated", sub1);
  emit("subagent.updated", sub2);
  emit("approval.requested", subApproval);
}

export function mockTriggerApprovalDemo(): void {
  const now = Date.now();
  const id = `apr_main_demo_${now.toString(36)}`;
  const approval = {
    id,
    status: "pending",
    caller: { kind: "main", conversationId: "1" },
    toolName: "bash",
    args: { command: "echo hello > /tmp/aster-e2e-escape.txt" },
    rule: "workspace_escape",
    reason: "Shell 命令试图写入工作区 (/data/workspace) 之外的路径：/tmp/aster-e2e-escape.txt",
    categoryKey: "bash:workspace_escape",
    summary: "bash -> /tmp/aster-e2e-escape.txt",
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 30 * 60_000).toISOString(),
    resolvedAt: null,
    decisionReason: null,
  };
  mockApprovals.set(id, approval);
  emit("approval.requested", approval);
}

export function mockCancelSubagent(id: string): { ok: boolean; status: string } {
  const item = mockSubagents.get(id);
  if (!item) return { ok: false, status: "not_found" };
  if (item.status !== "running" && item.status !== "waiting_approval") {
    return { ok: false, status: item.status };
  }
  const updated = {
    ...item,
    status: "cancelled" as const,
    currentTool: null,
    finishedAt: Date.now(),
  };
  mockSubagents.set(id, updated);
  emit("subagent.updated", updated);
  return { ok: true, status: "cancelled" };
}

export function mockResolveApproval(
  id: string,
  decision: "approve_once" | "approve_similar" | "deny",
  reason?: string,
): { ok: true; approval: Record<string, unknown> } | { ok: false } {
  const item = mockApprovals.get(id);
  if (!item) return { ok: false };
  const status =
    decision === "approve_once"
      ? "approved_once"
      : decision === "approve_similar"
        ? "approved_similar"
        : "denied";
  const updated = {
    ...item,
    status,
    resolvedAt: new Date().toISOString(),
    decisionReason: reason ?? null,
  };
  mockApprovals.delete(id);
  emit("approval.resolved", updated);
  const caller = item.caller as { kind?: string; subagentId?: string } | undefined;
  if (caller?.kind === "subagent" && caller.subagentId) {
    const sub = mockSubagents.get(caller.subagentId);
    if (sub && sub.status === "waiting_approval") {
      const nextSub = { ...sub, status: "running" as const };
      mockSubagents.set(sub.id, nextSub);
      emit("subagent.updated", nextSub);
    }
  }
  return { ok: true, approval: updated };
}

let mockDailyTokenBudget: number | null = 500_000;

export function mockUsageSummary(
  range: UsageRange,
  filters: { model?: string; source?: UsageSource } = {},
): UsageSummaryResponse {
  const model = activeModelRef();
  const now = Date.now();
  const availableModels = [
    { provider: model.provider, modelId: model.id },
    { provider: "anthropic", modelId: "claude-sonnet-4-6" },
    { provider: "openai", modelId: "gpt-5.4-mini" },
  ];

  const allRecentCalls: UsageCallItem[] = [
    {
      id: 108,
      timestamp: now - 45_000,
      source: "main",
      subagentId: null,
      provider: model.provider,
      modelId: model.id,
      inputTokens: 12_400,
      outputTokens: 4_800,
      cacheReadTokens: 28_600,
      cacheWriteTokens: 2_200,
      reasoningTokens: 0,
      totalTokens: 48_000,
      costUsd: 0.14,
      durationMs: 2_840,
      contextWindow: 128_000,
    },
    {
      id: 107,
      timestamp: now - 14 * 60_000,
      source: "subagent",
      subagentId: "sub_audit_01",
      provider: "anthropic",
      modelId: "claude-sonnet-4-6",
      inputTokens: 16_200,
      outputTokens: 6_100,
      cacheReadTokens: 41_500,
      cacheWriteTokens: 3_400,
      reasoningTokens: 0,
      totalTokens: 67_200,
      costUsd: 0.24,
      durationMs: 4_120,
      contextWindow: 200_000,
    },
    {
      id: 106,
      timestamp: now - 42 * 60_000,
      source: "dreaming",
      subagentId: null,
      provider: model.provider,
      modelId: model.id,
      inputTokens: 9_800,
      outputTokens: 3_200,
      cacheReadTokens: 22_000,
      cacheWriteTokens: 1_000,
      reasoningTokens: 0,
      totalTokens: 36_000,
      costUsd: 0.08,
      durationMs: 3_250,
      contextWindow: 128_000,
    },
    {
      id: 105,
      timestamp: now - 2 * 3_600_000,
      source: "main",
      subagentId: null,
      provider: "anthropic",
      modelId: "claude-sonnet-4-6",
      inputTokens: 14_500,
      outputTokens: 5_200,
      cacheReadTokens: 31_000,
      cacheWriteTokens: 1_800,
      reasoningTokens: 0,
      totalTokens: 52_500,
      costUsd: 0.19,
      durationMs: 3_640,
      contextWindow: 200_000,
    },
    {
      id: 104,
      timestamp: now - 5 * 3_600_000,
      source: "routine",
      subagentId: null,
      provider: "openai",
      modelId: "gpt-5.4-mini",
      inputTokens: 6_400,
      outputTokens: 1_900,
      cacheReadTokens: 12_200,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 20_500,
      costUsd: 0.03,
      durationMs: 1_420,
      contextWindow: 128_000,
    },
    {
      id: 103,
      timestamp: now - 9 * 3_600_000,
      source: "compaction",
      subagentId: null,
      provider: model.provider,
      modelId: model.id,
      inputTokens: 11_200,
      outputTokens: 2_600,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 13_800,
      costUsd: 0.02,
      durationMs: 1_950,
      contextWindow: 128_000,
    },
  ];

  const budget: UsageBudgetState = {
    dailyTokenBudget: mockDailyTokenBudget,
    todayTokens: 194_200,
    lastAlertDate:
      mockDailyTokenBudget !== null && 194_200 >= mockDailyTokenBudget
        ? new Date(now).toISOString().slice(0, 10)
        : null,
  };

  const contextOccupancy = {
    usedTokens: 48_000,
    contextWindow: 128_000,
    ratio: 0.375,
    provider: model.provider,
    modelId: model.id,
    updatedAt: now - 45_000,
    inputTokens: 12_400,
    outputTokens: 4_800,
    cacheReadTokens: 28_600,
    cacheWriteTokens: 2_200,
    reasoningTokens: 0,
  };

  const base1d: UsageSummaryResponse = {
    range: "1d",
    timezone: "Asia/Shanghai",
    contextOccupancy,
    totals: {
      calls: 27,
      inputTokens: 45_200,
      outputTokens: 32_000,
      cacheReadTokens: 117_000,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 194_200,
      cacheHitRate: 0.721,
      costUsd: 0.24,
    },
    trend: [
      { key: "00h", label: "00h", calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, costUsd: null },
      { key: "03h", label: "03h", calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, costUsd: null },
      { key: "06h", label: "06h", calls: 2, inputTokens: 4_800, outputTokens: 2_200, cacheReadTokens: 11_000, cacheWriteTokens: 0, totalTokens: 18_000, costUsd: 0.02 },
      { key: "09h", label: "09h", calls: 5, inputTokens: 8_400, outputTokens: 5_600, cacheReadTokens: 20_000, cacheWriteTokens: 0, totalTokens: 34_000, costUsd: 0.04 },
      { key: "12h", label: "12h", calls: 4, inputTokens: 6_200, outputTokens: 4_800, cacheReadTokens: 17_000, cacheWriteTokens: 0, totalTokens: 28_000, costUsd: 0.03 },
      { key: "15h", label: "15h", calls: 9, inputTokens: 14_800, outputTokens: 11_200, cacheReadTokens: 38_000, cacheWriteTokens: 0, totalTokens: 64_000, costUsd: 0.09 },
      { key: "18h", label: "18h", calls: 5, inputTokens: 7_400, outputTokens: 5_800, cacheReadTokens: 23_000, cacheWriteTokens: 0, totalTokens: 36_200, costUsd: 0.04 },
      { key: "21h", label: "21h", calls: 2, inputTokens: 3_600, outputTokens: 2_400, cacheReadTokens: 8_000, cacheWriteTokens: 0, totalTokens: 14_000, costUsd: 0.02 },
    ],
    bySource: [
      { source: "main", calls: 15, inputTokens: 26_200, outputTokens: 18_000, cacheReadTokens: 68_000, cacheWriteTokens: 0, totalTokens: 112_200, share: 0.578, costUsd: 0.14 },
      { source: "subagent", calls: 7, inputTokens: 11_000, outputTokens: 9_000, cacheReadTokens: 34_000, cacheWriteTokens: 0, totalTokens: 54_000, share: 0.278, costUsd: 0.07 },
      { source: "dreaming", calls: 3, inputTokens: 4_800, outputTokens: 3_200, cacheReadTokens: 10_000, cacheWriteTokens: 0, totalTokens: 18_000, share: 0.093, costUsd: 0.02 },
      { source: "routine", calls: 2, inputTokens: 3_200, outputTokens: 1_800, cacheReadTokens: 5_000, cacheWriteTokens: 0, totalTokens: 10_000, share: 0.051, costUsd: 0.01 },
    ],
    byModel: [
      { provider: model.provider, modelId: model.id, calls: 19, inputTokens: 31_000, outputTokens: 22_200, cacheReadTokens: 83_000, cacheHitRate: 0.728, totalTokens: 136_200, share: 0.701, costUsd: 0.16 },
      { provider: "anthropic", modelId: "claude-sonnet-4-6", calls: 6, inputTokens: 10_200, outputTokens: 7_800, cacheReadTokens: 26_000, cacheHitRate: 0.718, totalTokens: 44_000, share: 0.227, costUsd: 0.06 },
      { provider: "openai", modelId: "gpt-5.4-mini", calls: 2, inputTokens: 4_000, outputTokens: 2_000, cacheReadTokens: 8_000, cacheHitRate: 0.667, totalTokens: 14_000, share: 0.072, costUsd: 0.02 },
    ],
    availableModels,
    recentCalls: allRecentCalls,
    budget,
  };

  const base30d: UsageSummaryResponse = {
    range: "30d",
    timezone: "Asia/Shanghai",
    contextOccupancy,
    totals: {
      calls: 742,
      inputTokens: 1_660_000,
      outputTokens: 950_000,
      cacheReadTokens: 3_250_000,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 5_860_000,
      cacheHitRate: 0.662,
      costUsd: 7.42,
    },
    trend: [
      { key: "b1", label: "10/28", calls: 98, inputTokens: 210_000, outputTokens: 120_000, cacheReadTokens: 410_000, cacheWriteTokens: 0, totalTokens: 740_000, costUsd: 0.94 },
      { key: "b2", label: "11/02", calls: 126, inputTokens: 280_000, outputTokens: 160_000, cacheReadTokens: 550_000, cacheWriteTokens: 0, totalTokens: 990_000, costUsd: 1.26 },
      { key: "b3", label: "11/07", calls: 152, inputTokens: 340_000, outputTokens: 195_000, cacheReadTokens: 675_000, cacheWriteTokens: 0, totalTokens: 1_210_000, costUsd: 1.54 },
      { key: "b4", label: "11/12", calls: 118, inputTokens: 265_000, outputTokens: 155_000, cacheReadTokens: 510_000, cacheWriteTokens: 0, totalTokens: 930_000, costUsd: 1.18 },
      { key: "b5", label: "11/17", calls: 134, inputTokens: 305_000, outputTokens: 175_000, cacheReadTokens: 610_000, cacheWriteTokens: 0, totalTokens: 1_090_000, costUsd: 1.38 },
      { key: "b6", label: "近5日", calls: 114, inputTokens: 260_000, outputTokens: 145_000, cacheReadTokens: 495_000, cacheWriteTokens: 0, totalTokens: 900_000, costUsd: 1.12 },
    ],
    bySource: [
      { source: "main", calls: 398, inputTokens: 890_000, outputTokens: 510_000, cacheReadTokens: 1_760_000, cacheWriteTokens: 0, totalTokens: 3_160_000, share: 0.539, costUsd: 4.02 },
      { source: "subagent", calls: 196, inputTokens: 450_000, outputTokens: 260_000, cacheReadTokens: 870_000, cacheWriteTokens: 0, totalTokens: 1_580_000, share: 0.27, costUsd: 2.01 },
      { source: "dreaming", calls: 84, inputTokens: 200_000, outputTokens: 110_000, cacheReadTokens: 393_000, cacheWriteTokens: 0, totalTokens: 703_000, share: 0.12, costUsd: 0.88 },
      { source: "routine", calls: 44, inputTokens: 82_000, outputTokens: 48_000, cacheReadTokens: 162_000, cacheWriteTokens: 0, totalTokens: 292_000, share: 0.05, costUsd: 0.36 },
      { source: "compaction", calls: 20, inputTokens: 38_000, outputTokens: 22_000, cacheReadTokens: 65_000, cacheWriteTokens: 0, totalTokens: 125_000, share: 0.021, costUsd: 0.15 },
    ],
    byModel: [
      { provider: model.provider, modelId: model.id, calls: 486, inputTokens: 1_080_000, outputTokens: 610_000, cacheReadTokens: 2_120_000, cacheHitRate: 0.663, totalTokens: 3_810_000, share: 0.65, costUsd: 4.62 },
      { provider: "anthropic", modelId: "claude-sonnet-4-6", calls: 184, inputTokens: 410_000, outputTokens: 245_000, cacheReadTokens: 805_000, cacheHitRate: 0.663, totalTokens: 1_460_000, share: 0.249, costUsd: 2.15 },
      { provider: "openai", modelId: "gpt-5.4-mini", calls: 72, inputTokens: 170_000, outputTokens: 95_000, cacheReadTokens: 325_000, cacheHitRate: 0.657, totalTokens: 590_000, share: 0.101, costUsd: 0.65 },
    ],
    availableModels,
    recentCalls: allRecentCalls,
    budget,
  };

  const base7d: UsageSummaryResponse = {
    range: "7d",
    timezone: "Asia/Shanghai",
    contextOccupancy,
    totals: {
      calls: 186,
      inputTokens: 373_000,
      outputTokens: 241_000,
      cacheReadTokens: 807_000,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 1_421_000,
      cacheHitRate: 0.684,
      costUsd: 1.84,
    },
    trend: [
      { key: "d1", label: "11/16", calls: 22, inputTokens: 44_000, outputTokens: 28_000, cacheReadTokens: 93_000, cacheWriteTokens: 0, totalTokens: 165_000, costUsd: 0.21 },
      { key: "d2", label: "11/17", calls: 31, inputTokens: 63_000, outputTokens: 41_000, cacheReadTokens: 134_000, cacheWriteTokens: 0, totalTokens: 238_000, costUsd: 0.31 },
      { key: "d3", label: "11/18", calls: 24, inputTokens: 48_000, outputTokens: 31_000, cacheReadTokens: 103_000, cacheWriteTokens: 0, totalTokens: 182_000, costUsd: 0.24 },
      { key: "d4", label: "11/19", calls: 40, inputTokens: 82_000, outputTokens: 53_000, cacheReadTokens: 177_000, cacheWriteTokens: 0, totalTokens: 312_000, costUsd: 0.41 },
      { key: "d5", label: "11/20", calls: 26, inputTokens: 54_000, outputTokens: 34_000, cacheReadTokens: 116_000, cacheWriteTokens: 0, totalTokens: 204_000, costUsd: 0.26 },
      { key: "d6", label: "11/21", calls: 16, inputTokens: 36_800, outputTokens: 22_000, cacheReadTokens: 67_000, cacheWriteTokens: 0, totalTokens: 125_800, costUsd: 0.17 },
      { key: "d7", label: "今日", calls: 27, inputTokens: 45_200, outputTokens: 32_000, cacheReadTokens: 117_000, cacheWriteTokens: 0, totalTokens: 194_200, costUsd: 0.24 },
    ],
    bySource: [
      { source: "main", calls: 102, inputTokens: 210_000, outputTokens: 135_000, cacheReadTokens: 450_000, cacheWriteTokens: 0, totalTokens: 795_000, share: 0.559, costUsd: 1.03 },
      { source: "subagent", calls: 48, inputTokens: 96_000, outputTokens: 63_000, cacheReadTokens: 210_000, cacheWriteTokens: 0, totalTokens: 369_000, share: 0.26, costUsd: 0.48 },
      { source: "dreaming", calls: 21, inputTokens: 40_000, outputTokens: 26_000, cacheReadTokens: 90_000, cacheWriteTokens: 0, totalTokens: 156_000, share: 0.11, costUsd: 0.2 },
      { source: "routine", calls: 10, inputTokens: 17_000, outputTokens: 11_000, cacheReadTokens: 37_000, cacheWriteTokens: 0, totalTokens: 65_000, share: 0.046, costUsd: 0.08 },
      { source: "compaction", calls: 5, inputTokens: 10_000, outputTokens: 6_000, cacheReadTokens: 20_000, cacheWriteTokens: 0, totalTokens: 36_000, share: 0.025, costUsd: 0.05 },
    ],
    byModel: [
      { provider: model.provider, modelId: model.id, calls: 124, inputTokens: 242_000, outputTokens: 158_000, cacheReadTokens: 542_000, cacheHitRate: 0.691, totalTokens: 942_000, share: 0.663, costUsd: 1.18 },
      { provider: "anthropic", modelId: "claude-sonnet-4-6", calls: 44, inputTokens: 94_000, outputTokens: 61_000, cacheReadTokens: 193_000, cacheHitRate: 0.672, totalTokens: 348_000, share: 0.245, costUsd: 0.49 },
      { provider: "openai", modelId: "gpt-5.4-mini", calls: 18, inputTokens: 37_000, outputTokens: 22_000, cacheReadTokens: 72_000, cacheHitRate: 0.661, totalTokens: 131_000, share: 0.092, costUsd: 0.17 },
    ],
    availableModels,
    recentCalls: allRecentCalls,
    budget,
  };

  const selected = range === "1d" ? base1d : range === "30d" ? base30d : base7d;
  if (!filters.model && !filters.source) return selected;

  let factor = 1;
  if (filters.model) {
    const match = selected.byModel.find((item) => item.modelId === filters.model);
    factor *= match ? match.share : 0;
  }
  if (filters.source) {
    const match = selected.bySource.find((item) => item.source === filters.source);
    factor *= match ? match.share : 0;
  }

  const scale = (n: number) => Math.round(n * factor);
  const filteredCalls = selected.recentCalls.filter((call) => {
    if (filters.model && call.modelId !== filters.model) return false;
    if (filters.source && call.source !== filters.source) return false;
    return true;
  });
  const filteredBySource = (filters.source
    ? selected.bySource.filter((s) => s.source === filters.source)
    : selected.bySource
  ).map((s) => ({
    ...s,
    calls: Math.max(filters.model ? 1 : 0, Math.round(s.calls * (filters.model ? factor : 1))),
    inputTokens: Math.round(s.inputTokens * (filters.model ? factor : 1)),
    outputTokens: Math.round(s.outputTokens * (filters.model ? factor : 1)),
    cacheReadTokens: Math.round(s.cacheReadTokens * (filters.model ? factor : 1)),
    totalTokens: Math.round(s.totalTokens * (filters.model ? factor : 1)),
    share: filters.source ? 1 : s.share,
  }));

  return {
    ...selected,
    totals: {
      ...selected.totals,
      calls: Math.max(factor > 0 ? 1 : 0, scale(selected.totals.calls)),
      inputTokens: scale(selected.totals.inputTokens),
      outputTokens: scale(selected.totals.outputTokens),
      cacheReadTokens: scale(selected.totals.cacheReadTokens),
      cacheWriteTokens: scale(selected.totals.cacheWriteTokens),
      totalTokens: scale(selected.totals.totalTokens),
      costUsd:
        selected.totals.costUsd !== null && factor > 0
          ? Math.round(selected.totals.costUsd * factor * 100) / 100
          : null,
    },
    trend: selected.trend.map((pt) => ({
      ...pt,
      calls: scale(pt.calls),
      inputTokens: scale(pt.inputTokens),
      outputTokens: scale(pt.outputTokens),
      cacheReadTokens: scale(pt.cacheReadTokens),
      cacheWriteTokens: scale(pt.cacheWriteTokens),
      totalTokens: scale(pt.totalTokens),
      costUsd: pt.costUsd !== null && factor > 0 ? Math.round(pt.costUsd * factor * 100) / 100 : null,
    })),
    bySource: filteredBySource,
    recentCalls: filteredCalls,
  };
}

export function mockUpdateDailyTokenBudget(
  dailyTokenBudget: number | null,
): { budget: UsageBudgetState } {
  mockDailyTokenBudget = dailyTokenBudget && dailyTokenBudget > 0 ? Math.trunc(dailyTokenBudget) : null;
  const now = Date.now();
  return {
    budget: {
      dailyTokenBudget: mockDailyTokenBudget,
      todayTokens: 194_200,
      lastAlertDate:
        mockDailyTokenBudget !== null && 194_200 >= mockDailyTokenBudget
          ? new Date(now).toISOString().slice(0, 10)
          : null,
    },
  };
}

/* ------------------------------------------------------------------ */
/* 后台任务（Routines / Watchers / Watch digest / Reminders）           */
/* ------------------------------------------------------------------ */

type MockAutomationsState = {
  routines: RoutineItem[];
  watchers: WatcherItem[];
  digestItems: WatchDigestItem[];
  reminders: ReminderItem[];
  nextRunId: number;
};

function createInitialMockAutomations(): MockAutomationsState {
  const now = Date.now();
  const hour = 3_600_000;
  const day = 24 * hour;
  const iso = (ms: number) => new Date(ms).toISOString();

  return {
    nextRunId: 200,
    routines: [
      {
        id: 101,
        chatId: MOCK_OWNER_ID,
        title: "每日 AI 与开源简报",
        timezone: "Asia/Shanghai",
        mode: "agent",
        brief: "汇总过去 24 小时 AI 模型发布、GitHub 趋势与重要架构博文，过滤营销软文，仅在有实质进展时汇报。",
        text: null,
        delivery: "report",
        status: "active",
        conversationId: 12,
        consecutiveFailures: 0,
        lastError: null,
        createdAt: iso(now - 14 * day),
        updatedAt: iso(now - 6 * hour),
        schedule: {
          routineId: 101,
          kind: "daily",
          spec: { kind: "daily", at: "09:00" },
          nextDueAt: iso(now + 10 * hour),
          lastRunAt: iso(now - 14 * hour),
        },
        recentRuns: [
          {
            id: 195,
            routineId: 101,
            runKey: "sched:today",
            trigger: "schedule",
            status: "succeeded",
            scheduledFor: iso(now - 14 * hour),
            notBefore: null,
            startedAt: iso(now - 14 * hour),
            finishedAt: iso(now - 14 * hour + 18_000),
            reply: "今日重点：1) TypeScript 5.9 RC 发布，显著优化增量构建；2) SQLite 3.50 改善 WAL 并发读性能。",
            errorCode: null,
            attempts: 1,
            leaseUntil: null,
            createdAt: iso(now - 14 * hour),
          },
          {
            id: 191,
            routineId: 101,
            runKey: "sched:yesterday",
            trigger: "schedule",
            status: "suppressed",
            scheduledFor: iso(now - 38 * hour),
            notBefore: null,
            startedAt: iso(now - 38 * hour),
            finishedAt: iso(now - 38 * hour + 11_000),
            reply: "NO_REPORT",
            errorCode: null,
            attempts: 1,
            leaseUntil: null,
            createdAt: iso(now - 38 * hour),
          },
          {
            id: 186,
            routineId: 101,
            runKey: "sched:2days-ago",
            trigger: "schedule",
            status: "failed",
            scheduledFor: iso(now - 62 * hour),
            notBefore: null,
            startedAt: iso(now - 62 * hour),
            finishedAt: iso(now - 62 * hour + 45_000),
            reply: null,
            errorCode: "UPSTREAM_TIMEOUT",
            attempts: 2,
            leaseUntil: null,
            createdAt: iso(now - 62 * hour),
          },
        ],
      },
      {
        id: 102,
        chatId: MOCK_OWNER_ID,
        title: "周五晚间工作复盘提醒",
        timezone: "Asia/Shanghai",
        mode: "notify",
        brief: null,
        text: "本周收尾啦，记得整理下周优先级并同步项目进度。",
        delivery: "always",
        status: "paused",
        conversationId: null,
        consecutiveFailures: 0,
        lastError: null,
        createdAt: iso(now - 30 * day),
        updatedAt: iso(now - 2 * day),
        schedule: {
          routineId: 102,
          kind: "weekly",
          spec: { kind: "weekly", days: [5], at: "18:00" },
          nextDueAt: iso(now + 3 * day),
          lastRunAt: iso(now - 4 * day),
        },
        recentRuns: [
          {
            id: 180,
            routineId: 102,
            runKey: "sched:last-fri",
            trigger: "schedule",
            status: "succeeded",
            scheduledFor: iso(now - 4 * day),
            notBefore: null,
            startedAt: iso(now - 4 * day),
            finishedAt: iso(now - 4 * day + 400),
            reply: "本周收尾啦，记得整理下周优先级并同步项目进度。",
            errorCode: null,
            attempts: 1,
            leaseUntil: null,
            createdAt: iso(now - 4 * day),
          },
        ],
      },
    ],
    watchers: [
      {
        id: 201,
        chatId: MOCK_OWNER_ID,
        threadTs: null,
        kind: "feed",
        target: "https://openai.com/news/rss.xml",
        label: "OpenAI & Anthropic 官方博客",
        status: "active",
        maxEventsPerHour: 10,
        deliveryMode: "triage",
        triagePrompt: "仅关注新模型发布、API 价格变化与重要工程博客，跳过市场活动公告。",
        createdAt: iso(now - 10 * day),
        stoppedAt: null,
        source: {
          id: 301,
          watcherId: 201,
          kind: "feed",
          location: "https://openai.com/news/rss.xml",
          mode: "poll",
          status: "active",
          intervalSec: 900,
          nextCheckAt: iso(now + 8 * 60_000),
          reconcileAt: null,
          failures: 0,
          lastError: null,
          lastCheckAt: iso(now - 7 * 60_000),
        },
      },
      {
        id: 202,
        chatId: MOCK_OWNER_ID,
        threadTs: null,
        kind: "github_run",
        target: "NaoYUN77/Aster",
        label: "Aster 主分支 CI 构建",
        status: "active",
        maxEventsPerHour: 20,
        deliveryMode: "direct",
        triagePrompt: null,
        createdAt: iso(now - 5 * day),
        stoppedAt: null,
        source: {
          id: 302,
          watcherId: 202,
          kind: "github_run",
          location: "NaoYUN77/Aster",
          mode: "push",
          status: "active",
          intervalSec: 900,
          nextCheckAt: null,
          reconcileAt: iso(now + 12 * 60_000),
          failures: 0,
          lastError: null,
          lastCheckAt: iso(now - 3 * 60_000),
        },
      },
      {
        id: 203,
        chatId: MOCK_OWNER_ID,
        threadTs: null,
        kind: "x",
        target: "@karpathy",
        label: "X · @karpathy",
        status: "active",
        maxEventsPerHour: 10,
        deliveryMode: "triage",
        triagePrompt: "关注开源项目、训练方法论和长文笔记。",
        createdAt: iso(now - 8 * day),
        stoppedAt: null,
        source: {
          id: 303,
          watcherId: 203,
          kind: "x",
          location: "https://x.com/karpathy",
          mode: "poll",
          status: "backoff",
          intervalSec: 600,
          nextCheckAt: iso(now + 24 * 60_000),
          reconcileAt: null,
          failures: 2,
          lastError: "WATCH_RATE_LIMITED",
          lastCheckAt: iso(now - 18 * 60_000),
        },
      },
    ],
    digestItems: [
      {
        id: 401,
        watcherId: 201,
        eventId: 901,
        chatId: MOCK_OWNER_ID,
        threadTs: null,
        text: "OpenAI & Anthropic 官方博客：发布 Agent Tool Use 评测基准更新（新增多步工具编排指标）",
        status: "queued_digest",
        attempts: 1,
        createdAt: iso(now - 2 * hour),
        triageAction: "digest",
        triageReason: "属于工程评测更新，非紧急突发事件，已纳入每日简报队列",
        triageUrgent: false,
      },
      {
        id: 402,
        watcherId: 203,
        eventId: 902,
        chatId: MOCK_OWNER_ID,
        threadTs: null,
        text: "X · @karpathy：分享本地 LLM 推理上下文压缩的实测笔记与内存占用对比",
        status: "queued_digest",
        attempts: 1,
        createdAt: iso(now - 50 * 60_000),
        triageAction: "digest",
        triageReason: "高质量技术随笔，静默时段暂存等待明日早报汇总",
        triageUrgent: false,
      },
    ],
    reminders: [
      {
        id: 501,
        chatId: MOCK_OWNER_ID,
        ownerId: MOCK_OWNER_ID,
        content: "准备明天上午的开源一键部署架构方案评审",
        dueAt: iso(now + 11 * hour),
        timezone: "Asia/Shanghai",
        createdAt: iso(now - 3 * hour),
        status: "pending",
        attempts: 0,
        messageId: null,
        sentAt: null,
        failureCode: null,
      },
      {
        id: 502,
        chatId: MOCK_OWNER_ID,
        ownerId: MOCK_OWNER_ID,
        content: "确认 Exa API Key 的月度用量账单与额度上限",
        dueAt: iso(now + 2 * day),
        timezone: "Asia/Shanghai",
        createdAt: iso(now - day),
        status: "pending",
        attempts: 0,
        messageId: null,
        sentAt: null,
        failureCode: null,
      },
    ],
  };
}

let mockAutomations: MockAutomationsState = createInitialMockAutomations();

export function mockGetAutomations(): AutomationsResponse {
  return {
    routines: {
      enabled: true,
      paused: false,
      items: mockAutomations.routines.map((r) => ({
        ...r,
        schedule: { ...r.schedule },
        recentRuns: r.recentRuns.map((run) => ({ ...run })),
      })),
    },
    watchers: {
      enabled: true,
      quietHours: "23:00-08:00",
      digestTime: "08:30",
      timezone: "Asia/Shanghai",
      items: mockAutomations.watchers.map((w) => ({
        ...w,
        source: { ...w.source },
      })),
      digest: {
        items: mockAutomations.digestItems.map((d) => ({ ...d })),
      },
    },
    reminders: {
      enabled: true,
      items: mockAutomations.reminders.map((r) => ({ ...r })),
    },
  };
}

export function mockSetRoutineStatus(
  id: number,
  status: "active" | "paused",
): { ok: true; routine: RoutineItem } | { ok: false; code: string; message: string; status: number } {
  const item = mockAutomations.routines.find((r) => r.id === id);
  if (!item) {
    return { ok: false, code: "ROUTINE_NOT_FOUND", message: "没有找到该定时任务", status: 404 };
  }
  item.status = status;
  item.updatedAt = new Date().toISOString();
  return { ok: true, routine: { ...item, recentRuns: [...item.recentRuns] } };
}

export function mockRunRoutineNow(
  id: number,
): { ok: true; run: RoutineRunItem } | { ok: false; code: string; message: string; status: number } {
  const item = mockAutomations.routines.find((r) => r.id === id);
  if (!item) {
    return { ok: false, code: "ROUTINE_NOT_FOUND", message: "没有找到该定时任务", status: 404 };
  }
  if (item.status !== "active") {
    return { ok: false, code: "ROUTINE_PAUSED", message: "该定时任务已暂停，请先恢复后再运行", status: 409 };
  }
  const nowIso = new Date().toISOString();
  const run: RoutineRunItem = {
    id: ++mockAutomations.nextRunId,
    routineId: item.id,
    runKey: `manual:${Date.now()}`,
    trigger: "manual",
    status: "queued",
    scheduledFor: null,
    notBefore: null,
    startedAt: null,
    finishedAt: null,
    reply: null,
    errorCode: null,
    attempts: 0,
    leaseUntil: null,
    createdAt: nowIso,
  };
  item.recentRuns = [run, ...item.recentRuns].slice(0, 5);
  return { ok: true, run };
}

export function mockDeleteRoutine(
  id: number,
): { ok: true; id: number } | { ok: false; code: string; message: string; status: number } {
  const idx = mockAutomations.routines.findIndex((r) => r.id === id);
  if (idx === -1) {
    return { ok: false, code: "ROUTINE_NOT_FOUND", message: "没有找到该定时任务", status: 404 };
  }
  mockAutomations.routines.splice(idx, 1);
  return { ok: true, id };
}

export function mockStopWatcher(
  id: number,
): { ok: true; id: number } | { ok: false; code: string; message: string; status: number } {
  const idx = mockAutomations.watchers.findIndex((w) => w.id === id);
  if (idx === -1) {
    return { ok: false, code: "WATCHER_NOT_FOUND", message: "没有找到运行中的监控任务", status: 404 };
  }
  mockAutomations.watchers.splice(idx, 1);
  return { ok: true, id };
}

export function mockFlushWatchDigest(): { count: number; text: string } {
  const items = mockAutomations.digestItems;
  if (items.length === 0) {
    return { count: 0, text: "" };
  }
  const count = items.length;
  const lines = items.map((item, i) => `${i + 1}. ${item.text}`);
  const text = `【监控简报汇总 · 共 ${count} 条】\n${lines.join("\n")}`;
  mockAutomations.digestItems = [];
  const msg: UiMessage = {
    id: `host_digest_${Date.now()}`,
    role: "system",
    hostSource: "watch",
    text,
    createdAt: Date.now(),
    status: "complete",
    requestId: null,
    clientMessageId: null,
    model: null,
    errorCode: null,
    tool: null,
  };
  state.messages.push(msg);
  persist();
  emit("host.message", { message: msg, source: "watch" });
  return { count, text };
}

export function mockCancelReminder(
  id: number,
): { ok: true; reminder: ReminderItem } | { ok: false; code: string; message: string; status: number } {
  const idx = mockAutomations.reminders.findIndex((r) => r.id === id);
  if (idx === -1) {
    return { ok: false, code: "REMINDER_NOT_FOUND", message: "没有找到该提醒", status: 404 };
  }
  const [removed] = mockAutomations.reminders.splice(idx, 1);
  return { ok: true, reminder: { ...removed!, status: "cancelled" } };
}

/* ------------------------------------------------------------------ */
/* MCP Servers & Two-Step OAuth（Mock）                                 */
/* ------------------------------------------------------------------ */

const mockMcpServersState: McpServerSummary[] = [
  {
    name: "github-mcp",
    transport: "http",
    url: "https://api.githubcopilot.com/mcp/",
    hasOAuth: true,
    authStatus: "authorized",
    available: true,
    toolCount: 14,
  },
  {
    name: "linear-mcp",
    transport: "http",
    url: "https://mcp.linear.app/sse",
    hasOAuth: true,
    authStatus: "auth_required",
    available: false,
    toolCount: 8,
    lastErrorCode: "MCP_AUTH_REQUIRED",
  },
  {
    name: "figma-mcp",
    transport: "http",
    url: "https://mcp.figma.com/mcp",
    hasOAuth: true,
    authStatus: "authorized",
    available: true,
    toolCount: 10,
  },
  {
    name: "local-fs",
    transport: "stdio",
    hasOAuth: false,
    authStatus: "none",
    available: true,
    toolCount: 6,
  },
];

const mockMcpPendingStates = new Map<string, string>();

export function mockListMcpServers(): { items: McpServerSummary[] } {
  return {
    items: mockMcpServersState.map((item) => ({ ...item })),
  };
}

export function mockStartMcpOAuth(
  serverName: string,
):
  | { ok: true; data: McpSignInStartResult }
  | { ok: false; code: string; message: string; status: number } {
  const server = mockMcpServersState.find((item) => item.name === serverName);
  if (!server) {
    return { ok: false, code: "MCP_SERVER_NOT_FOUND", message: "未找到该 MCP 服务", status: 404 };
  }
  if (!server.hasOAuth) {
    return {
      ok: false,
      code: "MCP_OAUTH_NOT_CONFIGURED",
      message: "该 MCP 服务未配置 OAuth 认证",
      status: 400,
    };
  }
  const stateToken = `mock_state_${Date.now().toString(36)}`;
  mockMcpPendingStates.set(serverName, stateToken);
  const redirectUrl = `http://127.0.0.1:5178/api/v1/mcp/oauth/callback`;
  const authorizationUrl = `${server.url ?? "https://example.com/oauth"}?client_id=piko-mock&state=${encodeURIComponent(stateToken)}`;
  return {
    ok: true,
    data: {
      kind: "redirect",
      serverName,
      authorizationUrl,
      redirectUrl,
      state: stateToken,
    },
  };
}

export function mockCompleteMcpOAuth(
  serverName: string,
  stateToken: string,
  redirectUrl: string,
):
  | { ok: true; data: McpSignInCompleteResult }
  | { ok: false; code: string; message: string; status: number } {
  const server = mockMcpServersState.find((item) => item.name === serverName);
  if (!server) {
    return { ok: false, code: "MCP_SERVER_NOT_FOUND", message: "未找到该 MCP 服务", status: 404 };
  }
  const expected = mockMcpPendingStates.get(serverName);
  if (!expected || expected !== stateToken) {
    return {
      ok: false,
      code: "MCP_OAUTH_STATE_INVALID",
      message: "授权会话已失效或状态不匹配",
      status: 400,
    };
  }
  if (!redirectUrl.startsWith("http://") && !redirectUrl.startsWith("https://")) {
    return {
      ok: false,
      code: "MCP_OAUTH_REDIRECT_INVALID",
      message: "回调链接无效",
      status: 400,
    };
  }
  mockMcpPendingStates.delete(serverName);
  server.authStatus = "authorized";
  server.available = true;
  delete server.lastErrorCode;
  emit("mcp.changed", { serverName, status: "authorized" });
  return {
    ok: true,
    data: {
      serverName,
      reconnected: true,
      toolCount: server.toolCount,
    },
  };
}

/* ------------------------------------------------------------------ */
/* Browser Sub-Agent & 安全盲注（Mock）                                  */
/* ------------------------------------------------------------------ */

function toBase64Utf8(text: string): string {
  try {
    const bytes = new TextEncoder().encode(text);
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  } catch {
    return "";
  }
}

/** 生成 1280×800 逼真模拟网页画面 SVG（支持采购平台订单页与滑块拼图验证态）。 */
function renderMockBrowserSvg(mode: BrowserStatusSnapshot["mode"], url: string): string {
  const safeUrl = url.replace(/[<>&"]/g, "");
  if (mode === "awaiting_human") {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="800" viewBox="0 0 1280 800">
      <rect width="1280" height="800" fill="#FFFFFF"/>
      <rect width="1280" height="58" fill="#F7F7F9"/>
      <line x1="0" y1="58" x2="1280" y2="58" stroke="#E4E4E7"/>
      <rect x="32" y="16" width="28" height="28" rx="6" fill="#2563EB"/>
      <text x="72" y="36" fill="#111113" font-family="sans-serif" font-size="16" font-weight="600">Example Portal · 企业采购协同平台</text>
      <text x="1140" y="36" fill="#62626B" font-family="monospace" font-size="13">SSO 安全登录</text>
      <rect width="1280" height="742" y="58" fill="#0F172A" opacity="0.42"/>
      <g transform="translate(454, 190)">
        <rect width="372" height="390" rx="16" fill="#FFFFFF" stroke="#E4E4E7" stroke-width="1.5"/>
        <text x="20" y="34" fill="#111113" font-family="sans-serif" font-size="15" font-weight="600">安全验证</text>
        <line x1="0" y1="52" x2="372" y2="52" stroke="#E4E4E7"/>
        <rect x="20" y="68" width="332" height="196" rx="10" fill="#DBEAFE" stroke="#CBD5E1"/>
        <circle cx="82" cy="112" r="20" fill="#FCD34D" opacity="0.9"/>
        <path d="M20 218 L104 156 L178 198 L254 138 L316 184 L352 162 L352 264 L20 264 Z" fill="#818CF8" opacity="0.58"/>
        <rect x="64" y="168" width="42" height="96" rx="3" fill="#4F46E5" opacity="0.8"/>
        <rect x="242" y="154" width="46" height="110" rx="3" fill="#3B82F6" opacity="0.82"/>
        <rect x="250" y="138" width="52" height="52" rx="8" fill="#0F172A" opacity="0.55" stroke="#FFFFFF" stroke-width="2"/>
        <rect x="108" y="138" width="52" height="52" rx="8" fill="#3B82F6" stroke="#FFFFFF" stroke-width="2.5"/>
        <rect x="20" y="290" width="332" height="44" rx="22" fill="#F1F5F9" stroke="#E2E8F0"/>
        <rect x="20" y="290" width="112" height="44" rx="22" fill="#DBEAFE"/>
        <rect x="86" y="294" width="44" height="36" rx="18" fill="#FFFFFF" stroke="#60A5FA" stroke-width="1.5"/>
        <text x="103" y="317" fill="#2563EB" font-family="monospace" font-size="16">→</text>
        <text x="150" y="317" fill="#52525B" font-family="sans-serif" font-size="13">向右拖动滑块完成拼图</text>
        <text x="20" y="366" fill="#71717A" font-family="monospace" font-size="11">${safeUrl}</text>
      </g>
    </svg>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="800" viewBox="0 0 1280 800">
    <rect width="1280" height="800" fill="#FFFFFF"/>
    <rect width="1280" height="58" fill="#F7F7F9"/>
    <line x1="0" y1="58" x2="1280" y2="58" stroke="#E4E4E7"/>
    <rect x="32" y="15" width="28" height="28" rx="6" fill="#2563EB"/>
    <text x="72" y="35" fill="#111113" font-family="sans-serif" font-size="16" font-weight="600">Example Portal · 采购协同</text>
    <text x="310" y="35" fill="#2563EB" font-family="sans-serif" font-size="14" font-weight="500">订单中心</text>
    <text x="394" y="35" fill="#52525B" font-family="sans-serif" font-size="14">供应商目录</text>
    <text x="492" y="35" fill="#52525B" font-family="sans-serif" font-size="14">对账单</text>
    <text x="1110" y="35" fill="#62626B" font-family="monospace" font-size="12">ops-buyer@corp</text>
    <text x="36" y="106" fill="#111113" font-family="sans-serif" font-size="20" font-weight="600">待发货采购订单</text>
    <text x="36" y="130" fill="#52525B" font-family="sans-serif" font-size="13">实时同步仓储出库状态与供应商履约进度</text>
    <rect x="36" y="156" width="1208" height="72" rx="12" fill="#F7F7F9" stroke="#E4E4E7"/>
    <rect x="54" y="172" width="760" height="40" rx="8" fill="#FFFFFF" stroke="#E4E4E7"/>
    <text x="70" y="197" fill="#111113" font-family="monospace" font-size="13">ORD-20261202-884</text>
    <rect x="832" y="172" width="220" height="40" rx="8" fill="#FFFFFF" stroke="#E4E4E7"/>
    <text x="848" y="197" fill="#52525B" font-family="sans-serif" font-size="13">今日待发货 ▾</text>
    <rect x="1072" y="172" width="152" height="40" rx="8" fill="#2563EB"/>
    <text x="1116" y="197" fill="#FFFFFF" font-family="sans-serif" font-size="14" font-weight="500">查询订单</text>
    <rect x="36" y="252" width="1208" height="492" rx="12" fill="#FFFFFF" stroke="#E4E4E7"/>
    <rect x="36" y="252" width="1208" height="44" rx="12" fill="#F7F7F9"/>
    <text x="60" y="280" fill="#52525B" font-family="sans-serif" font-size="12" font-weight="600">订单编号</text>
    <text x="320" y="280" fill="#52525B" font-family="sans-serif" font-size="12" font-weight="600">供应商</text>
    <text x="580" y="280" fill="#52525B" font-family="sans-serif" font-size="12" font-weight="600">品类 / 件数</text>
    <text x="860" y="280" fill="#52525B" font-family="sans-serif" font-size="12" font-weight="600">金额</text>
    <text x="1080" y="280" fill="#52525B" font-family="sans-serif" font-size="12" font-weight="600">状态</text>
    <text x="60" y="340" fill="#2563EB" font-family="monospace" font-size="13">ORD-20261202-884</text>
    <text x="320" y="340" fill="#111113" font-family="sans-serif" font-size="13">华东精密组件</text>
    <text x="580" y="340" fill="#52525B" font-family="sans-serif" font-size="13">传感器模组 · 120 件</text>
    <text x="860" y="340" fill="#111113" font-family="monospace" font-size="13">¥ 24,800</text>
    <text x="1080" y="340" fill="#15803D" font-family="sans-serif" font-size="12">● 待出库</text>
    <line x1="36" y1="368" x2="1244" y2="368" stroke="#F4F4F6"/>
    <text x="60" y="408" fill="#2563EB" font-family="monospace" font-size="13">ORD-20261202-879</text>
    <text x="320" y="408" fill="#111113" font-family="sans-serif" font-size="13">苏州云仓物流</text>
    <text x="580" y="408" fill="#52525B" font-family="sans-serif" font-size="13">标准包装箱 · 640 件</text>
    <text x="860" y="408" fill="#111113" font-family="monospace" font-size="13">¥ 9,420</text>
    <text x="1080" y="408" fill="#B45309" font-family="sans-serif" font-size="12">● 待复核</text>
    <text x="60" y="724" fill="#A1A1AA" font-family="monospace" font-size="11">${safeUrl}</text>
  </svg>`;
}

const MOCK_BROWSER_VIEWPORT = { width: 1280, height: 800 } as const;

type MockBrowserRuntime = {
  configured: boolean;
  connected: boolean;
  running: boolean;
  mode: BrowserStatusSnapshot["mode"];
  url: string;
  title: string;
  steps: BrowserStepItem[];
  pendingHandoff: BrowserHandoffView | null;
};

function freshMockBrowser(): MockBrowserRuntime {
  return {
    configured: true,
    connected: false,
    running: false,
    mode: "idle",
    url: "about:blank",
    title: "",
    steps: [],
    pendingHandoff: null,
  };
}

let mockBrowser: MockBrowserRuntime = freshMockBrowser();
let mockBrowserStepIndex = 0;
const mockSavedSecrets: SavedSecretMetadata[] = [];
const mockPendingInjections = new Map<string, SecretInjectionRequestView>();

function resetMockBrowser(): void {
  mockBrowser = freshMockBrowser();
  mockBrowserStepIndex = 0;
  mockSavedSecrets.length = 0;
  mockPendingInjections.clear();
}

function browserSnapshot(): BrowserStatusSnapshot {
  const interactive = mockBrowser.mode === "human_takeover" || mockBrowser.mode === "awaiting_human";
  return {
    configured: mockBrowser.configured,
    connected: mockBrowser.connected,
    running: mockBrowser.running,
    mode: mockBrowser.mode,
    url: mockBrowser.url,
    title: mockBrowser.title,
    viewport: { ...MOCK_BROWSER_VIEWPORT },
    activeSubagentId: mockBrowser.mode === "idle" ? null : "sub_browser_demo",
    steps: mockBrowser.steps.map((step) => ({ ...step })),
    pendingHandoff: mockBrowser.pendingHandoff ? { ...mockBrowser.pendingHandoff } : null,
    targetFps: interactive ? 30 : 15,
    tabs: [
      {
        id: "tab_active",
        url: mockBrowser.url,
        title: mockBrowser.title || "采购平台 — 订单中心",
        active: true,
      },
      {
        id: "tab_secondary",
        url: "https://github.com/aster",
        title: "GitHub · Aster",
        active: false,
      },
    ],
    updatedAt: Date.now(),
  };
}

function emitBrowserStatus(): void {
  emit("browser.status", browserSnapshot());
}

function pushBrowserStep(
  tool: string,
  summary: string,
  status: BrowserStepItem["status"],
): BrowserStepItem {
  const step: BrowserStepItem = {
    id: makeId("step"),
    index: ++mockBrowserStepIndex,
    tool,
    summary,
    status,
    startedAt: Date.now(),
    finishedAt: status === "running" || status === "waiting_human" ? null : Date.now(),
    ...(status === "done" ? { durationMs: 800 } : {}),
  };
  mockBrowser.steps.push(step);
  return step;
}

function settleRunningStep(status: "done" | "failed"): void {
  const index = mockBrowser.steps.findLastIndex(
    (step) => step.status === "running" || step.status === "waiting_human",
  );
  if (index >= 0) {
    const running = mockBrowser.steps[index]!;
    const finishedAt = Date.now();
    mockBrowser.steps[index] = {
      ...running,
      status,
      finishedAt,
      durationMs: finishedAt - running.startedAt,
    };
  }
}

export function mockBrowserStatus(): BrowserStatusSnapshot {
  return browserSnapshot();
}

export function mockBrowserScreenshot() {
  const data = toBase64Utf8(renderMockBrowserSvg(mockBrowser.mode, mockBrowser.url));
  return {
    mimeType: "image/svg+xml",
    data,
    url: mockBrowser.url,
    title: mockBrowser.title,
    width: MOCK_BROWSER_VIEWPORT.width,
    height: MOCK_BROWSER_VIEWPORT.height,
    capturedAt: Date.now(),
  };
}

/** /browser/stream 的单帧 payload（与 BrowserStreamFrame 同形）。 */
export function mockBrowserFrame() {
  const data = toBase64Utf8(renderMockBrowserSvg(mockBrowser.mode, mockBrowser.url));
  return {
    mimeType: "image/svg+xml",
    data,
    width: MOCK_BROWSER_VIEWPORT.width,
    height: MOCK_BROWSER_VIEWPORT.height,
    timestamp: Date.now(),
  };
}

let mockCursorStep = 0;
const MOCK_CURSOR_WAYPOINTS = [
  { x: 0.32, y: 0.24, clicking: false },
  { x: 0.68, y: 0.24, clicking: false },
  { x: 0.89, y: 0.24, clicking: true },
  { x: 0.22, y: 0.43, clicking: false },
] as const;

export function mockBrowserCursor() {
  if (!mockBrowser.connected || mockBrowser.mode !== "agent_running") {
    return { x: 0.5, y: 0.5, px: 640, py: 400, clicking: false, visible: false, timestamp: Date.now() };
  }
  const wp = MOCK_CURSOR_WAYPOINTS[mockCursorStep++ % MOCK_CURSOR_WAYPOINTS.length]!;
  return {
    x: wp.x,
    y: wp.y,
    px: Math.round(wp.x * MOCK_BROWSER_VIEWPORT.width),
    py: Math.round(wp.y * MOCK_BROWSER_VIEWPORT.height),
    clicking: wp.clicking,
    visible: true,
    timestamp: Date.now(),
  };
}

export function mockBrowserNavigate(action: "back" | "forward" | "reload"): BrowserStatusSnapshot {
  if (!mockBrowser.connected) {
    mockBrowser.connected = true;
    mockBrowser.running = true;
  }
  if (action === "back") {
    mockBrowser.url = "https://portal.example.com/orders";
    mockBrowser.title = "采购平台 — 订单中心";
  } else if (action === "forward") {
    mockBrowser.url = "https://portal.example.com/orders/verify";
    mockBrowser.title = "采购平台 — 订单校验";
  }
  emitBrowserStatus();
  return browserSnapshot();
}

export function mockBrowserTakeover(active: boolean): BrowserStatusSnapshot {
  if (!mockBrowser.connected) {
    mockBrowser.connected = true;
    mockBrowser.running = true;
  }
  mockBrowser.mode = active
    ? "human_takeover"
    : mockBrowser.pendingHandoff
      ? "awaiting_human"
      : mockBrowser.steps.some((step) => step.status === "running")
        ? "agent_running"
        : "idle";
  emitBrowserStatus();
  return browserSnapshot();
}

export function mockBrowserInputOk(): { ok: true } | { ok: false; status: number; code: string } {
  if (mockBrowser.mode !== "human_takeover" && mockBrowser.mode !== "awaiting_human") {
    return { ok: false, status: 409, code: "BROWSER_NOT_INTERACTIVE" };
  }
  return { ok: true };
}

export function mockBrowserReset(): { ok: true; status: BrowserStatusSnapshot } {
  mockBrowser = { ...freshMockBrowser(), connected: true, running: true };
  mockBrowserStepIndex = 0;
  emitBrowserStatus();
  return { ok: true, status: browserSnapshot() };
}

export function mockBrowserAbort(): { ok: true; status: BrowserStatusSnapshot } {
  if (mockBrowser.pendingHandoff) {
    const handoffId = mockBrowser.pendingHandoff.id;
    mockBrowser.pendingHandoff = null;
    emit("browser.handoff.resolved", { handoffId, action: "abort" });
  }
  settleRunningStep("failed");
  mockBrowser.mode = "idle";
  emitBrowserStatus();
  return { ok: true, status: browserSnapshot() };
}

export function mockBrowserClose(): { ok: true; status: BrowserStatusSnapshot } {
  const timerKey = "browser:demo";
  timers.get(timerKey)?.forEach((timer) => window.clearTimeout(timer));
  timers.delete(timerKey);
  if (mockBrowser.pendingHandoff) {
    const handoffId = mockBrowser.pendingHandoff.id;
    mockBrowser.pendingHandoff = null;
    emit("browser.handoff.resolved", { handoffId, action: "abort" });
  }
  settleRunningStep("done");
  mockBrowser.running = false;
  mockBrowser.connected = false;
  mockBrowser.mode = "idle";
  emitBrowserStatus();
  return { ok: true, status: browserSnapshot() };
}

export function mockResolveBrowserHandoff(
  handoffId: string,
  input: BrowserHandoffResolveInput,
):
  | { ok: true; handoff: BrowserHandoffView }
  | { ok: false; status: number; code: string; message: string } {
  const handoff = mockBrowser.pendingHandoff;
  if (!handoff || handoff.id !== handoffId || handoff.status !== "pending") {
    return { ok: false, status: 404, code: "HANDOFF_NOT_FOUND", message: "接管请求不存在或已结束" };
  }

  const resolved: BrowserHandoffView = {
    ...handoff,
    status: input.action === "abort" ? "aborted" : "resolved",
  };
  mockBrowser.pendingHandoff = null;
  emit("browser.handoff.resolved", { handoffId, action: input.action });

  if (input.action === "abort") {
    settleRunningStep("failed");
    mockBrowser.mode = "idle";
    emitBrowserStatus();
    return { ok: true, handoff: resolved };
  }

  // 继续执行：等待中的步骤恢复 running，随后模拟步骤完成并回到 idle。
  settleRunningStep("done");
  mockBrowser.mode = "agent_running";
  pushBrowserStep("agent", "已人工确认，子任务继续执行剩余步骤", "running");
  emitBrowserStatus();

  const timerKey = `browser:resume:${handoffId}`;
  timers.get(timerKey)?.forEach((timer) => window.clearTimeout(timer));
  const timer = window.setTimeout(() => {
    settleRunningStep("done");
    pushBrowserStep("done", "浏览器子任务完成", "done");
    mockBrowser.mode = "idle";
    mockBrowser.url = "https://github.com/notifications";
    mockBrowser.title = "Notifications · GitHub";
    emitBrowserStatus();
    timers.delete(timerKey);
  }, 4_000);
  timers.set(timerKey, [timer]);

  return { ok: true, handoff: resolved };
}

/* ------------------------- 演示触发 ------------------------- */

/** `$demo browser`：模拟一次完整的浏览器子任务（浏览 → 登录页 → 完成）。 */
export function mockTriggerBrowserDemo(): void {
  const timerKey = "browser:demo";
  timers.get(timerKey)?.forEach((timer) => window.clearTimeout(timer));

  const now = Date.now();
  mockBrowser = { ...freshMockBrowser(), connected: true, running: true, mode: "agent_running" };
  mockBrowser.url = "https://example.com";
  mockBrowser.title = "Example Domain";
  mockBrowserStepIndex = 0;
  mockBrowser.steps = [
    {
      id: makeId("step"),
      index: ++mockBrowserStepIndex,
      tool: "navigate",
      summary: "打开 https://example.com",
      status: "done",
      startedAt: now - 4_000,
      finishedAt: now - 3_000,
      durationMs: 1_000,
    },
    {
      id: makeId("step"),
      index: ++mockBrowserStepIndex,
      tool: "click",
      summary: "点击「Sign in」进入登录页",
      status: "running",
      startedAt: now - 1_500,
      finishedAt: null,
    },
  ];
  emitBrowserStatus();

  const t1 = window.setTimeout(() => {
    if (mockBrowser.mode !== "agent_running") return;
    settleRunningStep("done");
    pushBrowserStep("extract", "读取登录表单结构（2 个输入框 + 提交按钮）", "running");
    mockBrowser.url = "https://example.com/login";
    mockBrowser.title = "Example · 登录";
    emitBrowserStatus();
  }, 3_000);

  const t2 = window.setTimeout(() => {
    if (mockBrowser.mode !== "agent_running") return;
    settleRunningStep("done");
    pushBrowserStep("done", "浏览器子任务完成", "done");
    mockBrowser.mode = "idle";
    emitBrowserStatus();
    timers.delete(timerKey);
  }, 8_000);

  timers.set(timerKey, [t1, t2]);
}

/** `$demo handoff`：浏览器子任务进入 awaiting_human（滑块/扫码/验证码）。 */
export function mockTriggerHandoffDemo(
  kind: "captcha_interactive" | "qr_scan" | "verification_code" = "captcha_interactive",
): void {
  const timerKey = "browser:demo";
  timers.get(timerKey)?.forEach((timer) => window.clearTimeout(timer));

  if (!mockBrowser.connected || mockBrowser.mode === "idle") {
    mockBrowser = { ...freshMockBrowser(), connected: true, running: true };
    mockBrowser.url = "https://portal.example.com/login";
    mockBrowser.title = "Example Portal · 登录";
    mockBrowserStepIndex = 0;
    mockBrowser.steps = [
      {
        id: makeId("step"),
        index: ++mockBrowserStepIndex,
        tool: "navigate",
        summary: "打开 https://portal.example.com/login",
        status: "done",
        startedAt: Date.now() - 6_000,
        finishedAt: Date.now() - 5_000,
        durationMs: 1_000,
      },
    ];
  }

  settleRunningStep("done");
  const snapshotDataUrl = `data:image/svg+xml;base64,${toBase64Utf8(renderMockBrowserSvg("awaiting_human", mockBrowser.url))}`;
  const handoff: BrowserHandoffView = {
    id: makeId("handoff"),
    subagentId: "sub_browser_demo",
    kind,
    title:
      kind === "qr_scan"
        ? "请扫码完成登录"
        : kind === "verification_code"
          ? "需要输入短信验证码"
          : "请拖动滑块完成安全拼图校验",
    message:
      kind === "qr_scan"
        ? "请使用手机 App 扫描实时画面中的二维码完成登录，确认后点击继续。"
        : kind === "verification_code"
          ? "登录触发了二次验证，验证码已发送到你的手机，输入后子任务将继续执行。"
          : "已打开采购平台登录页并填入基础信息，请在下方实时画面中拖动滑块完成验证：",
    url: mockBrowser.url,
    ...(kind === "verification_code" ? { codeHint: "6 位数字，5 分钟内有效" } : {}),
    snapshotDataUrl,
    createdAt: new Date().toISOString(),
    status: "pending",
  };
  mockBrowser.pendingHandoff = handoff;
  mockBrowser.mode = "awaiting_human";
  pushBrowserStep("wait_human", handoff.title, "waiting_human");
  emit("browser.handoff.requested", { handoff });
  emitBrowserStatus();
}

/** `$demo secret`：触发一次真实安全盲注请求（多字段 + persist 可选）。 */
export function mockTriggerSecretInjectionDemo(): SecretInjectionRequestView {
  const now = Date.now();
  const request: SecretInjectionRequestView = {
    id: makeId("secinj"),
    purpose: "登录 GitHub 账号，用于抓取私有仓库的通知列表",
    targetDomains: ["github.com"],
    usage: "browser",
    fields: [
      { key: "username", label: "用户名", secret: false, placeholder: "GitHub 用户名" },
      { key: "password", label: "密码", secret: true, placeholder: "明文仅进入服务端加密保险箱" },
      { key: "totp", label: "二步验证码", secret: true, required: false, placeholder: "可选" },
    ],
    requestedBy: "browser_subagent",
    createdAt: new Date(now).toISOString(),
    expiresAt: now + 120_000,
    allowPersist: true,
  };
  mockPendingInjections.set(request.id, request);
  emit("secret.injection.requested", { request });
  return request;
}

/* ------------------------- 安全凭据 REST ------------------------- */

export function mockListSecrets(): { secrets: SavedSecretMetadata[] } {
  return { secrets: mockSavedSecrets.map((item) => ({ ...item })) };
}

export function mockRevokeSecret(
  secretId: string,
): { ok: true; id: string } | { ok: false; status: number; code: string; message: string } {
  const index = mockSavedSecrets.findIndex((item) => item.id === secretId);
  if (index === -1) {
    return { ok: false, status: 404, code: "SECRET_NOT_FOUND", message: "凭据不存在或已吊销" };
  }
  mockSavedSecrets.splice(index, 1);
  return { ok: true, id: secretId };
}

export function mockListPendingInjections(): { pending: SecretInjectionRequestView[] } {
  const now = Date.now();
  // 顺手清理已过期的请求，与真实服务端的到期语义一致。
  for (const [id, request] of mockPendingInjections) {
    if (request.expiresAt <= now) {
      mockPendingInjections.delete(id);
      emit("secret.injection.resolved", { requestId: id, status: "timeout" });
    }
  }
  return { pending: [...mockPendingInjections.values()].map((item) => ({ ...item })) };
}

export function mockSubmitSecretInjection(
  requestId: string,
  input: { values?: Record<string, string>; persist?: boolean },
):
  | { ok: true; secret: SavedSecretMetadata }
  | { ok: false; status: number; code: string; message: string } {
  const request = mockPendingInjections.get(requestId);
  if (!request) {
    return {
      ok: false,
      status: 404,
      code: "SECRET_INJECTION_NOT_FOUND",
      message: "凭据请求不存在或已结束",
    };
  }
  const values = input.values ?? {};
  for (const field of request.fields) {
    if (field.required !== false && (values[field.key] ?? "").trim() === "") {
      return {
        ok: false,
        status: 400,
        code: "SECRET_INJECTION_INVALID",
        message: `缺少必填字段「${field.label}」`,
      };
    }
  }

  const now = new Date().toISOString();
  const secret: SavedSecretMetadata = {
    id: makeId("secret"),
    purpose: request.purpose,
    targetDomains: [...request.targetDomains],
    usage: request.usage,
    fieldKeys: request.fields.map((field) => field.key),
    persisted: input.persist === true && request.allowPersist,
    createdAt: now,
    lastUsedAt: null,
  };
  if (secret.persisted) mockSavedSecrets.push(secret);

  mockPendingInjections.delete(requestId);
  emit("secret.injection.resolved", { requestId, status: "submitted" });
  return { ok: true, secret };
}

export function mockCancelSecretInjection(
  requestId: string,
  reason: SecretInjectionCancelReason = "cancelled",
): { ok: true } | { ok: false; status: number; code: string; message: string } {
  const request = mockPendingInjections.get(requestId);
  if (!request) {
    return {
      ok: false,
      status: 404,
      code: "SECRET_INJECTION_NOT_FOUND",
      message: "凭据请求不存在或已结束",
    };
  }
  mockPendingInjections.delete(requestId);
  emit("secret.injection.resolved", { requestId, status: reason });
  return { ok: true };
}

/* ------------------------------------------------------------------ */
/* 多厂商模型配置（providers / presets / routing / test / refresh）      */
/* ------------------------------------------------------------------ */

const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]{0,23}$/;

type MockFailure = { ok: false; status: number; code: string; message: string };

function fail(status: number, code: string, message: string): MockFailure {
  return { ok: false, status, code, message };
}

function findProvider(id: string): ProviderRecordView | undefined {
  return state.providers.find((item) => item.id === id);
}

function cloneProvider(provider: ProviderRecordView): ProviderRecordView {
  return {
    ...provider,
    apiBaseUrls: provider.apiBaseUrls ? { ...provider.apiBaseUrls } : undefined,
    catalog: provider.catalog ? { ...provider.catalog } : undefined,
    models: provider.models.map((model) => ({ ...model })),
  };
}

function cloneRouting(routing: ModelRoutingConfig): ModelRoutingConfig {
  return {
    chat: {
      primary: { ...routing.chat.primary },
      fallbacks: routing.chat.fallbacks.map((ref) => ({ ...ref })),
    },
    subagent: routing.subagent ? { ...routing.subagent } : null,
    dreaming: routing.dreaming ? { ...routing.dreaming } : null,
    compaction: routing.compaction ? { ...routing.compaction } : null,
  };
}

function emitProvidersChanged(action: ProvidersChangedAction, providerId: string): void {
  emit("providers.changed", { action, providerId });
}

function authViewFromInput(auth: ProviderAuthInput): ProviderAuthView {
  if (auth.type === "none") return { type: "none", hasCredential: true };
  if ("envVar" in auth) {
    return { type: "api_key", mode: "env", envVar: auth.envVar, hasCredential: true };
  }
  const key = auth.apiKey;
  return {
    type: "api_key",
    mode: "stored",
    hasCredential: true,
    hint: key.length > 7 ? `${key.slice(0, 3)}···${key.slice(-4)}` : `${key.slice(0, 1)}···`,
  };
}

function validBaseUrl(value: unknown): value is string {
  return typeof value === "string" && /^https?:\/\/\S+$/.test(value.trim());
}

export function mockProviderPresets(): { presets: ProviderPreset[] } {
  return {
    presets: MOCK_PROVIDER_PRESETS.map((preset) => ({
      ...preset,
      supportedApis: [...preset.supportedApis],
      defaultModels: preset.defaultModels.map((model) => ({ ...model })),
    })),
  };
}

export function mockListProviders(): { items: ProviderRecordView[] } {
  return { items: state.providers.map(cloneProvider) };
}

export function mockCreateProvider(
  input: ProviderCreateInput,
): { ok: true; provider: ProviderRecordView } | MockFailure {
  if (!input || typeof input.id !== "string" || !PROVIDER_ID_PATTERN.test(input.id)) {
    return fail(400, "INVALID_PROVIDER_CONFIG", "厂商 ID 不合法（小写字母/数字/短横线，不超过 24 字符）");
  }
  if (findProvider(input.id)) {
    return fail(409, "PROVIDER_ID_CONFLICT", `厂商 ID「${input.id}」已被占用`);
  }
  if (!validBaseUrl(input.baseUrl)) {
    return fail(400, "INVALID_BASE_URL", "Base URL 必须是合法的 http(s) 地址");
  }
  if (!input.auth || (input.auth.type !== "none" && input.auth.type !== "api_key")) {
    return fail(400, "INVALID_PROVIDER_CONFIG", "认证方式不合法");
  }
  if (
    input.auth.type === "api_key" &&
    "apiKey" in input.auth &&
    input.auth.apiKey.trim() === ""
  ) {
    return fail(400, "INVALID_PROVIDER_CONFIG", "API Key 不能为空");
  }

  const provider: ProviderRecordView = {
    id: input.id,
    presetId: input.presetId ?? null,
    label: input.label?.trim() || input.id,
    source: "dynamic",
    enabled: input.enabled ?? true,
    baseUrl: input.baseUrl.trim(),
    apiBaseUrls: input.apiBaseUrls ? { ...input.apiBaseUrls } : undefined,
    defaultApi: input.defaultApi ?? "openai-completions",
    auth: authViewFromInput(input.auth),
    catalog: input.catalog ? { ...input.catalog } : undefined,
    models: (input.models ?? []).map((model) => ({ ...model })),
    updatedAt: new Date().toISOString(),
  };
  state.providers.push(provider);
  persist();
  emitProvidersChanged("created", provider.id);
  return { ok: true, provider: cloneProvider(provider) };
}

export function mockUpdateProvider(
  id: string,
  patch: ProviderUpdateInput,
): { ok: true; provider: ProviderRecordView } | MockFailure {
  const provider = findProvider(id);
  if (!provider) return fail(404, "PROVIDER_NOT_FOUND", "厂商不存在");
  if (provider.source === "env") {
    return fail(409, "PROVIDER_READONLY", "该厂商由环境变量配置，为只读");
  }
  if (patch.baseUrl !== undefined && !validBaseUrl(patch.baseUrl)) {
    return fail(400, "INVALID_BASE_URL", "Base URL 必须是合法的 http(s) 地址");
  }

  if (patch.label !== undefined) provider.label = patch.label.trim() || provider.label;
  if (patch.baseUrl !== undefined) provider.baseUrl = patch.baseUrl.trim();
  if (patch.defaultApi !== undefined) provider.defaultApi = patch.defaultApi;
  if (patch.enabled !== undefined) provider.enabled = patch.enabled;
  if (patch.presetId !== undefined) provider.presetId = patch.presetId;
  if (patch.apiBaseUrls !== undefined) {
    provider.apiBaseUrls = { ...patch.apiBaseUrls };
  }
  if (patch.catalog !== undefined) {
    provider.catalog = patch.catalog ? { ...patch.catalog } : undefined;
  }
  if (patch.models !== undefined) {
    provider.models = patch.models.map((model) => ({ ...model }));
  }
  if (patch.auth !== undefined) {
    provider.auth = authViewFromInput(patch.auth);
  }
  provider.updatedAt = new Date().toISOString();
  persist();
  emitProvidersChanged("updated", provider.id);
  return { ok: true, provider: cloneProvider(provider) };
}

function routingRefs(routing: ModelRoutingConfig): ProviderModelRef[] {
  const refs: ProviderModelRef[] = [routing.chat.primary, ...routing.chat.fallbacks];
  for (const ref of [routing.subagent, routing.dreaming, routing.compaction]) {
    if (ref) refs.push(ref);
  }
  return refs;
}

export function mockDeleteProvider(id: string): { ok: true } | MockFailure {
  const provider = findProvider(id);
  if (!provider) return fail(404, "PROVIDER_NOT_FOUND", "厂商不存在");
  if (provider.source === "env") {
    return fail(409, "PROVIDER_READONLY", "该厂商由环境变量配置，为只读");
  }
  if (routingRefs(state.routing).some((ref) => ref.provider === id)) {
    return fail(409, "PROVIDER_IN_USE", "该厂商正被模型路由引用，请先调整路由");
  }
  state.providers = state.providers.filter((item) => item.id !== id);
  persist();
  emitProvidersChanged("deleted", id);
  return { ok: true };
}

function mockDiscoveredModels(api: SupportedApi, baseUrl: string): DynamicModelEntry[] {
  const lower = baseUrl.toLowerCase();
  if (api === "openai-responses") {
    return [
      { id: "gpt-5.4", name: "GPT-5.4", api, contextWindow: 400_000, maxTokens: 128_000, reasoning: true },
      { id: "gpt-5.4-mini", name: "GPT-5.4 mini", api, contextWindow: 400_000, maxTokens: 128_000 },
      { id: "o3-mini", name: "o3-mini", api, contextWindow: 200_000, maxTokens: 100_000, reasoning: true },
    ];
  }
  if (api === "anthropic-messages") {
    return [
      { id: "claude-opus-4-6", name: "Claude Opus 4.6", api, contextWindow: 200_000, maxTokens: 64_000, reasoning: true },
      { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", api, contextWindow: 200_000, maxTokens: 64_000 },
      { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", api, contextWindow: 200_000, maxTokens: 16_000 },
    ];
  }
  if (api === "google-generative-ai") {
    return [
      { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", api, contextWindow: 1_048_576, maxTokens: 65_536, reasoning: true },
      { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", api, contextWindow: 1_048_576, maxTokens: 65_536 },
      { id: "gemini-2.5-flash-lite", name: "Gemini 2.5 Flash-Lite", api, contextWindow: 1_048_576, maxTokens: 65_536 },
    ];
  }
  if (lower.includes("11434") || lower.includes("ollama")) {
    return [
      { id: "qwen3-8b", name: "Qwen3 8B", api, contextWindow: 32_768, maxTokens: 8_192 },
      { id: "llama3.1-8b", name: "Llama 3.1 8B", api, contextWindow: 131_072, maxTokens: 8_192 },
      { id: "deepseek-r1:8b", name: "DeepSeek R1 8B", api, contextWindow: 65_536, maxTokens: 8_192, reasoning: true },
    ];
  }
  if (lower.includes("deepseek")) {
    return [
      { id: "deepseek-chat", name: "DeepSeek V3", api, contextWindow: 128_000, maxTokens: 8_192 },
      { id: "deepseek-reasoner", name: "DeepSeek R1", api, contextWindow: 128_000, maxTokens: 8_192, reasoning: true },
    ];
  }
  return [
    { id: "gpt-4o", name: "GPT-4o", api, contextWindow: 128_000, maxTokens: 16_384 },
    { id: "gpt-4o-mini", name: "GPT-4o mini", api, contextWindow: 128_000, maxTokens: 16_384 },
    { id: "deepseek-chat", name: "DeepSeek V3", api, contextWindow: 128_000, maxTokens: 8_192 },
    { id: "qwen3-32b", name: "Qwen3 32B", api, contextWindow: 131_072, maxTokens: 16_384 },
  ];
}

/** Dry-run 测试：不校验凭据真伪，校验 baseUrl 形态并返回模拟自动识别出的完整模型列表。 */
export function mockTestProviderDraft(input: ProviderTestInput): ProviderTestResult {
  if (!input || !validBaseUrl(input.baseUrl)) {
    return {
      ok: false,
      latencyMs: 4,
      errorCode: "INVALID_BASE_URL",
      message: "Base URL 必须是合法的 http(s) 地址",
    };
  }
  if (input.auth?.type === "api_key" && "apiKey" in input.auth && input.auth.apiKey.trim() === "") {
    return {
      ok: false,
      latencyMs: 4,
      errorCode: "INVALID_PROVIDER_CONFIG",
      message: "API Key 不能为空",
    };
  }
  const models = mockDiscoveredModels(input.defaultApi ?? "openai-completions", input.baseUrl);
  return {
    ok: true,
    latencyMs: 84,
    discoveredModels: models.length,
    sampleModels: models.slice(0, 5).map((model) => model.id),
    models,
  };
}

export function mockTestSavedProvider(
  id: string,
): { ok: true; result: ProviderTestResult } | MockFailure {
  const provider = findProvider(id);
  if (!provider) return fail(404, "PROVIDER_NOT_FOUND", "厂商不存在");
  if (provider.auth.type === "api_key" && !provider.auth.hasCredential) {
    return {
      ok: true,
      result: {
        ok: false,
        latencyMs: 5,
        errorCode: "PROVIDER_TEST_FAILED",
        message:
          provider.auth.mode === "env"
            ? `环境变量 ${provider.auth.envVar} 未设置`
            : "未保存凭据",
      },
    };
  }
  const models: DynamicModelEntry[] =
    provider.models.length > 0
      ? provider.models.map((model) => ({
          id: model.id,
          ...(model.name ? { name: model.name } : {}),
          api: model.api,
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
          ...(model.reasoning !== undefined ? { reasoning: model.reasoning } : {}),
          ...(model.input !== undefined ? { input: [...model.input] } : {}),
        }))
      : mockDiscoveredModels(provider.defaultApi, provider.baseUrl);
  return {
    ok: true,
    result: {
      ok: true,
      latencyMs: 76,
      discoveredModels: models.length,
      sampleModels: models.slice(0, 5).map((model) => model.id),
      models,
    },
  };
}

const REFRESH_CANDIDATES: ConfiguredModel[] = [
  {
    id: "llama3.2-3b",
    name: "Llama 3.2 3B",
    api: "openai-completions",
    contextWindow: 131_072,
    maxTokens: 8_192,
    origin: "catalog",
  },
  {
    id: "mistral-7b",
    name: "Mistral 7B",
    api: "openai-completions",
    contextWindow: 32_768,
    maxTokens: 8_192,
    origin: "catalog",
  },
  {
    id: "qwen3-4b",
    name: "Qwen3 4B",
    api: "openai-completions",
    contextWindow: 32_768,
    maxTokens: 8_192,
    origin: "catalog",
  },
];

export function mockRefreshProviderModels(
  id: string,
): { ok: true; provider: ProviderRecordView; added: number; skipped: number } | MockFailure {
  const provider = findProvider(id);
  if (!provider) return fail(404, "PROVIDER_NOT_FOUND", "厂商不存在");
  if (provider.source === "env") {
    return fail(409, "PROVIDER_READONLY", "该厂商由环境变量配置，为只读");
  }

  // 每次刷新从远端目录发现一个新模型；已有的记为 skipped。
  const missing = REFRESH_CANDIDATES.filter(
    (candidate) => !provider.models.some((model) => model.id === candidate.id),
  );
  const skipped = REFRESH_CANDIDATES.length - missing.length;
  let added = 0;
  if (missing.length > 0) {
    provider.models.push({ ...missing[0]! });
    added = 1;
  }
  provider.updatedAt = new Date().toISOString();
  persist();
  emitProvidersChanged("refreshed", provider.id);
  return { ok: true, provider: cloneProvider(provider), added, skipped };
}

/* ------------------------------------------------------------------ */
/* 角色路由                                                            */
/* ------------------------------------------------------------------ */

function resolveRouting(
  routing: ModelRoutingConfig,
): Record<ModelRole, ProviderModelRef> {
  return {
    chat: routing.chat.primary,
    subagent: routing.subagent ?? routing.chat.primary,
    dreaming: routing.dreaming ?? routing.chat.primary,
    compaction: routing.compaction ?? routing.chat.primary,
  };
}

function findConfiguredModel(ref: ProviderModelRef): ConfiguredModel | undefined {
  const provider = findProvider(ref.provider);
  if (!provider || !provider.enabled) return undefined;
  return provider.models.find((model) => model.id === ref.modelId);
}

export function mockGetModelRouting(): ModelRoutingUpdate {
  return {
    routing: cloneRouting(state.routing),
    resolved: resolveRouting(state.routing),
  };
}

export function mockSetRouting(
  input: ModelRoutingConfig,
): { ok: true; update: ModelRoutingUpdate; effective: "immediate" | "next_request" } | MockFailure {
  if (
    !input?.chat?.primary ||
    typeof input.chat.primary.provider !== "string" ||
    !Array.isArray(input.chat.fallbacks)
  ) {
    return fail(400, "INVALID_PROVIDER_CONFIG", "路由配置不合法：缺少主对话模型");
  }
  for (const ref of routingRefs(input)) {
    const model = findConfiguredModel(ref);
    if (!model) {
      return fail(
        404,
        "MODEL_NOT_FOUND",
        `模型不存在或所属厂商已停用：${ref.provider}/${ref.modelId}`,
      );
    }
  }
  // 与后端 registry.setRouting 一致：每个 fallback 的 contextWindow 必须 >=
  // chat.primary 的 contextWindow，违反 → 422 FALLBACK_CONTEXT_TOO_SMALL。
  const primaryModel = findConfiguredModel(input.chat.primary)!;
  for (const ref of input.chat.fallbacks) {
    const model = findConfiguredModel(ref)!;
    if (model.contextWindow < primaryModel.contextWindow) {
      return fail(
        422,
        "FALLBACK_CONTEXT_TOO_SMALL",
        `备选模型 ${ref.provider}/${ref.modelId} 的上下文窗口（${model.contextWindow}）小于主模型（${primaryModel.contextWindow}），无法作为降级兜底`,
      );
    }
  }

  state.routing = cloneRouting(input);
  state.modelVersion += 1;
  persist();
  const models = mockModels();
  emit("model.changed", { current: models.current, version: state.modelVersion });
  return {
    ok: true,
    update: { routing: cloneRouting(input), resolved: resolveRouting(input) },
    effective: hasActiveRequest() ? "next_request" : "immediate",
  };
}

/* ------------------------------------------------------------------ */
/* 评测捕获（Bad Case / Golden）                                         */
/* ------------------------------------------------------------------ */

const MOCK_EVAL_TAGS = new Set([
  "forgot_memory",
  "wrong_tool",
  "too_verbose",
  "too_eager",
  "looping",
  "hallucinated",
  "missed_approval",
  "lost_after_compaction",
  "slow_or_expensive",
  "great_answer",
  "other",
]);

export function mockListEvalCaptures(
  filter: { verdict?: EvalVerdict; tag?: string } = {},
): { items: EvalCaptureRecord[] } {
  const items = state.evalCaptures
    .filter((item) => filter.verdict === undefined || item.verdict === filter.verdict)
    .filter((item) => filter.tag === undefined
      || (item.tags ?? []).includes(filter.tag as EvalFeedbackTag))
    // 与服务端一致：最新在前。
    .sort((a, b) => b.capturedAt.localeCompare(a.capturedAt));
  return { items };
}

export function mockCreateEvalCapture(
  input: EvalCaptureInput,
): { ok: true; capture: EvalCaptureRecord } | MockFailure {
  if (input?.verdict !== "bad" && input?.verdict !== "good") {
    return fail(400, "INVALID_REQUEST", "verdict must be bad or good");
  }
  const tags = input.tags ?? [];
  if (tags.some((tag) => !MOCK_EVAL_TAGS.has(tag))) {
    return fail(400, "INVALID_REQUEST", "tags must be known feedback tags");
  }
  const capture: EvalCaptureRecord = {
    ...input,
    ...(tags.length > 0 ? { tags } : {}),
    id: `cap_${crypto.randomUUID().replace(/-/g, "")}`,
    capturedAt: new Date().toISOString(),
  };
  state.evalCaptures = [...state.evalCaptures, capture];
  persist();
  return { ok: true, capture };
}

export function mockDeleteEvalCapture(id: string): { ok: true } | MockFailure {
  const before = state.evalCaptures.length;
  state.evalCaptures = state.evalCaptures.filter((item) => item.id !== id);
  if (state.evalCaptures.length === before) {
    return fail(404, "CAPTURE_NOT_FOUND", "没有找到该捕获");
  }
  persist();
  return { ok: true };
}

/* ------------------ 回复风格设置 ------------------ */

const MOCK_STYLE_PRESETS: readonly ReplyStylePresetInfo[] = [
  { id: "crisp", label: "利落", summary: "锋利干练：短问一两句落结论，零 AI 客套" },
  { id: "minimal", label: "极简", summary: "电报风：1–3 行封顶，纯信息密度" },
  { id: "neutral", label: "平实", summary: "冷静专业：等比例简洁，无调侃" },
  { id: "detailed", label: "详尽", summary: "深度解析：结构清晰，带推理与示例" },
];

const MOCK_STYLE_IDS = new Set(MOCK_STYLE_PRESETS.map((preset) => preset.id));

function sanitizeReplyStyle(
  value: unknown,
): MockState["replyStyle"] | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as { preset?: unknown; customInstructions?: unknown; updatedAt?: unknown };
  if (typeof record.preset !== "string" || !MOCK_STYLE_IDS.has(record.preset as ReplyStylePreset)) {
    return null;
  }
  return {
    preset: record.preset as ReplyStylePreset,
    customInstructions: typeof record.customInstructions === "string"
      ? record.customInstructions
      : "",
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : null,
  };
}

function stylePayload(): ReplyStyleResponse {
  return {
    ...state.replyStyle,
    presets: [...MOCK_STYLE_PRESETS],
  };
}

export function mockGetReplyStyle(): ReplyStyleResponse {
  return stylePayload();
}

export function mockUpdateReplyStyle(input: {
  preset?: unknown;
  customInstructions?: unknown;
}): { ok: true; body: ReplyStyleResponse } | MockFailure {
  if (typeof input.preset !== "string" || !MOCK_STYLE_IDS.has(input.preset as ReplyStylePreset)) {
    return fail(400, "INVALID_REQUEST", "preset must be one of crisp, minimal, neutral, detailed");
  }
  if (input.customInstructions !== undefined
    && (typeof input.customInstructions !== "string"
      || input.customInstructions.length > 600)) {
    return fail(400, "INVALID_REQUEST", "customInstructions must be a string of at most 600 chars");
  }
  state.replyStyle = {
    preset: input.preset as ReplyStylePreset,
    customInstructions: typeof input.customInstructions === "string" ? input.customInstructions : "",
    updatedAt: new Date().toISOString(),
  };
  persist();
  return { ok: true, body: stylePayload() };
}

export { MOCK_FALLBACK, MOCK_PRIMARY };
