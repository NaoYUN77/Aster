import type { Api, Model } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";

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
  id: string;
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
  subagent: ModelRef | null;
  dreaming: ModelRef | null;
  compaction: ModelRef | null;
};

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

export type ModelConfigSnapshot = {
  readonly models: Models;
  readonly chatChain: readonly Model<Api>[];
  readonly routing: ModelRoutingConfig;
  readonly resolved: Record<ModelRole, ModelRef>;
};

export interface ModelConfigApi {
  presets(): ProviderPreset[];
  listProviders(): ProviderRecordView[];
  getProvider(id: string): ProviderRecordView;
  routing(): ModelRoutingUpdate;
  resolveRole(role: ModelRole): ModelRef;
  resolveModel(ref: ModelRef): Model<Api> | undefined;
  readonly models: Models;
  dynamicProviderIds(): ReadonlySet<string>;
  snapshot(): ModelConfigSnapshot;
  subscribeReload(listener: (snapshot: ModelConfigSnapshot) => void): () => void;
  subscribeProvidersChanged(listener: (event: ProvidersChangedEvent) => void): () => void;

  createProvider(input: ProviderCreateInput): Promise<ProviderRecordView>;
  updateProvider(id: string, patch: ProviderUpdateInput): Promise<ProviderRecordView>;
  deleteProvider(id: string): Promise<void>;
  testProvider(input: ProviderTestInput): Promise<ProviderTestResult>;
  testSavedProvider(id: string, modelId?: string): Promise<ProviderTestResult>;
  refreshProviderModels(id: string): Promise<{ provider: ProviderRecordView; added: number; skipped: number }>;
  setRouting(routing: ModelRoutingConfig): Promise<ModelRoutingUpdate>;
}
