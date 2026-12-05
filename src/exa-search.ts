import {
  checkedTimeout,
  hasUnpairedSurrogate,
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

const EXA_SEARCH_URL = "https://api.exa.ai/search";
/**
 * The public base price covers up to 10 results; every result above that is billed separately, so
 * the tool never asks for more.
 */
const MAX_RESULTS = 10;
const DEFAULT_MAX_RESULTS = 5;
const MAX_QUERY_CHARS = 128;
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_OUTPUT_BYTES = 24 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;
/** Exa's balanced default: it may fetch page content at query time, which highlights need. */
const SEARCH_TYPE = "auto";
const SNIPPET_JOINER = " … ";

export type ExaSearchInput = {
  readonly query: string;
  readonly maxResults?: number;
};

export type ExaSearchResult = {
  readonly rank: number;
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly publishedAt: string | null;
};

/** How the results were produced, written by the provider to be shown to a model. */
export type ExaSearchNotice = {
  readonly code: string;
  readonly message: string;
};

export type ExaSearchOutput = {
  readonly ok: true;
  readonly provider: "exa";
  readonly query: string;
  readonly results: readonly ExaSearchResult[];
  readonly notices: readonly ExaSearchNotice[];
};

export type ExaSearchErrorCode =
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

export type ExaSearchFailure = {
  readonly ok: false;
  readonly error: {
    readonly code: ExaSearchErrorCode;
    readonly message: string;
    readonly retryable: boolean;
  };
};

export class ExaSearchError extends UpstreamError<ExaSearchErrorCode> {
  constructor(code: ExaSearchErrorCode, message: string, retryable = false) {
    super(code, message, retryable);
    this.name = "ExaSearchError";
  }

  failure(): ExaSearchFailure {
    return { ok: false, error: { code: this.code, message: this.message, retryable: this.retryable } };
  }
}

type ExaSearchOptions = {
  readonly apiKey?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
  /** Tests replace the provider endpoint without making it a deployment setting. */
  readonly endpoint?: string;
};

const invalidInput = (message: string) => new ExaSearchError("INVALID_ARGUMENT", message);

const errors: UpstreamErrors<ExaSearchError> = {
  isOwn: (error): error is ExaSearchError => error instanceof ExaSearchError,
  cancelled: () => new ExaSearchError("CANCELLED", "Exa search was cancelled."),
  timeout: () => new ExaSearchError("TIMEOUT", "Exa search timed out.", true),
  unreachable: () => new ExaSearchError("NETWORK_ERROR", "Exa search could not reach the provider.", true),
  unreadable: () => new ExaSearchError("NETWORK_ERROR", "Exa search response could not be read.", true),
  tooLarge: () => new ExaSearchError("RESULT_TOO_LARGE", "Exa search response exceeds the size limit."),
  protocol: () => new ExaSearchError("UPSTREAM_PROTOCOL_ERROR", "Exa search provider returned an invalid response."),
  http: (status) => upstreamStatus(
    status,
    (code, message, retryable) => new ExaSearchError(code as ExaSearchErrorCode, message, retryable),
    "Exa search",
    // Vendor meanings: 402 out of credits or over a spending budget; 403 a blocked team.
    (code) => code === 402
      ? new ExaSearchError("PROVIDER_BALANCE_REQUIRED", "Exa search account credits are exhausted.")
      : undefined,
  ),
};

export function parseExaSearchInput(value: unknown): Required<ExaSearchInput> {
  return searchArgs(
    value,
    { maxQueryChars: MAX_QUERY_CHARS, maxResults: MAX_RESULTS, defaultMaxResults: DEFAULT_MAX_RESULTS },
    invalidInput,
  );
}

export async function searchExa(input: unknown, options: ExaSearchOptions = {}): Promise<ExaSearchOutput> {
  const parsed = parseExaSearchInput(input);
  const apiKey = requireApiKey(options.apiKey, () => new ExaSearchError("PROVIDER_AUTH_FAILED", "Exa search credentials are not configured."));
  const timeoutMs = checkedTimeout(options.timeoutMs, DEFAULT_TIMEOUT_MS, () => new ExaSearchError("INVALID_ARGUMENT", "Exa search timeout is invalid."));
  const raw = await postProviderJson(errors, {
    endpoint: options.endpoint ?? EXA_SEARCH_URL,
    apiKey,
    body: {
      query: parsed.query,
      type: SEARCH_TYPE,
      numResults: parsed.maxResults,
      contents: { highlights: true },
    },
    timeoutMs,
    maxResponseBytes: MAX_RESPONSE_BYTES,
    signal: options.signal,
    fetch: options.fetch,
  });
  const output = normalizeResponse(raw, parsed.query, parsed.maxResults);
  if (Buffer.byteLength(JSON.stringify(output)) > MAX_OUTPUT_BYTES) {
    throw new ExaSearchError("RESULT_TOO_LARGE", "Exa search results exceed the output limit.");
  }
  return output;
}

function normalizeResponse(value: unknown, query: string, maxResults: number): ExaSearchOutput {
  // A synthesis search answers with prose instead of a result list; this tool only asks for
  // `type:"auto"`, so a response without `results` is not the answer it requested.
  if (!isRecord(value) || !Array.isArray(value.results)) throw errors.protocol();
  const results = value.results.slice(0, maxResults).map((candidate, index): ExaSearchResult => {
    if (!isRecord(candidate)) throw errors.protocol();
    const title = providerText(candidate.title);
    const url = safeProviderUrl(candidate.url);
    const snippet = highlights(candidate.highlights);
    const publishedAt = publishedDate(candidate.publishedDate);
    if (title === undefined || url === undefined || snippet === undefined || publishedAt === undefined) {
      throw errors.protocol();
    }
    return { rank: index + 1, title, url, snippet, publishedAt };
  });
  return { ok: true, provider: "exa", query, results, notices: notices(value.notices) };
}

/**
 * Snippets come from the provider's highlights, which it picks per page; the tool asks for no other
 * content, so a result without them is a normal result with no snippet.
 */
function highlights(value: unknown): string | undefined {
  if (value === undefined) return "";
  if (!Array.isArray(value)) return undefined;
  const texts: string[] = [];
  for (const highlight of value) {
    const text = providerText(highlight);
    if (typeof highlight !== "string" || text === undefined) return undefined;
    if (text !== "") texts.push(text);
  }
  return texts.join(SNIPPET_JOINER);
}

/**
 * Notices describe how the results were produced — for example that query restrictions matched
 * nothing and were relaxed — so they belong with the results the model reads. An empty or absent
 * code or message says less but is still a notice the provider chose to send, so it normalizes to
 * `""` instead of failing a response whose results are intact.
 */
function notices(value: unknown): ExaSearchNotice[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw errors.protocol();
  return value.map((candidate): ExaSearchNotice => {
    if (!isRecord(candidate)) throw errors.protocol();
    const code = candidate.code === undefined ? "" : providerText(candidate.code);
    const message = candidate.message === undefined ? "" : providerText(candidate.message);
    if (code === undefined || message === undefined) throw errors.protocol();
    return { code, message };
  });
}

/**
 * Exa documents `YYYY-MM-DDTHH:mm:ss.sssZ`; a zero offset is accepted too and everything normalizes
 * to UTC. Absent, null and empty dates stay unknown instead of becoming an invented time.
 */
function publishedDate(value: unknown): string | null | undefined {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || hasUnpairedSurrogate(value)) return undefined;
  return utcIsoDate(value, true);
}
