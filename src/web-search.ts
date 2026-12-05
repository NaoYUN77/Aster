import {
  checkedTimeout,
  isRecord,
  postProviderJson,
  providerText,
  requireApiKey,
  safeProviderUrl,
  searchArgs,
  upstreamStatus,
  UpstreamError,
  utcIsoDate,
  type UpstreamErrors,
} from "./web-http-shared.js";

const DEEPSEEK_SEARCH_URL = "https://api.deepseek.com/v1/tools/search";
const DEFAULT_MAX_RESULTS = 5;
const MAX_RESULTS = 10;
const MAX_QUERY_CHARS = 128;
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_OUTPUT_BYTES = 24 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;

export type WebSearchInput = {
  readonly query: string;
  readonly maxResults?: number;
};

export type WebSearchResult = {
  readonly rank: number;
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly summary: string;
  readonly siteName: string | null;
  readonly publishedAt: string | null;
};

export type WebSearchOutput = {
  readonly ok: true;
  readonly provider: "deepseek";
  readonly query: string;
  readonly results: readonly WebSearchResult[];
};

export type WebSearchErrorCode =
  | "INVALID_ARGUMENT"
  | "BUSY"
  | "UPSTREAM_REQUEST_REJECTED"
  | "PROVIDER_AUTH_FAILED"
  | "PROVIDER_BALANCE_REQUIRED"
  | "RATE_LIMITED"
  | "PROVIDER_UNAVAILABLE"
  | "UPSTREAM_HTTP_ERROR"
  | "NETWORK_ERROR"
  | "TIMEOUT"
  | "CANCELLED"
  | "UPSTREAM_PROTOCOL_ERROR"
  | "RESULT_TOO_LARGE";

export type WebSearchFailure = {
  readonly ok: false;
  readonly error: {
    readonly code: WebSearchErrorCode;
    readonly message: string;
    readonly retryable: boolean;
  };
};

export class WebSearchError extends UpstreamError<WebSearchErrorCode> {
  constructor(code: WebSearchErrorCode, message: string, retryable = false) {
    super(code, message, retryable);
    this.name = "WebSearchError";
  }

  failure(): WebSearchFailure {
    return { ok: false, error: { code: this.code, message: this.message, retryable: this.retryable } };
  }
}

type WebSearchOptions = {
  readonly apiKey?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
  /** Tests replace the provider endpoint without making it a deployment setting. */
  readonly endpoint?: string;
};

const invalidInput = (message: string) => new WebSearchError("INVALID_ARGUMENT", message);

const errors: UpstreamErrors<WebSearchError> = {
  isOwn: (error): error is WebSearchError => error instanceof WebSearchError,
  cancelled: () => new WebSearchError("CANCELLED", "Web search was cancelled."),
  timeout: () => new WebSearchError("TIMEOUT", "Web search timed out.", true),
  unreachable: () => new WebSearchError("NETWORK_ERROR", "Web search could not reach the provider.", true),
  unreadable: () => new WebSearchError("NETWORK_ERROR", "Web search response could not be read.", true),
  tooLarge: () => new WebSearchError("RESULT_TOO_LARGE", "Web search response exceeds the size limit."),
  protocol: () => new WebSearchError("UPSTREAM_PROTOCOL_ERROR", "Web search provider returned an invalid response."),
  http: (status) => upstreamStatus(
    status,
    (code, message, retryable) => new WebSearchError(code as WebSearchErrorCode, message, retryable),
    "Web search",
  ),
};

export function parseWebSearchInput(value: unknown): Required<WebSearchInput> {
  return searchArgs(
    value,
    { maxQueryChars: MAX_QUERY_CHARS, maxResults: MAX_RESULTS, defaultMaxResults: DEFAULT_MAX_RESULTS },
    invalidInput,
  );
}

export async function searchWeb(input: unknown, options: WebSearchOptions = {}): Promise<WebSearchOutput> {
  const parsed = parseWebSearchInput(input);
  const apiKey = requireApiKey(options.apiKey, () => new WebSearchError("PROVIDER_AUTH_FAILED", "Web search credentials are not configured."));
  const timeoutMs = checkedTimeout(options.timeoutMs, DEFAULT_TIMEOUT_MS, () => new WebSearchError("INVALID_ARGUMENT", "Web search timeout is invalid."));
  const raw = await postProviderJson(errors, {
    endpoint: options.endpoint ?? DEEPSEEK_SEARCH_URL,
    apiKey,
    body: { query: parsed.query, count: parsed.maxResults, need_content: false },
    timeoutMs,
    maxResponseBytes: MAX_RESPONSE_BYTES,
    signal: options.signal,
    fetch: options.fetch,
  });
  const output = normalizeResponse(raw, parsed.query, parsed.maxResults);
  if (Buffer.byteLength(JSON.stringify(output)) > MAX_OUTPUT_BYTES) {
    throw new WebSearchError("RESULT_TOO_LARGE", "Web search results exceed the output limit.");
  }
  return output;
}

function normalizeResponse(value: unknown, query: string, maxResults: number): WebSearchOutput {
  if (!isRecord(value) || !Array.isArray(value.results)) throw errors.protocol();
  const results = value.results.slice(0, maxResults).map((candidate, index): WebSearchResult => {
    if (!isRecord(candidate)) throw errors.protocol();
    const title = providerText(candidate.title);
    const url = safeProviderUrl(candidate.url);
    const snippet = providerText(candidate.snippet);
    const summary = candidate.summary === undefined ? "" : providerText(candidate.summary);
    const siteName = nullableText(candidate.site_name);
    const publishedAt = nullableDate(candidate.date);
    if (title === undefined || url === undefined || snippet === undefined || summary === undefined
      || siteName === undefined || publishedAt === undefined) throw errors.protocol();
    return { rank: index + 1, title, url, snippet, summary, siteName, publishedAt };
  });
  return { ok: true, provider: "deepseek", query, results };
}

function nullableText(value: unknown): string | null | undefined {
  if (value === null) return null;
  return providerText(value);
}

function nullableDate(value: unknown): string | null | undefined {
  if (value === null || value === "") return null;
  if (typeof value !== "string") return undefined;
  return utcIsoDate(value);
}
