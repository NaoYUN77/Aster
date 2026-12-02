import { PROVIDERS, type ProviderId } from "../providers.js";
import type { ProviderPreset, SupportedApi } from "./types.js";
import { modelToConfigured } from "./store.js";

/**
 * Provider presets: the card list the configuration surface offers when a new provider is added.
 *
 * The twelve official entries are not re-declared here — they are derived from the same
 * `PROVIDERS` factories the runtime pool uses, so the preset's base URL, label and static model
 * catalog are always exactly what the provider will stream against. `ollama`, `custom-openai`
 * and `custom-anthropic` are the gateway/local shells: no built-in models, catalog-driven.
 */

/**
 * Where each vendor's model-listing endpoint hangs off the provider's own `baseUrl`. The OpenAI
 * and Gemini clients carry their version segment inside the base URL (`/v1`, `/v1beta`), so the
 * catalog path is bare; the Anthropic client adds the version itself, so Anthropic-family bases
 * need it here. Verified against the factory `baseUrl`s in `PROVIDERS`.
 */
const OFFICIAL_CATALOG_PATHS: Record<ProviderId, string> = {
  anthropic: "/v1/models",      // baseUrl https://api.anthropic.com (root)
  openai: "/models",            // baseUrl https://api.openai.com/v1
  deepseek: "/models",          // baseUrl https://api.deepseek.com
  google: "/models",            // baseUrl https://generativelanguage.googleapis.com/v1beta
  xai: "/models",               // baseUrl https://api.x.ai/v1
  mistral: "/v1/models",        // baseUrl https://api.mistral.ai (root)
  groq: "/models",              // baseUrl https://api.groq.com/openai/v1
  moonshotai: "/models",        // baseUrl https://api.moonshot.ai/v1
  "moonshotai-cn": "/models",   // baseUrl https://api.moonshot.cn/v1
  minimax: "/v1/models",        // baseUrl https://api.minimax.io/anthropic (Anthropic gateway root)
  zai: "/models",               // baseUrl https://api.z.ai/api/coding/paas/v4
  openrouter: "/models",        // baseUrl https://openrouter.ai/api/v1
};

function officialPreset(id: ProviderId): ProviderPreset {
  const provider = PROVIDERS[id].create();
  const defaultModels = provider.getModels().map((model) => modelToConfigured(model, "preset"));
  // The wire protocols this preset's catalog actually uses; the first model's protocol is the
  // default because built-in catalogs are ordered by importance.
  const supportedApis = [...new Set(defaultModels.map((model) => model.api))];
  return {
    presetId: id,
    label: provider.name || PROVIDERS[id].label,
    category: "official",
    defaultApi: defaultModels[0]?.api ?? "openai-completions",
    supportedApis: supportedApis.length > 0 ? supportedApis : ["openai-completions"],
    defaultBaseUrl: provider.baseUrl ?? "",
    defaultAuthType: "api_key",
    supportsCatalogFetch: true,
    defaultCatalogPath: OFFICIAL_CATALOG_PATHS[id],
    defaultModels,
  };
}

function gatewayPreset(
  presetId: string,
  label: string,
  category: ProviderPreset["category"],
  defaultBaseUrl: string,
  defaultApi: SupportedApi,
  supportedApis: SupportedApi[],
  defaultAuthType: "api_key" | "none",
  defaultCatalogPath: string,
): ProviderPreset {
  return {
    presetId,
    label,
    category,
    defaultApi,
    supportedApis,
    defaultBaseUrl,
    defaultAuthType,
    supportsCatalogFetch: true,
    defaultCatalogPath,
    defaultModels: [],
  };
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  ...(Object.keys(PROVIDERS) as ProviderId[]).map(officialPreset),
  gatewayPreset(
    "ollama", "Ollama (local)", "local",
    "http://127.0.0.1:11434/v1", "openai-completions", ["openai-completions"], "none", "/models",
  ),
  // Gateways ship an empty base URL: the form must collect the address before a record is saved.
  gatewayPreset(
    "custom-openai", "Custom OpenAI-compatible", "gateway",
    "", "openai-completions", ["openai-completions", "openai-responses"], "api_key", "/models",
  ),
  gatewayPreset(
    "custom-anthropic", "Custom Anthropic-compatible", "gateway",
    "", "anthropic-messages", ["anthropic-messages"], "api_key", "/v1/models",
  ),
];

const BY_ID = new Map(PROVIDER_PRESETS.map((preset) => [preset.presetId, preset]));

export function getPreset(presetId: string): ProviderPreset | undefined {
  return BY_ID.get(presetId);
}
