import { existsSync } from "node:fs";
import { homedir } from "node:os";
import type { Api, ApiKeyAuth, Model, ProviderStreams } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { createModels, createProvider, type Models, type MutableModels } from "@earendil-works/pi-ai/models";
import { ConfigurationError } from "../errors.js";
import { CatalogError, fetchCatalogModels, type CatalogFetchResult } from "../provider-catalog.js";
import {
  DEFAULT_CATALOG_API_PREFERENCE,
  DEFAULT_CATALOG_TIMEOUT_MS,
  MAX_MODELS,
  PROVIDER_ID,
  SUPPORTED_APIS,
  type CompatDeclaration,
  type CustomModelDeclaration,
  type CustomProviderDeclaration,
} from "../provider-config.js";
import {
  PROVIDERS,
  createCustomProvider,
  findCustomProvider,
  isProviderId,
  resolveModelChain,
} from "../providers.js";
import { PROVIDER_PRESETS, getPreset } from "./presets.js";
import { SecretsStore, maskApiKey } from "./secrets-store.js";
import {
  ModelConfigError,
  ProvidersStore,
  RoutingStore,
  checkedBaseUrl,
  modelToConfigured,
  validateApiBaseUrls,
  validateCatalogOption,
  validateConfiguredModels,
  validateEnvVarName,
  validateRouting,
  type StoredAuth,
  type StoredProvider,
} from "./store.js";
import { testProviderEndpoint } from "./tester.js";
import type {
  ConfiguredModel,
  ModelConfigApi,
  ModelConfigSnapshot,
  ModelModality,
  ModelRef,
  ModelRole,
  ModelRoutingConfig,
  ModelRoutingUpdate,
  ProviderAuthInput,
  ProviderAuthView,
  ProviderCreateInput,
  ProviderPreset,
  ProviderRecordView,
  ProviderTestInput,
  ProviderTestResult,
  ProviderUpdateInput,
  ProvidersChangedEvent,
  SupportedApi,
} from "./types.js";

// `ModelConfigError` lives in store.ts (persistence needs it without a cycle); re-export so the
// documented import path — the barrel and this module — both work.
export { ModelConfigError };

const MAX_CHAT_FALLBACKS = 5;
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const NO_KEY_SENTINEL = "not-required";

/** One pi-ai wire-protocol implementation per supported protocol — same set `providers.ts` uses. */
const API_IMPLEMENTATIONS: Readonly<Record<SupportedApi, () => ProviderStreams>> = {
  "openai-completions": openAICompletionsApi,
  "openai-responses": openAIResponsesApi,
  "anthropic-messages": anthropicMessagesApi,
  "google-generative-ai": googleGenerativeAIApi,
};

export type ModelConfigServiceOptions = {
  readonly dataDir: string;
  /** Credential variables; injectable so tests never touch the real environment. */
  readonly env?: NodeJS.ProcessEnv;
  /** Provider declarations already loaded from `providers.json`. */
  readonly customProviders?: readonly CustomProviderDeclaration[];
  /** Routing used when `model-routing.json` does not exist yet. */
  readonly defaults: { primary: ModelRef; fallbacks: ModelRef[] };
  /** Injected fetch for the tester and catalog refresh; defaults to the global fetch. */
  readonly fetchFn?: typeof fetch;
  /** Shutdown signal forwarded to the boot-time catalog fetches. */
  readonly signal?: AbortSignal;
  readonly log?: (line: string) => void;
};

/**
 * A stable `Models` handle over a pool that is replaced on every accepted mutation. The object
 * identity never changes and every member delegates to the current pool, so long-lived holders
 * (failover wrappers, sessions) see hot reloads without re-wiring.
 */
export function createModelFacade(initial: Models): { readonly models: Models; swap(next: Models): void } {
  let current = initial;
  const models = new Proxy(initial, {
    get(_target, property) {
      const value = (current as unknown as Record<PropertyKey, unknown>)[property];
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(current) : value;
    },
  }) as Models;
  return {
    models,
    swap(next: Models) {
      current = next;
    },
  };
}

/** What the service needs to render an env-sourced provider view and to build it into the pool. */
type EnvProviderInfo = {
  readonly id: string;
  readonly presetId: string | null;
  readonly label: string;
  readonly baseUrl: string;
  readonly apiBaseUrls?: Partial<Record<SupportedApi, string>>;
  readonly defaultApi: SupportedApi;
  readonly envVar: string;
  readonly catalogPath?: string;
  readonly models: ConfiguredModel[];
};

function declaredModelsToConfigured(declaration: CustomProviderDeclaration): ConfiguredModel[] {
  return declaration.models.map((model) => {
    const configured: ConfiguredModel = {
      id: model.id,
      api: model.api,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      cost: { ...model.cost },
      origin: "preset",
    };
    if (model.name !== undefined) configured.name = model.name;
    if (model.reasoning !== undefined) configured.reasoning = model.reasoning;
    if (model.input !== undefined) configured.input = [...model.input] as ModelModality[];
    if (model.compat !== undefined) configured.compat = { ...(model.compat as unknown as Record<string, unknown>) };
    return configured;
  });
}

/** Views hand out copies so callers can never mutate the stored rows or env info through them. */
function copyConfigured(model: ConfiguredModel): ConfiguredModel {
  return {
    ...model,
    ...(model.input === undefined ? {} : { input: [...model.input] }),
    ...(model.cost === undefined ? {} : { cost: { ...model.cost } }),
    ...(model.compat === undefined ? {} : { compat: { ...model.compat } }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Runtime guard for the auth block. Handlers cast request bodies to the input types, so a
 * malformed shape — missing, null, an unknown type, both or neither credential key — would
 * otherwise crash the credential plumbing as a 500 instead of failing as a 400 here.
 */
function validateAuthInput(value: unknown, field: string): ProviderAuthInput {
  if (!isRecord(value) || typeof value.type !== "string") {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field} must be an object with a type`);
  }
  if (value.type === "none") return { type: "none" };
  if (value.type !== "api_key") {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field}.type must be api_key or none`);
  }
  const hasKey = "apiKey" in value;
  const hasEnv = "envVar" in value;
  if (hasKey === hasEnv) {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field} must carry exactly one of apiKey or envVar`);
  }
  if (hasKey) {
    if (typeof value.apiKey !== "string" || value.apiKey.trim() === "") {
      throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field}.apiKey must be a non-empty string`);
    }
    return { type: "api_key", apiKey: value.apiKey };
  }
  return { type: "api_key", envVar: validateEnvVarName(value.envVar, `${field}.envVar`) };
}

/**
 * One service over three persisted files: `model-providers.json` (configured providers, no
 * secrets), `model-secrets.json` (the only place a key rests) and `model-routing.json` (role
 * assignments). Every accepted mutation persists first, then rebuilds the pool and notifies
 * subscribers — a failed write therefore never produces a pool the disk does not know about.
 *
 * Env-sourced providers (built-ins with a set key, `providers.json` declarations, and anything
 * the default routing references) are read-only here: they are configured by the environment,
 * so this surface can display them but not edit them.
 */
export class ModelConfigService implements ModelConfigApi {
  readonly #env: NodeJS.ProcessEnv;
  readonly #custom: readonly CustomProviderDeclaration[];
  readonly #defaults: { primary: ModelRef; fallbacks: ModelRef[] };
  readonly #fetchFn: typeof fetch | undefined;
  readonly #log: (line: string) => void;
  readonly #secrets: SecretsStore;
  readonly #store: ProvidersStore;
  readonly #routingStore: RoutingStore;
  readonly #bootedAt = new Date().toISOString();
  readonly #envInfo: EnvProviderInfo[];
  readonly #envIds: Set<string>;
  readonly #facade: { readonly models: Models; swap(next: Models): void };
  #pool: MutableModels;
  #routing: ModelRoutingConfig;
  /** Declared provider id → models the boot-time catalog fetch returned (P0-4 / AC-08). */
  readonly #catalogModels = new Map<string, Model<Api>[]>();
  readonly #reloadListeners = new Set<(snapshot: ModelConfigSnapshot) => void>();
  readonly #providerListeners = new Set<(event: ProvidersChangedEvent) => void>();

  private constructor(options: ModelConfigServiceOptions) {
    this.#env = options.env ?? process.env;
    this.#custom = options.customProviders ?? [];
    this.#defaults = options.defaults;
    this.#fetchFn = options.fetchFn;
    this.#log = options.log ?? (() => {});
    this.#secrets = new SecretsStore(options.dataDir);
    this.#store = new ProvidersStore(options.dataDir);
    this.#routingStore = new RoutingStore(options.dataDir);
    this.#envInfo = this.#collectEnvProviders();
    this.#envIds = new Set(this.#envInfo.map((info) => info.id));
    this.#routing = this.#routingStore.load() ?? {
      chat: { primary: this.#defaults.primary, fallbacks: [...this.#defaults.fallbacks] },
      subagent: null,
      dreaming: null,
      compaction: null,
    };
    this.#pool = this.#buildPool();
    this.#facade = createModelFacade(this.#pool);
  }

  static async create(options: ModelConfigServiceOptions): Promise<ModelConfigService> {
    const service = new ModelConfigService(options);
    await service.#fetchDeclaredCatalogs(options.signal);
    return service;
  }

  /**
   * Boot-time catalog read for every declaration carrying a `catalog` block — the coverage
   * the legacy `refreshProviderCatalogs` path gave `providers.json`, now applied to the
   * service's own pool. A gateway that cannot be read is logged and left with an empty
   * catalog rather than bricking boot: declared models still load, and the provider's own
   * `fetchModels` hook can retry the listing on demand. Anything that is not a CatalogError
   * is a bug and still propagates.
   */
  async #fetchDeclaredCatalogs(signal: AbortSignal | undefined): Promise<void> {
    let attempted = false;
    for (const declaration of this.#custom) {
      if (declaration.catalog === undefined) continue;
      attempted = true;
      const apiKey = this.#env[declaration.apiKeyEnv]?.trim() || undefined;
      try {
        const result = await fetchCatalogModels(declaration, {
          ...(apiKey === undefined ? {} : { apiKey }),
          ...(this.#fetchFn === undefined ? {} : { fetch: this.#fetchFn }),
          ...(signal === undefined ? {} : { signal }),
        });
        this.#catalogModels.set(declaration.id, [...result.models]);
        for (const reason of result.skipped) {
          this.#log(`Provider ${declaration.id} ignored a catalog entry: ${reason}`);
        }
      } catch (error) {
        // CatalogError messages are credential-free by construction, so they are safe to log.
        if (!(error instanceof CatalogError)) throw error;
        this.#log(`Model catalog for provider ${declaration.id} could not be read at startup: ${error.message}`);
      }
    }
    // Fold the fetched models into the pool and views; a no-catalog configuration skips the
    // extra build entirely.
    if (attempted) this.#rebuild();
  }

  // ------------------------------------------------------------------ views

  get models(): Models {
    return this.#facade.models;
  }

  presets(): ProviderPreset[] {
    return PROVIDER_PRESETS;
  }

  /** The env-sourced union: configured built-ins, declared providers, and anything routing names. */
  #collectEnvProviders(): EnvProviderInfo[] {
    const infos: EnvProviderInfo[] = [];
    const seen = new Set<string>();
    const addBuiltin = (id: string): void => {
      if (seen.has(id) || !isProviderId(id)) return;
      seen.add(id);
      const entry = PROVIDERS[id];
      const provider = entry.create();
      const preset = getPreset(id);
      infos.push({
        id,
        presetId: id,
        label: provider.name || entry.label,
        baseUrl: provider.baseUrl ?? "",
        defaultApi: preset?.defaultApi
          ?? (provider.getModels()[0]?.api as SupportedApi | undefined)
          ?? "openai-completions",
        envVar: entry.apiKeyEnv,
        ...(preset?.defaultCatalogPath === undefined ? {} : { catalogPath: preset.defaultCatalogPath }),
        models: provider.getModels()
          .filter((model) => (SUPPORTED_APIS as readonly string[]).includes(model.api))
          .map((model) => modelToConfigured(model, "preset")),
      });
    };
    const addDeclared = (declaration: CustomProviderDeclaration): void => {
      if (seen.has(declaration.id)) return;
      seen.add(declaration.id);
      infos.push({
        id: declaration.id,
        presetId: null,
        label: declaration.label,
        baseUrl: declaration.baseUrl,
        ...(declaration.apiBaseUrls === undefined
          ? {}
          : { apiBaseUrls: { ...declaration.apiBaseUrls } }),
        defaultApi: declaration.catalog?.defaultApi
          ?? declaration.models[0]?.api
          ?? "openai-completions",
        envVar: declaration.apiKeyEnv,
        ...(declaration.catalog === undefined ? {} : { catalogPath: declaration.catalog.path }),
        models: declaredModelsToConfigured(declaration),
      });
    };
    for (const id of Object.keys(PROVIDERS)) {
      if (this.#hasEnv(entryEnvName(id))) addBuiltin(id);
    }
    for (const declaration of this.#custom) addDeclared(declaration);
    for (const ref of [this.#defaults.primary, ...this.#defaults.fallbacks]) {
      if (seen.has(ref.provider)) continue;
      if (isProviderId(ref.provider)) addBuiltin(ref.provider);
      else {
        const declaration = findCustomProvider(this.#custom, ref.provider);
        if (declaration !== undefined) addDeclared(declaration);
      }
    }
    return infos;
  }

  #hasEnv(name: string | undefined): boolean {
    return name !== undefined && (this.#env[name]?.trim() ?? "") !== "";
  }

  #envView(info: EnvProviderInfo): ProviderRecordView {
    return {
      id: info.id,
      presetId: info.presetId,
      label: info.label,
      source: "env",
      enabled: true,
      baseUrl: info.baseUrl,
      ...(info.apiBaseUrls === undefined ? {} : { apiBaseUrls: { ...info.apiBaseUrls } }),
      defaultApi: info.defaultApi,
      auth: {
        type: "api_key",
        mode: "env",
        envVar: info.envVar,
        hasCredential: this.#hasEnv(info.envVar),
      },
      ...(info.catalogPath === undefined ? {} : { catalog: { path: info.catalogPath } }),
      // Fetched catalog entries follow the declared models; a declared id always wins.
      models: [
        ...info.models.map(copyConfigured),
        ...(this.#catalogModels.get(info.id) ?? [])
          .filter((model) => info.models.every((declared) => declared.id !== model.id))
          .map((model) => modelToConfigured(model, "catalog")),
      ],
      updatedAt: this.#bootedAt,
    };
  }

  #authView(auth: StoredAuth): ProviderAuthView {
    if (auth.type === "none") return { type: "none", hasCredential: true };
    if (auth.mode === "stored") {
      return { type: "api_key", mode: "stored", hasCredential: true, hint: auth.hint };
    }
    return { type: "api_key", mode: "env", envVar: auth.envVar, hasCredential: this.#hasEnv(auth.envVar) };
  }

  #dynamicView(stored: StoredProvider): ProviderRecordView {
    return {
      id: stored.id,
      presetId: stored.presetId,
      label: stored.label,
      source: "dynamic",
      enabled: stored.enabled,
      baseUrl: stored.baseUrl,
      ...(stored.apiBaseUrls === undefined ? {} : { apiBaseUrls: { ...stored.apiBaseUrls } }),
      defaultApi: stored.defaultApi,
      auth: this.#authView(stored.auth),
      ...(stored.catalog === undefined ? {} : { catalog: { ...stored.catalog } }),
      models: stored.models.map(copyConfigured),
      updatedAt: stored.updatedAt,
    };
  }

  listProviders(): ProviderRecordView[] {
    const dynamic = this.#store.list()
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((stored) => this.#dynamicView(stored));
    return [...this.#envInfo.map((info) => this.#envView(info)), ...dynamic];
  }

  getProvider(id: string): ProviderRecordView {
    const info = this.#envInfo.find((entry) => entry.id === id);
    if (info !== undefined) return this.#envView(info);
    const stored = this.#store.get(id);
    if (stored !== undefined) return this.#dynamicView(stored);
    throw new ModelConfigError("PROVIDER_NOT_FOUND", `No provider named ${id}`);
  }

  // ------------------------------------------------------------------ pool

  /** Credential read at request time: stored file → named environment variable → keyless sentinel. */
  #providerAuth(stored: StoredProvider): ApiKeyAuth {
    const auth = stored.auth;
    const secrets = this.#secrets;
    const id = stored.id;
    return {
      name: `${stored.label} API key`,
      resolve: async ({ ctx }) => {
        if (auth.type === "none") {
          // The placeholder satisfies pi-ai's request-time key check; the null headers delete the
          // SDK's injected Authorization/X-Api-Key so nothing is actually sent (both stainless
          // clients merge caller defaultHeaders after their auth headers and honour null deletes).
          return {
            auth: {
              apiKey: NO_KEY_SENTINEL,
              headers: { authorization: null, "x-api-key": null },
            },
            source: "none",
          };
        }
        if (auth.mode === "stored") {
          const key = secrets.get(id);
          return key === undefined
            ? undefined
            : { auth: { apiKey: key }, source: "stored" };
        }
        const key = await ctx.env(auth.envVar);
        return key === undefined
          ? undefined
          : { auth: { apiKey: key }, source: auth.envVar };
      },
    };
  }

  #dynamicModel(stored: StoredProvider, model: ConfiguredModel): Model<Api> {
    return {
      id: model.id,
      name: model.name ?? model.id,
      api: model.api,
      provider: stored.id,
      baseUrl: stored.apiBaseUrls?.[model.api] ?? stored.baseUrl,
      reasoning: model.reasoning ?? false,
      input: [...(model.input ?? ["text"])] as Model<Api>["input"],
      cost: model.cost === undefined ? { ...ZERO_COST } : { ...model.cost },
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      ...(model.compat === undefined ? {} : { compat: model.compat as unknown as Model<Api>["compat"] }),
    };
  }

  #envProvider(id: string) {
    if (isProviderId(id)) return PROVIDERS[id].create();
    const declaration = findCustomProvider(this.#custom, id);
    if (declaration !== undefined) return createCustomProvider(this.#withCatalogModels(declaration));
    throw new ConfigurationError(`Routing names a provider that is not known: ${id}`);
  }

  /**
   * The declaration the pool is built from: the operator's own models plus whatever the
   * boot-time catalog fetch returned, folded back into `CustomModelDeclaration` entries.
   * Declared models keep their identity on an id collision — a fetched row never shadows them.
   */
  #withCatalogModels(declaration: CustomProviderDeclaration): CustomProviderDeclaration {
    const fetched = this.#catalogModels.get(declaration.id);
    if (fetched === undefined || fetched.length === 0) return declaration;
    const declaredIds = new Set(declaration.models.map((model) => model.id));
    const extra: CustomModelDeclaration[] = [];
    for (const model of fetched) {
      if (declaredIds.has(model.id)) continue;
      extra.push({
        id: model.id,
        name: model.name,
        api: model.api as SupportedApi,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        reasoning: model.reasoning,
        input: [...model.input] as ModelModality[],
        // The declaration keeps the four billing rates only — the same projection
        // `modelToConfigured` applies on the way into views.
        cost: {
          input: model.cost.input,
          output: model.cost.output,
          cacheRead: model.cost.cacheRead,
          cacheWrite: model.cost.cacheWrite,
        },
        ...(model.compat === undefined ? {} : { compat: model.compat as unknown as CompatDeclaration }),
      });
    }
    if (extra.length === 0) return declaration;
    return { ...declaration, models: [...declaration.models, ...extra] };
  }

  #buildPool(): MutableModels {
    // env resolution must honour the injected environment, not only process.env.
    const env = this.#env;
    const pool = createModels({
      authContext: {
        env: async (name: string) => env[name],
        fileExists: async (path: string) =>
          existsSync(path.startsWith("~/") ? path.replace(/^~/, homedir()) : path),
      },
    });
    const ids = new Set<string>(this.#envIds);
    for (const ref of this.#routingRefs(this.#routing)) ids.add(ref.provider);
    for (const id of ids) {
      if (isProviderId(id) || findCustomProvider(this.#custom, id) !== undefined) {
        pool.setProvider(this.#envProvider(id));
        continue;
      }
      if (this.#store.get(id) !== undefined) continue; // dynamic provider, added below
      throw new ConfigurationError(`Routing names a provider that is not known: ${id}`);
    }
    for (const stored of this.#store.list()) {
      if (!stored.enabled) continue;
      pool.setProvider(createProvider({
        id: stored.id,
        name: stored.label,
        baseUrl: stored.baseUrl,
        auth: { apiKey: this.#providerAuth(stored) },
        models: stored.models.map((model) => this.#dynamicModel(stored, model)),
        api: Object.fromEntries(SUPPORTED_APIS.map((api) => [api, API_IMPLEMENTATIONS[api]()])),
      }));
    }
    return pool;
  }

  #rebuild(): void {
    this.#pool = this.#buildPool();
    this.#facade.swap(this.#pool);
    const snapshot = this.snapshot();
    for (const listener of this.#reloadListeners) listener(snapshot);
  }

  #emitProvidersChanged(action: ProvidersChangedEvent["action"], providerId: string): void {
    const event: ProvidersChangedEvent = { action, providerId };
    for (const listener of this.#providerListeners) listener(event);
  }

  dynamicProviderIds(): ReadonlySet<string> {
    return new Set(this.#store.list().filter((stored) => stored.enabled).map((stored) => stored.id));
  }

  resolveModel(ref: ModelRef): Model<Api> | undefined {
    return this.#pool.getModel(ref.provider, ref.modelId);
  }

  // ---------------------------------------------------------------- routing

  #routingRefs(routing: ModelRoutingConfig): ModelRef[] {
    const refs = [routing.chat.primary, ...routing.chat.fallbacks];
    for (const role of ["subagent", "dreaming", "compaction"] as const) {
      const ref = routing[role];
      if (ref !== null) refs.push(ref);
    }
    return refs;
  }

  resolveRole(role: ModelRole): ModelRef {
    if (role === "chat") return { ...this.#routing.chat.primary };
    const ref = this.#routing[role];
    return { ...(ref ?? this.#routing.chat.primary) };
  }

  #resolvedRoles(): Record<ModelRole, ModelRef> {
    return {
      chat: this.resolveRole("chat"),
      subagent: this.resolveRole("subagent"),
      dreaming: this.resolveRole("dreaming"),
      compaction: this.resolveRole("compaction"),
    };
  }

  /** Callers get a copy: the live routing object is internal and must not be mutated through views. */
  #routingView(): ModelRoutingConfig {
    return {
      chat: {
        primary: { ...this.#routing.chat.primary },
        fallbacks: this.#routing.chat.fallbacks.map((ref) => ({ ...ref })),
      },
      subagent: this.#routing.subagent === null ? null : { ...this.#routing.subagent },
      dreaming: this.#routing.dreaming === null ? null : { ...this.#routing.dreaming },
      compaction: this.#routing.compaction === null ? null : { ...this.#routing.compaction },
    };
  }

  routing(): ModelRoutingUpdate {
    return { routing: this.#routingView(), resolved: this.#resolvedRoles() };
  }

  async setRouting(routing: ModelRoutingConfig): Promise<ModelRoutingUpdate> {
    const next = validateRouting(routing);
    const primary = next.chat.primary;
    const refs = this.#routingRefs(next);
    const mergedIds = new Set([...this.#envIds, ...this.#store.list().map((stored) => stored.id)]);
    const models = new Map<string, Model<Api>>();
    for (const ref of refs) {
      const model = mergedIds.has(ref.provider) ? this.resolveModel(ref) : undefined;
      if (model === undefined) {
        throw new ModelConfigError(
          "MODEL_NOT_FOUND",
          `${ref.provider}/${ref.modelId} is not a configured provider/model`,
        );
      }
      models.set(`${ref.provider}/${ref.modelId}`, model);
    }
    const seen = new Set<string>();
    for (const fallback of next.chat.fallbacks) {
      const key = `${fallback.provider}/${fallback.modelId}`;
      if (key === `${primary.provider}/${primary.modelId}` || seen.has(key)) {
        throw new ModelConfigError(
          "INVALID_PROVIDER_CONFIG",
          `chat.fallbacks must not repeat the primary or another fallback (${key})`,
        );
      }
      seen.add(key);
    }
    if (next.chat.fallbacks.length > MAX_CHAT_FALLBACKS) {
      throw new ModelConfigError(
        "INVALID_PROVIDER_CONFIG",
        `chat.fallbacks allows at most ${MAX_CHAT_FALLBACKS} models`,
      );
    }
    const primaryModel = models.get(`${primary.provider}/${primary.modelId}`)!;
    for (const fallback of next.chat.fallbacks) {
      const model = models.get(`${fallback.provider}/${fallback.modelId}`)!;
      if (model.contextWindow < primaryModel.contextWindow) {
        throw new ModelConfigError(
          "FALLBACK_CONTEXT_TOO_SMALL",
          `fallback ${model.provider}/${model.id} has a smaller context window `
          + `(${model.contextWindow}) than the primary (${primaryModel.contextWindow})`,
        );
      }
    }
    // Persist before rebuilding: a failed write leaves the live routing untouched.
    await this.#routingStore.save(next);
    this.#routing = next;
    this.#rebuild();
    return { routing: this.#routingView(), resolved: this.#resolvedRoles() };
  }

  snapshot(): ModelConfigSnapshot {
    let chatChain: Model<Api>[];
    try {
      chatChain = resolveModelChain(this.#pool, this.#routing.chat.primary, this.#routing.chat.fallbacks);
    } catch (error) {
      // Validation already rejects unknown refs and shrinking fallbacks; if the pool still cannot
      // form the chain (e.g. a provider became unconfigured), degrade to whatever resolves rather
      // than breaking every reader of the snapshot.
      if (!(error instanceof ConfigurationError)) throw error;
      this.#log(`Model config: chat chain could not be fully resolved: ${error.message}`);
      const chain: Model<Api>[] = [];
      const first = this.resolveModel(this.#routing.chat.primary);
      if (first !== undefined) chain.push(first);
      for (const ref of this.#routing.chat.fallbacks) {
        const model = this.resolveModel(ref);
        if (model === undefined || chain.some((known) => known.provider === ref.provider && known.id === ref.modelId)) {
          continue;
        }
        if (first !== undefined && model.contextWindow < first.contextWindow) continue;
        chain.push(model);
      }
      chatChain = chain;
    }
    return {
      models: this.#pool,
      chatChain,
      routing: this.#routingView(),
      resolved: this.#resolvedRoles(),
    };
  }

  subscribeReload(listener: (snapshot: ModelConfigSnapshot) => void): () => void {
    this.#reloadListeners.add(listener);
    return () => this.#reloadListeners.delete(listener);
  }

  subscribeProvidersChanged(listener: (event: ProvidersChangedEvent) => void): () => void {
    this.#providerListeners.add(listener);
    return () => this.#providerListeners.delete(listener);
  }

  // -------------------------------------------------------- provider writes

  #requireDynamic(id: string): StoredProvider {
    if (this.#envIds.has(id)) {
      throw new ModelConfigError(
        "PROVIDER_READONLY",
        `Provider ${id} is configured by the environment and cannot be changed here`,
      );
    }
    const stored = this.#store.get(id);
    if (stored === undefined) throw new ModelConfigError("PROVIDER_NOT_FOUND", `No provider named ${id}`);
    return stored;
  }

  async #applyAuth(id: string, input: ProviderCreateInput["auth"]): Promise<StoredAuth> {
    const auth = validateAuthInput(input, "auth");
    if (auth.type === "none") {
      await this.#secrets.delete(id);
      return { type: "none" };
    }
    if ("apiKey" in auth) {
      await this.#secrets.set(id, auth.apiKey);
      return { type: "api_key", mode: "stored", hint: maskApiKey(auth.apiKey) };
    }
    await this.#secrets.delete(id);
    return { type: "api_key", mode: "env", envVar: auth.envVar };
  }

  async createProvider(input: ProviderCreateInput): Promise<ProviderRecordView> {
    const id = typeof input.id === "string" ? input.id.trim() : "";
    if (!PROVIDER_ID.test(id)) {
      throw new ModelConfigError("INVALID_PROVIDER_CONFIG", "id must match [a-z][a-z0-9-]{0,23}");
    }
    if (isProviderId(id) || this.#envIds.has(id) || this.#store.get(id) !== undefined) {
      throw new ModelConfigError("PROVIDER_ID_CONFLICT", `Provider id ${id} is already registered`);
    }
    const preset = input.presetId === undefined || input.presetId === null
      ? undefined
      : getPreset(input.presetId);
    if (input.presetId !== undefined && input.presetId !== null && preset === undefined) {
      throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `Unknown presetId ${input.presetId}`);
    }
    const baseUrl = checkedBaseUrl(
      (input.baseUrl ?? "").trim() !== "" ? input.baseUrl : preset?.defaultBaseUrl ?? "",
      "baseUrl",
    );
    const apiBaseUrls = input.apiBaseUrls === undefined
      ? undefined
      : validateApiBaseUrls(input.apiBaseUrls, "apiBaseUrls");
    const defaultApi = input.defaultApi ?? preset?.defaultApi ?? "openai-completions";
    if (!(SUPPORTED_APIS as readonly string[]).includes(defaultApi)) {
      throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `defaultApi must be one of: ${SUPPORTED_APIS.join(", ")}`);
    }
    const catalog = input.catalog !== undefined
      ? validateCatalogOption(input.catalog, "catalog")
      : preset !== undefined && preset.supportsCatalogFetch && preset.defaultCatalogPath !== undefined
        ? { path: preset.defaultCatalogPath }
        : undefined;
    // Caller-supplied models preserve explicit origin (e.g. "catalog" from discovery); tagless
    // entries default to manual, and preset models arrive with their own origin tag.
    const models = input.models !== undefined
      ? validateConfiguredModels(input.models, "models").map((model) => ({ ...model, origin: model.origin ?? "manual" }))
      : preset !== undefined
        ? preset.defaultModels.map((model) => ({ ...model }))
        : [];
    const auth = await this.#applyAuth(id, input.auth);
    const now = new Date().toISOString();
    const stored: StoredProvider = {
      id,
      presetId: preset?.presetId ?? null,
      label: (input.label?.trim() || preset?.label || id),
      enabled: input.enabled ?? true,
      baseUrl,
      ...(apiBaseUrls === undefined ? {} : { apiBaseUrls }),
      defaultApi,
      auth,
      ...(catalog === undefined ? {} : { catalog }),
      models,
      createdAt: now,
      updatedAt: now,
    };
    await this.#store.put(stored);
    this.#rebuild();
    this.#emitProvidersChanged("created", id);
    return this.#dynamicView(stored);
  }

  async updateProvider(id: string, patch: ProviderUpdateInput): Promise<ProviderRecordView> {
    const stored = this.#requireDynamic(id);
    const presetId = patch.presetId === undefined
      ? stored.presetId
      : patch.presetId === null
        ? null
        : getPreset(patch.presetId)?.presetId
          ?? (() => {
            throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `Unknown presetId ${patch.presetId}`);
          })();
    const baseUrl = patch.baseUrl === undefined
      ? stored.baseUrl
      : checkedBaseUrl(patch.baseUrl, "baseUrl");
    const apiBaseUrls = patch.apiBaseUrls === undefined
      ? stored.apiBaseUrls
      : validateApiBaseUrls(patch.apiBaseUrls, "apiBaseUrls");
    const defaultApi = patch.defaultApi ?? stored.defaultApi;
    if (!(SUPPORTED_APIS as readonly string[]).includes(defaultApi)) {
      throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `defaultApi must be one of: ${SUPPORTED_APIS.join(", ")}`);
    }
    const label = patch.label === undefined
      ? stored.label
      : (() => {
          const value = patch.label.trim();
          if (value === "") {
            throw new ModelConfigError("INVALID_PROVIDER_CONFIG", "label must be a non-empty string");
          }
          return value;
        })();
    const catalog = patch.catalog === undefined
      ? stored.catalog
      : validateCatalogOption(patch.catalog, "catalog");
    // A caller may echo an origin tag back (preset, catalog); only a tagless entry counts as
    // manual. Stamping every model "manual" would rewrite history the catalog refresh checks.
    const models = patch.models === undefined
      ? stored.models
      : validateConfiguredModels(patch.models, "models").map((model) => ({ ...model, origin: model.origin ?? "manual" }));
    const enabled = patch.enabled ?? stored.enabled;
    // Routing protection, evaluated against the post-patch provider: disabling a provider the
    // routing still names, or dropping a model the routing resolves, would break the live chain.
    const referenced = this.#routingRefs(this.#routing).filter((ref) => ref.provider === id);
    if (!enabled && referenced.length > 0) {
      const ref = referenced[0]!;
      throw new ModelConfigError(
        "PROVIDER_IN_USE",
        `Provider ${id} is used by the model routing (${ref.provider}/${ref.modelId}) and cannot be disabled`,
      );
    }
    if (patch.models !== undefined) {
      const dropped = referenced.find((ref) => !models.some((model) => model.id === ref.modelId));
      if (dropped !== undefined) {
        throw new ModelConfigError(
          "PROVIDER_IN_USE",
          `Provider ${id} is used by the model routing (${dropped.provider}/${dropped.modelId}); the models patch cannot remove it`,
        );
      }
    }
    // An omitted auth block keeps the stored credential untouched; a replacement swaps mode and
    // rotates or deletes the secret row accordingly.
    const auth = patch.auth === undefined ? stored.auth : await this.#applyAuth(id, patch.auth);
    const next: StoredProvider = {
      id: stored.id,
      presetId,
      label,
      enabled,
      baseUrl,
      ...(apiBaseUrls === undefined ? {} : { apiBaseUrls }),
      defaultApi,
      auth,
      ...(catalog === undefined ? {} : { catalog }),
      models,
      createdAt: stored.createdAt,
      updatedAt: new Date().toISOString(),
    };
    await this.#store.put(next);
    this.#rebuild();
    this.#emitProvidersChanged("updated", id);
    return this.#dynamicView(next);
  }

  async deleteProvider(id: string): Promise<void> {
    this.#requireDynamic(id);
    const inUse = this.#routingRefs(this.#routing).find((ref) => ref.provider === id);
    if (inUse !== undefined) {
      throw new ModelConfigError(
        "PROVIDER_IN_USE",
        `Provider ${id} is used by the model routing (${inUse.provider}/${inUse.modelId}) and cannot be deleted`,
      );
    }
    await this.#secrets.delete(id);
    await this.#store.delete(id);
    this.#rebuild();
    this.#emitProvidersChanged("deleted", id);
  }

  // --------------------------------------------------- connectivity & catalog

  /** Resolve whichever credential a provider row points at; `undefined` means none is needed/found. */
  #credentialFor(stored: StoredProvider): string | undefined {
    const auth = stored.auth;
    if (auth.type === "none") return undefined;
    if (auth.mode === "stored") return this.#secrets.get(stored.id);
    const value = this.#env[auth.envVar]?.trim();
    return value === "" ? undefined : value;
  }

  async testProvider(input: ProviderTestInput): Promise<ProviderTestResult> {
    const auth = validateAuthInput(input.auth, "auth");
    const apiKey = auth.type === "none"
      ? undefined
      : "apiKey" in auth
        ? auth.apiKey
        : this.#env[auth.envVar]?.trim() || undefined;
    return testProviderEndpoint(
      {
        baseUrl: input.baseUrl,
        ...(input.catalogPath === undefined ? {} : { catalogPath: input.catalogPath }),
        defaultApi: input.defaultApi,
        ...(apiKey === undefined ? {} : { apiKey }),
        ...(input.testModelId === undefined ? {} : { testModelId: input.testModelId }),
      },
      { ...(this.#fetchFn === undefined ? {} : { fetch: this.#fetchFn }) },
    );
  }

  async testSavedProvider(id: string, modelId?: string): Promise<ProviderTestResult> {
    const info = this.#envInfo.find((entry) => entry.id === id);
    let baseUrl: string;
    let defaultApi: SupportedApi;
    let catalogPath: string | undefined;
    let apiKey: string | undefined;
    if (info !== undefined) {
      baseUrl = info.baseUrl;
      defaultApi = info.defaultApi;
      catalogPath = info.catalogPath;
      apiKey = this.#env[info.envVar]?.trim() || undefined;
    } else {
      const stored = this.#store.get(id);
      if (stored === undefined) throw new ModelConfigError("PROVIDER_NOT_FOUND", `No provider named ${id}`);
      baseUrl = stored.baseUrl;
      defaultApi = stored.defaultApi;
      catalogPath = stored.catalog?.path;
      apiKey = this.#credentialFor(stored);
    }
    return testProviderEndpoint(
      {
        baseUrl,
        ...(catalogPath === undefined ? {} : { catalogPath }),
        defaultApi,
        ...(apiKey === undefined ? {} : { apiKey }),
        ...(modelId === undefined ? {} : { testModelId: modelId }),
      },
      { ...(this.#fetchFn === undefined ? {} : { fetch: this.#fetchFn }) },
    );
  }

  async refreshProviderModels(id: string): Promise<{ provider: ProviderRecordView; added: number; skipped: number }> {
    const stored = this.#requireDynamic(id);
    const envVar = stored.auth.type === "api_key" && stored.auth.mode === "env" ? stored.auth.envVar : undefined;
    const declaration: CustomProviderDeclaration = {
      id: stored.id,
      label: stored.label,
      baseUrl: stored.baseUrl,
      ...(stored.apiBaseUrls === undefined ? {} : { apiBaseUrls: stored.apiBaseUrls }),
      // fetchCatalogModels only needs the declaration's address, catalog block and defaults; the
      // key is passed explicitly, so the env name is a never-set placeholder for "none"/"stored".
      apiKeyEnv: envVar ?? "__MODEL_CONFIG_NONE__",
      catalog: {
        path: stored.catalog?.path ?? "/models",
        timeoutMs: stored.catalog?.timeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS,
        apiPreference: DEFAULT_CATALOG_API_PREFERENCE,
        defaultApi: stored.defaultApi,
      },
      models: [],
    };
    const apiKey = this.#credentialFor(stored);
    let result: CatalogFetchResult;
    try {
      result = await fetchCatalogModels(declaration, {
        ...(apiKey === undefined ? {} : { apiKey }),
        ...(this.#fetchFn === undefined ? {} : { fetch: this.#fetchFn }),
      });
    } catch (error) {
      if (error instanceof CatalogError) {
        // CatalogError messages are already credential-free by construction.
        throw new ModelConfigError("PROVIDER_TEST_FAILED", error.message);
      }
      throw error;
    }
    const kept = stored.models.filter((model) => model.origin !== "catalog");
    const keptIds = new Set(kept.map((model) => model.id));
    // A manually entered or preset model beats a catalog row with the same id.
    const fetched = result.models
      .map((model) => modelToConfigured(model, "catalog"))
      .filter((model) => !keptIds.has(model.id));
    const previousIds = new Set(stored.models.map((model) => model.id));
    const added = fetched.filter((model) => !previousIds.has(model.id)).length;
    const models = [...kept, ...fetched];
    if (models.length > MAX_MODELS) {
      throw new ModelConfigError(
        "INVALID_PROVIDER_CONFIG",
        `catalog refresh would exceed the ${MAX_MODELS} model limit`,
      );
    }
    const next: StoredProvider = { ...stored, models, updatedAt: new Date().toISOString() };
    await this.#store.put(next);
    this.#rebuild();
    this.#emitProvidersChanged("refreshed", id);
    return { provider: this.#dynamicView(next), added, skipped: result.skipped.length };
  }
}

// `entryEnvName` hoisted for the constructor path — resolves the built-in key variable without
// narrowing the id first.
function entryEnvName(id: string): string | undefined {
  return isProviderId(id) ? PROVIDERS[id].apiKeyEnv : undefined;
}
