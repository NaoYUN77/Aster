import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  ENV_NAME,
  isLinkLocalHost,
  MAX_CATALOG_TIMEOUT_MS,
  MAX_CONTEXT_WINDOW,
  MAX_MODELS,
  MAX_OUTPUT_TOKENS,
  MIN_CATALOG_TIMEOUT_MS,
  MODEL_ID,
  parseBaseUrl,
  PROVIDER_ID,
  ProviderConfigError,
  SUPPORTED_APIS,
} from "../provider-config.js";
import type {
  ConfiguredModel,
  ModelConfigErrorCode,
  ModelModality,
  ModelRef,
  ModelRoutingConfig,
  SupportedApi,
} from "./types.js";

/**
 * Single failure type for the whole configuration surface. `statusCode` maps each code to the
 * HTTP status the web adapter reports, so handlers do not need their own mapping table.
 *
 * Defined here rather than in `registry.ts` so the persistence layer can raise it without a
 * circular import; `registry.ts` re-exports it for consumers.
 */
export class ModelConfigError extends Error {
  readonly code: ModelConfigErrorCode;
  readonly statusCode: number;

  constructor(code: ModelConfigErrorCode, message: string) {
    super(message);
    this.name = "ModelConfigError";
    this.code = code;
    this.statusCode = STATUS_BY_CODE[code];
  }
}

const STATUS_BY_CODE: Record<ModelConfigErrorCode, number> = {
  PROVIDER_NOT_FOUND: 404,
  MODEL_NOT_FOUND: 404,
  PROVIDER_ID_CONFLICT: 409,
  PROVIDER_READONLY: 409,
  PROVIDER_IN_USE: 409,
  INVALID_BASE_URL: 400,
  INVALID_PROVIDER_CONFIG: 400,
  FALLBACK_CONTEXT_TOO_SMALL: 422,
  PROVIDER_TEST_FAILED: 502,
};

// ---------------------------------------------------------------------------
// Persisted shapes. `model-providers.json` never contains a plaintext key: a
// stored credential lives only in `model-secrets.json`, and the provider row
// keeps just the mask hint. `model-routing.json` holds the role assignments.
// ---------------------------------------------------------------------------

export type StoredAuth =
  | { readonly type: "api_key"; readonly mode: "stored"; readonly hint: string }
  | { readonly type: "api_key"; readonly mode: "env"; readonly envVar: string }
  | { readonly type: "none" };

export type StoredProvider = {
  readonly id: string;
  readonly presetId: string | null;
  readonly label: string;
  readonly enabled: boolean;
  readonly baseUrl: string;
  readonly apiBaseUrls?: Partial<Record<SupportedApi, string>>;
  readonly defaultApi: SupportedApi;
  readonly auth: StoredAuth;
  readonly catalog?: { readonly path: string; readonly timeoutMs?: number };
  readonly models: ConfiguredModel[];
  readonly createdAt: string;
  readonly updatedAt: string;
};

const PROVIDERS_VERSION = 1;
const ROUTING_VERSION = 1;
const MAX_CATALOG_PATH_CHARS = 256;
const MODALITIES: readonly string[] = ["text", "image"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isApi(value: unknown): value is SupportedApi {
  return typeof value === "string" && (SUPPORTED_APIS as readonly string[]).includes(value);
}

/** `parseBaseUrl` raises `ProviderConfigError`; the service contract reports the same failure as `INVALID_BASE_URL`. */
export function checkedBaseUrl(value: unknown, field: string): string {
  try {
    const normalized = parseBaseUrl(value, field);
    // Stricter than the operator-declared providers.json path: this API is writable over HTTP,
    // so http://link-local stays out — it reaches cloud metadata endpoints (169.254.169.254).
    const url = new URL(normalized);
    if (url.protocol === "http:" && isLinkLocalHost(url.hostname)) {
      throw new ProviderConfigError(`${field} may not use http: for a link-local address`);
    }
    return normalized;
  } catch (error) {
    throw new ModelConfigError(
      "INVALID_BASE_URL",
      error instanceof ProviderConfigError ? error.message : `${field} must be an absolute URL`,
    );
  }
}

/**
 * The catalog/test path is concatenated onto `baseUrl`, so it must stay a plain absolute path:
 * a leading `//` rebases the URL onto another host, and `@`, `:` or a backslash can smuggle an
 * authority or scheme fragment past the join (SSRF). Anything the URL parser could reinterpret
 * — query, fragment, whitespace, dot segments — is rejected for the same reason.
 */
export function checkedCatalogPath(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//")
    || value.length > MAX_CATALOG_PATH_CHARS || value.includes("..") || /[\s?#@\\:]/.test(value)) {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field} must be an absolute path such as /models`);
  }
  return value;
}

/**
 * One configured model as it may appear in user input or on disk. Field rules mirror the declared
 * provider file in `provider-config.ts`, plus the `origin` tag that tracks where the entry came
 * from (preset / catalog fetch / manual entry).
 */
export function validateConfiguredModel(value: unknown, field: string): ConfiguredModel {
  if (!isRecord(value)) {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field} must be an object`);
  }
  const id = value.id;
  if (typeof id !== "string" || !MODEL_ID.test(id.trim())) {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field}.id must be 1-128 characters without spaces`);
  }
  const contextWindow = value.contextWindow;
  if (!Number.isInteger(contextWindow) || (contextWindow as number) < 1 || (contextWindow as number) > MAX_CONTEXT_WINDOW) {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field}.contextWindow must be an integer between 1 and ${MAX_CONTEXT_WINDOW}`);
  }
  const maxTokens = value.maxTokens;
  if (!Number.isInteger(maxTokens) || (maxTokens as number) < 1 || (maxTokens as number) > MAX_OUTPUT_TOKENS) {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field}.maxTokens must be an integer between 1 and ${MAX_OUTPUT_TOKENS}`);
  }
  if ((maxTokens as number) > (contextWindow as number)) {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field}.maxTokens must not exceed contextWindow`);
  }
  if (!isApi(value.api)) {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field}.api must be one of: ${SUPPORTED_APIS.join(", ")}`);
  }
  const model: ConfiguredModel = {
    id: id.trim(),
    api: value.api,
    contextWindow: contextWindow as number,
    maxTokens: maxTokens as number,
  };
  if (value.name !== undefined) {
    if (typeof value.name !== "string" || value.name.trim() === "") {
      throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field}.name must be a non-empty string`);
    }
    model.name = value.name.trim();
  }
  if (value.reasoning !== undefined) {
    if (typeof value.reasoning !== "boolean") {
      throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field}.reasoning must be a boolean`);
    }
    model.reasoning = value.reasoning;
  }
  if (value.input !== undefined) {
    if (!Array.isArray(value.input) || value.input.length === 0
      || value.input.some((entry) => !MODALITIES.includes(entry as string))) {
      throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field}.input must be a non-empty array of ${MODALITIES.join(", ")}`);
    }
    model.input = [...new Set(value.input as ModelModality[])];
  }
  if (value.cost !== undefined) {
    if (!isRecord(value.cost)) {
      throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field}.cost must be an object of dollar-per-million rates`);
    }
    const rates: Record<string, number> = {};
    for (const key of ["input", "output", "cacheRead", "cacheWrite"]) {
      const rate = value.cost[key];
      if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0) {
        throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field}.cost.${key} must be a non-negative number`);
      }
      rates[key] = rate;
    }
    model.cost = rates as unknown as ConfiguredModel["cost"];
  }
  if (value.compat !== undefined) {
    if (!isRecord(value.compat)) {
      throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field}.compat must be an object`);
    }
    model.compat = value.compat;
  }
  if (value.origin !== undefined) {
    if (value.origin !== "preset" && value.origin !== "catalog" && value.origin !== "manual") {
      throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field}.origin must be preset, catalog or manual`);
    }
    model.origin = value.origin as ConfiguredModel["origin"];
  }
  return model;
}

export function validateConfiguredModels(value: unknown, field: string): ConfiguredModel[] {
  if (!Array.isArray(value)) {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field} must be an array`);
  }
  if (value.length > MAX_MODELS) {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field} allows at most ${MAX_MODELS} models`);
  }
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const model = validateConfiguredModel(entry, `${field}[${index}]`);
    if (seen.has(model.id)) {
      throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field}[${index}]: duplicate model id ${model.id}`);
    }
    seen.add(model.id);
    return model;
  });
}

export function validateCatalogOption(
  value: unknown,
  field: string,
): { path: string; timeoutMs?: number } {
  if (!isRecord(value)) {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field} must be an object`);
  }
  const path = value.path === undefined ? "/models" : checkedCatalogPath(value.path, `${field}.path`);
  const result: { path: string; timeoutMs?: number } = { path };
  if (value.timeoutMs !== undefined) {
    if (!Number.isInteger(value.timeoutMs) || (value.timeoutMs as number) < MIN_CATALOG_TIMEOUT_MS
      || (value.timeoutMs as number) > MAX_CATALOG_TIMEOUT_MS) {
      throw new ModelConfigError(
        "INVALID_PROVIDER_CONFIG",
        `${field}.timeoutMs must be an integer between ${MIN_CATALOG_TIMEOUT_MS} and ${MAX_CATALOG_TIMEOUT_MS}`,
      );
    }
    result.timeoutMs = value.timeoutMs as number;
  }
  return result;
}

export function validateApiBaseUrls(value: unknown, field: string): Partial<Record<SupportedApi, string>> {
  if (!isRecord(value) || Object.keys(value).length === 0) {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field} must be a non-empty object keyed by protocol`);
  }
  const unknown = Object.keys(value).find((key) => !(SUPPORTED_APIS as readonly string[]).includes(key));
  if (unknown !== undefined) {
    throw new ModelConfigError(
      "INVALID_PROVIDER_CONFIG",
      `${field}: unknown key ${unknown}; expected one of: ${SUPPORTED_APIS.join(", ")}`,
    );
  }
  const addresses: Partial<Record<SupportedApi, string>> = {};
  for (const [api, raw] of Object.entries(value)) {
    addresses[api as SupportedApi] = checkedBaseUrl(raw, `${field}.${api}`);
  }
  return addresses;
}

export function validateEnvVarName(value: unknown, field: string): string {
  if (typeof value !== "string" || !ENV_NAME.test(value.trim())) {
    throw new ModelConfigError(
      "INVALID_PROVIDER_CONFIG",
      `${field} must be an environment variable name such as MAGPIE_API_KEY`,
    );
  }
  return value.trim();
}

function validateStoredAuth(value: unknown, field: string): StoredAuth {
  if (!isRecord(value) || typeof value.type !== "string") {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field} must be an object with a type`);
  }
  if (value.type === "none") return { type: "none" };
  if (value.type !== "api_key") {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field}.type must be api_key or none`);
  }
  if (value.mode === "stored") {
    if (typeof value.hint !== "string" || value.hint === "") {
      throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field}.hint must be a non-empty string`);
    }
    return { type: "api_key", mode: "stored", hint: value.hint };
  }
  if (value.mode === "env") {
    return { type: "api_key", mode: "env", envVar: validateEnvVarName(value.envVar, `${field}.envVar`) };
  }
  throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field}.mode must be stored or env`);
}

export function validateStoredProvider(value: unknown, field: string): StoredProvider {
  if (!isRecord(value)) {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field} must be an object`);
  }
  const id = value.id;
  if (typeof id !== "string" || !PROVIDER_ID.test(id)) {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field}.id must match [a-z][a-z0-9-]{0,23}`);
  }
  const label = value.label === undefined ? id : value.label;
  if (typeof label !== "string" || label.trim() === "") {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field}.label must be a non-empty string`);
  }
  if (typeof value.enabled !== "boolean") {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field}.enabled must be a boolean`);
  }
  if (!isApi(value.defaultApi)) {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field}.defaultApi must be one of: ${SUPPORTED_APIS.join(", ")}`);
  }
  if (value.presetId !== null && typeof value.presetId !== "string") {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field}.presetId must be a string or null`);
  }
  const createdAt = value.createdAt;
  const updatedAt = value.updatedAt;
  if (typeof createdAt !== "string" || createdAt.trim() === ""
    || typeof updatedAt !== "string" || updatedAt.trim() === "") {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field} must carry createdAt and updatedAt timestamps`);
  }
  return {
    id,
    presetId: value.presetId as string | null,
    label: label.trim(),
    enabled: value.enabled,
    baseUrl: checkedBaseUrl(value.baseUrl, `${field}.baseUrl`),
    ...(value.apiBaseUrls === undefined
      ? {}
      : { apiBaseUrls: validateApiBaseUrls(value.apiBaseUrls, `${field}.apiBaseUrls`) }),
    defaultApi: value.defaultApi,
    auth: validateStoredAuth(value.auth, `${field}.auth`),
    ...(value.catalog === undefined
      ? {}
      : { catalog: validateCatalogOption(value.catalog, `${field}.catalog`) }),
    models: validateConfiguredModels(value.models, `${field}.models`),
    createdAt,
    updatedAt,
  };
}

function validateModelRef(value: unknown, field: string): ModelRef {
  if (!isRecord(value) || typeof value.provider !== "string" || value.provider.trim() === ""
    || typeof value.modelId !== "string" || value.modelId.trim() === "") {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field} must be {provider, modelId} strings`);
  }
  return { provider: value.provider.trim(), modelId: value.modelId.trim() };
}

function validateOptionalRef(value: unknown, field: string): ModelRef | null {
  if (value === null) return null;
  return validateModelRef(value, field);
}

/** Structural check only; provider/model existence and window sizes are validated by the service. */
export function validateRouting(value: unknown, field = "routing"): ModelRoutingConfig {
  if (!isRecord(value)) {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field} must be an object`);
  }
  if (!isRecord(value.chat)) {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field}.chat must be an object`);
  }
  if (!Array.isArray(value.chat.fallbacks)) {
    throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `${field}.chat.fallbacks must be an array`);
  }
  return {
    chat: {
      primary: validateModelRef(value.chat.primary, `${field}.chat.primary`),
      fallbacks: value.chat.fallbacks.map((entry, index) => validateModelRef(entry, `${field}.chat.fallbacks[${index}]`)),
    },
    subagent: validateOptionalRef(value.subagent, `${field}.subagent`),
    dreaming: validateOptionalRef(value.dreaming, `${field}.dreaming`),
    compaction: validateOptionalRef(value.compaction, `${field}.compaction`),
  };
}

/**
 * pi-ai `Model` → the persisted `ConfiguredModel` view. `provider`/`baseUrl` are provider-level
 * concerns and are not carried into the stored row. `cost` keeps the four billing rates only.
 */
export function modelToConfigured<A extends Api>(model: Model<A>, origin: ConfiguredModel["origin"]): ConfiguredModel {
  const configured: ConfiguredModel = {
    id: model.id,
    api: model.api as SupportedApi,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    origin,
  };
  if (model.name !== undefined && model.name !== model.id) configured.name = model.name;
  if (model.reasoning !== undefined) configured.reasoning = model.reasoning;
  if (model.input !== undefined) configured.input = [...model.input] as ModelModality[];
  if (model.cost !== undefined) {
    configured.cost = {
      input: model.cost.input,
      output: model.cost.output,
      cacheRead: model.cost.cacheRead,
      cacheWrite: model.cost.cacheWrite,
    };
  }
  if (model.compat !== undefined) configured.compat = { ...(model.compat as unknown as Record<string, unknown>) };
  return configured;
}

// ---------------------------------------------------------------------------
// File stores: same durability pattern as FileOAuthStateStore — serialized
// write queue, tmp+rename replacement, a rejected write never poisons the chain.
// ---------------------------------------------------------------------------

/**
 * Serialized atomic writer shared by both JSON files. Writes happen at 0644 (no secrets here —
 * the key file is separate and stricter).
 */
class JsonFileWriter {
  /** Never rejects: a failed write is reported to its own caller and does not poison later writes. */
  #writes: Promise<void> = Promise.resolve();

  constructor(readonly path: string) {}

  save(content: unknown): Promise<void> {
    const write = this.#writes.catch(() => {}).then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      const temporary = `${this.path}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(temporary, JSON.stringify(content, null, 2) + "\n", { mode: 0o644 });
      await rename(temporary, this.path);
    });
    this.#writes = write.catch(() => {});
    return write;
  }
}

function readJsonFile(path: string, absent: () => never): unknown | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    absent();
  }
  try {
    return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    absent();
  }
}

/**
 * The dynamic provider rows created through the configuration surface. A file that cannot be read
 * is a hard error — silently dropping rows would pretend configured providers do not exist.
 */
export class ProvidersStore {
  readonly path: string;
  readonly #writer: JsonFileWriter;
  #providers: Map<string, StoredProvider>;

  constructor(dataDir: string) {
    this.path = join(dataDir, "model-providers.json");
    this.#writer = new JsonFileWriter(this.path);
    this.#providers = this.#load();
  }

  #load(): Map<string, StoredProvider> {
    const fail = (): never => {
      throw new ModelConfigError(
        "INVALID_PROVIDER_CONFIG",
        `Stored provider configuration could not be read: ${this.path}; fix or remove the file`,
      );
    };
    const raw = readJsonFile(this.path, fail);
    if (raw === undefined) return new Map();
    if (!isRecord(raw) || raw.version !== PROVIDERS_VERSION || !Array.isArray(raw.providers)) {
      throw new ModelConfigError(
        "INVALID_PROVIDER_CONFIG",
        `Stored provider configuration could not be read: ${this.path}; fix or remove the file`,
      );
    }
    const seen = new Set<string>();
    const providers = new Map<string, StoredProvider>();
    (raw.providers as unknown[]).forEach((entry, index) => {
      const provider = validateStoredProvider(entry, `providers[${index}]`);
      if (seen.has(provider.id)) {
        throw new ModelConfigError("INVALID_PROVIDER_CONFIG", `providers[${index}]: duplicate provider id ${provider.id}`);
      }
      seen.add(provider.id);
      providers.set(provider.id, provider);
    });
    return providers;
  }

  list(): StoredProvider[] {
    return [...this.#providers.values()];
  }

  get(id: string): StoredProvider | undefined {
    return this.#providers.get(id);
  }

  put(provider: StoredProvider): Promise<void> {
    this.#providers.set(provider.id, provider);
    return this.#save();
  }

  delete(id: string): Promise<void> {
    if (!this.#providers.delete(id)) return Promise.resolve();
    return this.#save();
  }

  #save(): Promise<void> {
    return this.#writer.save({ version: PROVIDERS_VERSION, providers: this.list() });
  }
}

/** Role assignments (`model-routing.json`); absent file means the environment-derived defaults apply. */
export class RoutingStore {
  readonly path: string;
  readonly #writer: JsonFileWriter;

  constructor(dataDir: string) {
    this.path = join(dataDir, "model-routing.json");
    this.#writer = new JsonFileWriter(this.path);
  }

  load(): ModelRoutingConfig | undefined {
    const fail = (): never => {
      throw new ModelConfigError(
        "INVALID_PROVIDER_CONFIG",
        `Stored routing configuration could not be read: ${this.path}; fix or remove the file`,
      );
    };
    const raw = readJsonFile(this.path, fail);
    if (raw === undefined) return undefined;
    if (!isRecord(raw) || raw.version !== ROUTING_VERSION) {
      throw new ModelConfigError(
        "INVALID_PROVIDER_CONFIG",
        `Stored routing configuration could not be read: ${this.path}; fix or remove the file`,
      );
    }
    return validateRouting(raw.routing);
  }

  save(routing: ModelRoutingConfig): Promise<void> {
    return this.#writer.save({ version: ROUTING_VERSION, routing });
  }
}
