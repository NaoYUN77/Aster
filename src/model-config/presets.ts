import { PROVIDERS, type ProviderId } from "../providers.js";
import type { ProviderPreset, SupportedApi } from "./types.js";
import { modelToConfigured } from "./store.js";

const OFFICIAL_CATALOG_PATHS: Record<ProviderId, string> = {
  anthropic: "/v1/models",
  openai: "/models",
  deepseek: "/models",
  google: "/models",
  xai: "/models",
  mistral: "/v1/models",
  groq: "/models",
  moonshotai: "/models",
  "moonshotai-cn": "/models",
  minimax: "/v1/models",
  zai: "/models",
  openrouter: "/models",
};

function officialPreset(id: ProviderId): ProviderPreset {
  const provider = PROVIDERS[id].create();
  const defaultModels = provider.getModels().map((model) => modelToConfigured(model, "preset"));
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
