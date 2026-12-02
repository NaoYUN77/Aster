import { getApiConfig, notifyUnauthorized } from "./client";
import {
  ApiError,
  ERROR_CODE_TEXT,
  errorBodyOf,
  statusError,
  toApiError,
} from "./errors";
import type { SelectableModel } from "./types";

/**
 * 多厂商模型配置 API（与 src/model-config/types.ts 锁定的共享契约同形）。
 *
 * - GET    /api/v1/provider-presets                 -> {presets: ProviderPreset[]}
 * - GET    /api/v1/providers                        -> {items: ProviderRecordView[]}
 * - POST   /api/v1/providers                        -> 201 {provider}
 * - PATCH  /api/v1/providers/{id}                   -> {provider}
 * - DELETE /api/v1/providers/{id}                   -> 204
 * - POST   /api/v1/providers/test                   -> ProviderTestResult（dry-run，不落库）
 * - POST   /api/v1/providers/{id}/test              -> ProviderTestResult（用已存凭据）
 * - POST   /api/v1/providers/{id}/models/refresh    -> {provider, added, skipped}
 * - GET    /api/v1/model-routing                    -> {routing, resolved}
 * - PUT    /api/v1/model-routing                    -> {routing, resolved, effective}
 *
 * 该契约尚未进入 OpenAPI schema（schema.d.ts 由 yaml 重新生成），
 * 因此与 connectors/mcp 一样走轻量 fetch 封装；X-Aster-Client 头保持一致。
 */

/* ------------------------------------------------------------------ */
/* 共享契约类型（镜像 src/model-config/types.ts）                        */
/* ------------------------------------------------------------------ */

export type SupportedApi =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generative-ai";

export type ProviderAuthInput =
  | { type: "api_key"; apiKey: string }
  | { type: "api_key"; envVar: string }
  | { type: "none" };

export type ProviderAuthView =
  | { type: "api_key"; mode: "stored"; hasCredential: true; hint: string }
  | { type: "api_key"; mode: "env"; envVar: string; hasCredential: boolean }
  | { type: "none"; hasCredential: true };

export type ModelModality = "text" | "image";

export type ModelCost = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

export type ConfiguredModel = {
  id: string;
  name?: string;
  api: SupportedApi;
  contextWindow: number;
  maxTokens: number;
  reasoning?: boolean;
  input?: ModelModality[];
  cost?: ModelCost;
  compat?: Record<string, unknown>;
  /** Source: preset built-in / catalog remote fetch / manual user entry */
  origin?: "preset" | "catalog" | "manual";
};

export type ProviderPreset = {
  presetId: string;
  label: string;
  category: "official" | "gateway" | "local";
  defaultApi: SupportedApi;
  supportedApis: SupportedApi[];
  defaultBaseUrl: string;
  defaultAuthType: "api_key" | "none";
  supportsCatalogFetch: boolean;
  defaultCatalogPath?: string;
  defaultModels: ConfiguredModel[];
};

export type ProviderRecordView = {
  id: string; // /^[a-z][a-z0-9-]{0,23}$/
  presetId: string | null;
  label: string;
  source: "env" | "dynamic";
  enabled: boolean;
  baseUrl: string;
  apiBaseUrls?: Partial<Record<SupportedApi, string>>;
  defaultApi: SupportedApi;
  auth: ProviderAuthView;
  catalog?: { path: string; timeoutMs?: number };
  models: ConfiguredModel[];
  updatedAt: string;
};

export type ProviderModelRef = { provider: string; modelId: string };

/** 契约里的名字是 `ModelRef`；为与 api/types.ts 的 ModelEntry 区分，同时导出别名。 */
export type ModelRef = ProviderModelRef;

export type ModelRole = "chat" | "subagent" | "dreaming" | "compaction";

export type ModelRoutingConfig = {
  chat: {
    primary: ProviderModelRef;
    fallbacks: ProviderModelRef[];
  };
  /** null 表示继承 chat.primary */
  subagent: ProviderModelRef | null;
  dreaming: ProviderModelRef | null;
  compaction: ProviderModelRef | null;
};

export type ModelConfigErrorCode =
  | "PROVIDER_NOT_FOUND"
  | "PROVIDER_ID_CONFLICT"
  | "PROVIDER_READONLY"
  | "PROVIDER_IN_USE"
  | "INVALID_BASE_URL"
  | "INVALID_PROVIDER_CONFIG"
  | "MODEL_NOT_FOUND"
  | "FALLBACK_CONTEXT_TOO_SMALL";

export type ProviderCreateInput = {
  id: string;
  presetId?: string | null;
  label?: string;
  baseUrl: string;
  apiBaseUrls?: Partial<Record<SupportedApi, string>>;
  defaultApi?: SupportedApi;
  auth: ProviderAuthInput;
  enabled?: boolean;
  catalog?: { path: string; timeoutMs?: number };
  models?: ConfiguredModel[];
};

export type ProviderUpdateInput = Partial<Omit<ProviderCreateInput, "id">>;

/** Dry-run 连通性探测（不落库）。 */
export type ProviderTestInput = {
  baseUrl: string;
  defaultApi: SupportedApi;
  auth: ProviderAuthInput;
  testModelId?: string;
  catalogPath?: string;
};

export type DynamicModelEntry = {
  id: string;
  name?: string;
  api: SupportedApi;
  contextWindow: number;
  maxTokens: number;
  reasoning?: boolean;
  input?: ModelModality[];
};

export type ProviderTestResult = {
  ok: boolean;
  latencyMs: number;
  discoveredModels?: number;
  sampleModels?: string[];
  models?: DynamicModelEntry[];
  errorCode?: string;
  message?: string;
};

export type ProvidersChangedAction = "created" | "updated" | "deleted" | "refreshed";

export type ProvidersChangedEvent = {
  action: ProvidersChangedAction;
  providerId: string;
};

export type ModelRoutingUpdate = {
  routing: ModelRoutingConfig;
  resolved: Record<ModelRole, ProviderModelRef>;
};

export type ModelRoutingSaveResult = ModelRoutingUpdate & {
  effective?: "immediate" | "next_request";
};

/**
 * `GET /api/v1/models` 的 selectable 条目在已生成 schema 之上新增的可选字段。
 * `supplier`/`family` 放宽为 string：动态厂商模型携带 `"other"`。
 */
export type ProviderAwareSelectable = Omit<SelectableModel, "supplier" | "family"> & {
  supplier: string;
  family: string;
  providerLabel?: string;
  origin?: "env" | "dynamic";
};

/* ------------------------------------------------------------------ */
/* Query key 约定（与 connectors/mcp 一致：root + baseUrl）              */
/* ------------------------------------------------------------------ */

export const PROVIDERS_QUERY_ROOT = "providers";
export const PROVIDER_PRESETS_QUERY_ROOT = "provider-presets";
export const MODEL_ROUTING_QUERY_ROOT = "model-routing";

export function providersQueryKey(baseUrl: string) {
  return [PROVIDERS_QUERY_ROOT, baseUrl] as const;
}

export function providerPresetsQueryKey(baseUrl: string) {
  return [PROVIDER_PRESETS_QUERY_ROOT, baseUrl] as const;
}

export function modelRoutingQueryKey(baseUrl: string) {
  return [MODEL_ROUTING_QUERY_ROOT, baseUrl] as const;
}

/* ------------------------------------------------------------------ */
/* 轻量 fetch 封装（与 mcp.ts 同模式）                                    */
/* ------------------------------------------------------------------ */

function apiUrl(path: string): string {
  const base = getApiConfig().baseUrl.replace(/\/+$/, "");
  return `${base}${path}`;
}

function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(ms);
  }
  const controller = new AbortController();
  window.setTimeout(() => controller.abort(), ms);
  return controller.signal;
}

async function providerFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (!headers.has("X-Aster-Client")) headers.set("X-Aster-Client", "web");
  if (init.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  let response: Response;
  try {
    response = await fetch(apiUrl(path), {
      ...init,
      headers,
      cache: "no-store",
      signal: timeoutSignal(20_000),
    });
  } catch (error) {
    throw toApiError(error);
  }

  if (response.status === 204) return undefined as T;

  const text = await response.text();
  let parsed: unknown = null;
  if (text.trim() !== "") {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  if (response.ok) {
    return parsed as T;
  }

  if (response.status === 401) {
    notifyUnauthorized();
  }

  const body = errorBodyOf(parsed);
  if (body) {
    throw new ApiError(body.code, body.message, response.status);
  }
  throw statusError(response.status);
}

/* ------------------------------------------------------------------ */
/* Presets                                                            */
/* ------------------------------------------------------------------ */

export async function listProviderPresets(): Promise<{ presets: ProviderPreset[] }> {
  const data = await providerFetch<{ presets?: ProviderPreset[] }>(
    "/api/v1/provider-presets",
  );
  return { presets: Array.isArray(data?.presets) ? data.presets : [] };
}

/* ------------------------------------------------------------------ */
/* Providers                                                          */
/* ------------------------------------------------------------------ */

export async function listProviders(): Promise<{ items: ProviderRecordView[] }> {
  const data = await providerFetch<{ items?: ProviderRecordView[] }>(
    "/api/v1/providers",
  );
  return { items: Array.isArray(data?.items) ? data.items : [] };
}

export async function createProvider(
  input: ProviderCreateInput,
): Promise<{ provider: ProviderRecordView }> {
  return providerFetch<{ provider: ProviderRecordView }>("/api/v1/providers", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function updateProvider(
  id: string,
  patch: ProviderUpdateInput,
): Promise<{ provider: ProviderRecordView }> {
  return providerFetch<{ provider: ProviderRecordView }>(
    `/api/v1/providers/${encodeURIComponent(id)}`,
    { method: "PATCH", body: JSON.stringify(patch) },
  );
}

export async function deleteProvider(id: string): Promise<void> {
  await providerFetch<undefined>(`/api/v1/providers/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

/** Dry-run 连通性探测：不落库，用于保存前自检。 */
export async function testProviderDraft(
  input: ProviderTestInput,
): Promise<ProviderTestResult> {
  return providerFetch<ProviderTestResult>("/api/v1/providers/test", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

/** 已保存厂商的连通性探测（使用服务端保存的凭据）。 */
export async function testSavedProvider(
  id: string,
  modelId?: string,
): Promise<ProviderTestResult> {
  return providerFetch<ProviderTestResult>(
    `/api/v1/providers/${encodeURIComponent(id)}/test`,
    {
      method: "POST",
      body: JSON.stringify(modelId ? { modelId } : {}),
    },
  );
}

export async function refreshProviderModels(
  id: string,
): Promise<{ provider: ProviderRecordView; added: number; skipped: number }> {
  return providerFetch<{
    provider: ProviderRecordView;
    added: number;
    skipped: number;
  }>(`/api/v1/providers/${encodeURIComponent(id)}/models/refresh`, {
    method: "POST",
  });
}

/* ------------------------------------------------------------------ */
/* Model routing                                                      */
/* ------------------------------------------------------------------ */

export async function getModelRouting(): Promise<ModelRoutingUpdate> {
  return providerFetch<ModelRoutingUpdate>("/api/v1/model-routing");
}

export async function updateModelRouting(
  routing: ModelRoutingConfig,
): Promise<ModelRoutingSaveResult> {
  return providerFetch<ModelRoutingSaveResult>("/api/v1/model-routing", {
    method: "PUT",
    body: JSON.stringify(routing),
  });
}

/* ------------------------------------------------------------------ */
/* 错误文案                                                           */
/* ------------------------------------------------------------------ */

const PROVIDER_ERROR_TEXT: Record<string, string> = {
  PROVIDER_NOT_FOUND: "厂商不存在或已被删除",
  PROVIDER_ID_CONFLICT: "该厂商 ID 已被占用，请换一个",
  PROVIDER_READONLY: "该厂商由环境变量配置，为只读，不可修改",
  PROVIDER_IN_USE: "该厂商正被模型路由引用，请先调整路由再删除",
  INVALID_BASE_URL: "Base URL 不合法，请输入 http(s) 地址",
  INVALID_PROVIDER_CONFIG: "厂商配置不合法，请检查必填项",
  MODEL_NOT_FOUND: "模型不存在，请刷新模型列表",
  FALLBACK_CONTEXT_TOO_SMALL: "备选模型的上下文窗口过小，无法作为降级兜底",
  PROVIDER_TEST_FAILED: "连通性测试失败，请检查地址与凭据",
};

/** 厂商配置相关错误的展示文案：优先本表，其次全局错误码表与后端 message。 */
export function providerErrorText(
  code: string | null | undefined,
  fallback?: string | null,
): string {
  if (code && PROVIDER_ERROR_TEXT[code]) return PROVIDER_ERROR_TEXT[code];
  if (code && ERROR_CODE_TEXT[code]) return ERROR_CODE_TEXT[code];
  const serverMessage = fallback?.trim() ?? "";
  if (serverMessage !== "") return serverMessage;
  return "操作失败，请重试";
}
