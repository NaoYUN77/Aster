import { envApiKeyAuth, type Api, type Model, type ProviderStreams } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { createModels, createProvider, type Models, type Provider } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { groqProvider } from "@earendil-works/pi-ai/providers/groq";
import { minimaxProvider } from "@earendil-works/pi-ai/providers/minimax";
import { mistralProvider } from "@earendil-works/pi-ai/providers/mistral";
import { moonshotaiProvider } from "@earendil-works/pi-ai/providers/moonshotai";
import { moonshotaiCnProvider } from "@earendil-works/pi-ai/providers/moonshotai-cn";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import { zaiProvider } from "@earendil-works/pi-ai/providers/zai";
import { ConfigurationError } from "./errors.js";
import { modelLabel, sameModel, type ModelRef } from "./model-failover.js";
import { CatalogError, fetchCatalogModels } from "./provider-catalog.js";
import {
  modelBaseUrl,
  SUPPORTED_APIS,
  type CustomModelDeclaration,
  type CustomProviderDeclaration,
  type SupportedApi,
} from "./provider-config.js";

export interface ProviderEntry {
  readonly label: string;
  readonly apiKeyEnv: string;
  readonly create: () => Provider;
}

export const PROVIDERS = {
  anthropic: { label: "Anthropic", apiKeyEnv: "ANTHROPIC_API_KEY", create: anthropicProvider },
  openai: { label: "OpenAI", apiKeyEnv: "OPENAI_API_KEY", create: openaiProvider },
  deepseek: { label: "DeepSeek", apiKeyEnv: "DEEPSEEK_API_KEY", create: deepseekProvider },
  google: { label: "Google Gemini", apiKeyEnv: "GEMINI_API_KEY", create: googleProvider },
  xai: { label: "xAI", apiKeyEnv: "XAI_API_KEY", create: xaiProvider },
  mistral: { label: "Mistral", apiKeyEnv: "MISTRAL_API_KEY", create: mistralProvider },
  groq: { label: "Groq", apiKeyEnv: "GROQ_API_KEY", create: groqProvider },
  moonshotai: { label: "Moonshot AI", apiKeyEnv: "MOONSHOT_API_KEY", create: moonshotaiProvider },
  "moonshotai-cn": { label: "Moonshot AI CN", apiKeyEnv: "MOONSHOT_API_KEY", create: moonshotaiCnProvider },
  minimax: { label: "MiniMax", apiKeyEnv: "MINIMAX_API_KEY", create: minimaxProvider },
  zai: { label: "Z.AI", apiKeyEnv: "ZAI_API_KEY", create: zaiProvider },
  openrouter: { label: "OpenRouter", apiKeyEnv: "OPENROUTER_API_KEY", create: openrouterProvider },
} as const satisfies Record<string, ProviderEntry>;

export type ProviderId = keyof typeof PROVIDERS;

export const PROVIDER_IDS = Object.keys(PROVIDERS) as ProviderId[];

export function isProviderId(value: string): value is ProviderId {
  return Object.hasOwn(PROVIDERS, value);
}

const API_IMPLEMENTATIONS: Readonly<Record<SupportedApi, () => ProviderStreams>> = {
  "openai-completions": openAICompletionsApi,
  "openai-responses": openAIResponsesApi,
  "anthropic-messages": anthropicMessagesApi,
  "google-generative-ai": googleGenerativeAIApi,
};

export function findCustomProvider(
  custom: readonly CustomProviderDeclaration[],
  id: string,
): CustomProviderDeclaration | undefined {
  return custom.find((provider) => provider.id === id);
}

export function providerApiKeyEnv(id: string, custom: readonly CustomProviderDeclaration[] = []): string | undefined {
  if (isProviderId(id)) return PROVIDERS[id].apiKeyEnv;
  return findCustomProvider(custom, id)?.apiKeyEnv;
}

function toModel(providerId: string, declaration: CustomProviderDeclaration, model: CustomModelDeclaration): Model<Api> {
  return {
    id: model.id,
    name: model.name ?? model.id,
    api: model.api,
    provider: providerId,
    baseUrl: modelBaseUrl(declaration, model.api),
    reasoning: model.reasoning ?? false,
    input: [...(model.input ?? ["text"])],
    cost: { ...model.cost },
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    ...(model.compat === undefined ? {} : { compat: model.compat }),
  };
}

export function createCustomProvider(declaration: CustomProviderDeclaration): Provider {
  const models: Model<Api>[] = declaration.models.map((model) => toModel(declaration.id, declaration, model));
  return createProvider({
    id: declaration.id,
    name: declaration.label,
    baseUrl: declaration.baseUrl,
    auth: { apiKey: envApiKeyAuth(`${declaration.label} API key`, [declaration.apiKeyEnv]) },
    models,
    ...(declaration.catalog === undefined ? {} : {
      fetchModels: async (context) => {
        const credential = context.credential;
        const apiKey = credential !== undefined && credential.type === "api_key" ? credential.key : undefined;
        const result = await fetchCatalogModels(declaration, {
          signal: context.signal,
          ...(apiKey === undefined ? {} : { apiKey }),
        });
        for (const reason of result.skipped) {
          console.error(`Provider ${declaration.id} ignored a catalog entry: ${reason}`);
        }
        return result.models;
      },
    }),
    api: Object.fromEntries(SUPPORTED_APIS.map((api) => [api, API_IMPLEMENTATIONS[api]()])),
  });
}

function providerFor(id: string, custom: readonly CustomProviderDeclaration[], source: string): Provider {
  const declaration = findCustomProvider(custom, id);
  if (declaration !== undefined) return createCustomProvider(declaration);
  const entry: ProviderEntry | undefined = isProviderId(id) ? PROVIDERS[id] : undefined;
  if (entry === undefined) {
    throw new ConfigurationError(
      source === "MODEL_PROVIDER"
        ? `MODEL_PROVIDER is not a known provider: ${id}`
        : `${source} names a provider that is not known: ${id}`,
    );
  }
  return entry.create();
}

export function createProviderModels(id: string, custom: readonly CustomProviderDeclaration[] = []): Models {
  const models = createModels();
  models.setProvider(providerFor(id, custom, "MODEL_PROVIDER"));
  return models;
}

export function createModelPool(
  primary: string,
  fallbacks: readonly ModelRef[],
  custom: readonly CustomProviderDeclaration[] = [],
): Models {
  const models = createModels();
  const providers = [...new Set([primary, ...fallbacks.map((fallback) => fallback.provider)])];
  for (const id of providers) {
    models.setProvider(providerFor(id, custom, id === primary ? "MODEL_PROVIDER" : "MODEL_FALLBACKS"));
  }
  return models;
}

export async function refreshProviderCatalog(
  models: Models,
  providerId: string,
  declaration: CustomProviderDeclaration,
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  if (declaration.catalog === undefined) return;
  const result = await models.refresh({
    providers: [providerId],
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (result.aborted) {
    throw new ConfigurationError(`Model catalog for provider ${providerId} was not fetched: the request was cancelled`);
  }
  const failure: unknown = result.errors.get(providerId);
  if (failure === undefined) return;
  const detail = failure instanceof CatalogError ? failure.message : "the endpoint did not answer as expected";
  throw new ConfigurationError(`Model catalog for provider ${providerId} could not be read: ${detail}`);
}

export async function refreshProviderCatalogs(
  models: Models,
  primary: string,
  fallbacks: readonly ModelRef[],
  custom: readonly CustomProviderDeclaration[],
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  const providers = [...new Set([primary, ...fallbacks.map((fallback) => fallback.provider)])];
  for (const id of providers) {
    const declaration = findCustomProvider(custom, id);
    if (declaration !== undefined) await refreshProviderCatalog(models, id, declaration, options);
  }
}

export function requireModel(
  models: Models,
  provider: string,
  modelId: string,
  source = "MODEL_PROVIDER",
): void {
  if (models.getModel(provider, modelId)) return;
  const examples = models.getModels(provider).slice(0, 5).map((model) => model.id);
  const hint = examples.length > 0 ? `; examples: ${examples.join(", ")}` : "";
  if (source === "MODEL_PROVIDER") {
    throw new ConfigurationError(`Unknown MODEL_ID "${modelId}" for MODEL_PROVIDER=${provider}${hint}`);
  }
  throw new ConfigurationError(`Unknown MODEL_ID "${modelId}" in ${source} for provider ${provider}${hint}`);
}

export function resolveModelChain(
  models: Models,
  primary: ModelRef,
  fallbacks: readonly ModelRef[] = [],
): Model<Api>[] {
  const chain: Model<Api>[] = [];
  for (const [index, ref] of [primary, ...fallbacks].entries()) {
    const model = models.getModel(ref.provider, ref.modelId);
    if (model === undefined) {
      requireModel(models, ref.provider, ref.modelId, index === 0 ? "MODEL_PROVIDER" : "MODEL_FALLBACKS");
      continue;
    }
    if (chain.some((known) => sameModel(known, ref))) continue;
    chain.push(model);
  }
  const first = chain[0]!;
  for (const model of chain.slice(1)) {
    if (model.contextWindow < first.contextWindow) {
      throw new ConfigurationError(
        `MODEL_FALLBACKS model ${modelLabel(model)} has a smaller context window `
        + `(${model.contextWindow}) than the primary (${first.contextWindow}); it cannot take over safely`,
      );
    }
  }
  if (fallbacks.length > 0 && chain.length < 2) {
    throw new ConfigurationError("MODEL_FALLBACKS must add at least one model besides the primary");
  }
  return chain;
}
