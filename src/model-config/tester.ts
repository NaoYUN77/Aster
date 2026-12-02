import { checkedBaseUrl } from "./store.js";
import type { ProviderTestResult, SupportedApi } from "./types.js";

const TEST_TIMEOUT_MS = 10_000;
const DEFAULT_TEST_PATH = "/models";

export type ProviderTestEndpointInput = {
  readonly baseUrl: string;
  readonly catalogPath?: string;
  readonly defaultApi: SupportedApi;
  readonly apiKey?: string;
  readonly testModelId?: string;
};

export type ProviderTestEndpointOptions = {
  readonly fetch?: typeof fetch;
  readonly signal?: AbortSignal;
};

/**
 * Dry-run connectivity probe against a provider's model-listing endpoint — the same route the
 * catalog refresh and the API traffic use, so a reachable listing is a meaningful health signal.
 * Nothing is persisted and the request carries only an optional bearer credential.
 *
 * Every failure message is deliberately generic: no URL, header or credential may reach a log or
 * a chat surface through this path.
 */
export async function testProviderEndpoint(
  input: ProviderTestEndpointInput,
  options: ProviderTestEndpointOptions = {},
): Promise<ProviderTestResult> {
  const baseUrl = checkedBaseUrl(input.baseUrl, "baseUrl");

  const deadline = AbortSignal.timeout(TEST_TIMEOUT_MS);
  const signal = options.signal === undefined ? deadline : AbortSignal.any([options.signal, deadline]);
  const started = Date.now();
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(`${baseUrl}${input.catalogPath ?? DEFAULT_TEST_PATH}`, {
      method: "GET",
      // Inspect redirects instead of following them: the Authorization header must not leak to
      // another origin, and a moved endpoint is a configuration problem to fix by hand.
      redirect: "manual",
      headers: {
        accept: "application/json",
        ...(input.apiKey === undefined ? {} : { authorization: `Bearer ${input.apiKey}` }),
      },
      signal,
    });
  } catch (error) {
    const latencyMs = Date.now() - started;
    if (options.signal?.aborted) {
      return { ok: false, latencyMs, errorCode: "CANCELLED", message: "connectivity test was cancelled" };
    }
    if (deadline.aborted || (error instanceof Error && error.name === "TimeoutError")
      || (error instanceof Error && error.name === "AbortError")) {
      return { ok: false, latencyMs, errorCode: "TIMEOUT", message: "endpoint did not answer within 10 seconds" };
    }
    return { ok: false, latencyMs, errorCode: "NETWORK", message: "endpoint could not be reached" };
  }

  const latencyMs = Date.now() - started;
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    return { ok: false, latencyMs, errorCode: "REDIRECT", message: "endpoint answered with a redirect" };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return {
      ok: false,
      latencyMs,
      errorCode: `HTTP_${response.status}`,
      message: `endpoint answered with status ${response.status}`,
    };
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, latencyMs, errorCode: "PROTOCOL", message: "endpoint did not return a model list" };
  }
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data)) {
    return { ok: false, latencyMs, errorCode: "PROTOCOL", message: "endpoint did not return a model list" };
  }

  if (input.testModelId !== undefined) {
    const listed = data.some(
      (entry) => typeof entry === "object" && entry !== null && (entry as { id?: unknown }).id === input.testModelId,
    );
    if (!listed) {
      return {
        ok: false,
        latencyMs,
        discoveredModels: data.length,
        errorCode: "MODEL_NOT_FOUND",
        message: `model ${input.testModelId} not listed by endpoint`,
      };
    }
  }
  return { ok: true, latencyMs, discoveredModels: data.length };
}
