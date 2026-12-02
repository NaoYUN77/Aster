import type { Api, Model } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";

/**
 * Shared contract for the multi-vendor model configuration feature.
 * All backend (WS-1/WS-2) and frontend (WS-3) work packages import from this file.
 */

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
  presetId: string; // e.g. "openai" | "anthropic" | "google" | "deepseek" | "openrouter" | "ollama" | "custom-openai" | "custom-anthropic"
  label: string;
  category: "official" | "gateway" | "local";
  defaultApi: SupportedApi;
  supportedApis: SupportedApi[];
  defaultBaseUrl: string;
  defaultAuthType: "api_key" | "none";
  supportsCatalogFetch: boolean;
  defaultCatalogPath?: string; // e.g. "/models"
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

export type ModelRef = { provider: string; modelId: string };

export type ModelRole = "chat" | "subagent" | "dreaming" | "compaction";

export type ModelRoutingConfig = {
  chat: {
    primary: ModelRef;
    fallbacks: ModelRef[];
  };
  /** null means inherit chat.primary */
  subagent: ModelRef | null;
  dreaming: ModelRef | null;
  compaction: ModelRef | null;
};

// ---------------------------------------------------------------------------
// Service contract (implemented by WS-1 `ModelConfigService`, consumed by WS-2
// HTTP/agent wiring and WS-4 tests). Do not change without updating all three.
// ---------------------------------------------------------------------------

export type ModelConfigErrorCode =
  | "PROVIDER_NOT_FOUND"
  | "PROVIDER_ID_CONFLICT"
  | "PROVIDER_READONLY"
  | "PROVIDER_IN_USE"
  | "INVALID_BASE_URL"
  | "INVALID_PROVIDER_CONFIG"
  | "MODEL_NOT_FOUND"
  | "FALLBACK_CONTEXT_TOO_SMALL"
  | "PROVIDER_TEST_FAILED";

export type ProviderCreateInput = {
  id: string; // /^[a-z][a-z0-9-]{0,23}$/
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

/** Dry-run connectivity probe input (nothing persisted). */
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
  resolved: Record<ModelRole, ModelRef>;
};

/** One consistent view of the runtime pool: rebuild consumers swap wholesale. */
export type ModelConfigSnapshot = {
  /** Raw live pool of every configured provider (env + declared + enabled dynamic). */
  readonly models: Models;
  /** chat.primary + chat.fallbacks resolved to pi-ai models, in call order. */
  readonly chatChain: readonly Model<Api>[];
  readonly routing: ModelRoutingConfig;
  readonly resolved: Record<ModelRole, ModelRef>;
};

export interface ModelConfigApi {
  presets(): ProviderPreset[];
  /** env + dynamic merged, credentials always masked. */
  listProviders(): ProviderRecordView[];
  getProvider(id: string): ProviderRecordView;
  routing(): ModelRoutingUpdate;
  /** Per-role ref resolved at call time; subagent/dreaming/compaction inherit chat.primary. */
  resolveRole(role: ModelRole): ModelRef;
  /** Look up a ref in the current pool (contextWindow etc.). */
  resolveModel(ref: ModelRef): Model<Api> | undefined;
  /**
   * Stable facade over the live pool: the object identity never changes, every method
   * delegates to the current snapshot's pool, so hot reloads reach all holders.
   */
  readonly models: Models;
  /** Enabled `source: "dynamic"` provider ids (for selection policy). */
  dynamicProviderIds(): ReadonlySet<string>;
  snapshot(): ModelConfigSnapshot;
  /** Subscribe to pool/routing rebuilds; returns unsubscribe. */
  subscribeReload(listener: (snapshot: ModelConfigSnapshot) => void): () => void;
  /** Subscribe to provider lifecycle events (for SSE providers.changed). */
  subscribeProvidersChanged(listener: (event: ProvidersChangedEvent) => void): () => void;

  createProvider(input: ProviderCreateInput): Promise<ProviderRecordView>;
  updateProvider(id: string, patch: ProviderUpdateInput): Promise<ProviderRecordView>;
  deleteProvider(id: string): Promise<void>;
  /** Dry-run connectivity test; never persists. */
  testProvider(input: ProviderTestInput): Promise<ProviderTestResult>;
  /** Connectivity test of a saved provider using its stored credential. */
  testSavedProvider(id: string, modelId?: string): Promise<ProviderTestResult>;
  refreshProviderModels(id: string): Promise<{ provider: ProviderRecordView; added: number; skipped: number }>;
  /** Validate, persist and hot-apply a new routing config. */
  setRouting(routing: ModelRoutingConfig): Promise<ModelRoutingUpdate>;
}
