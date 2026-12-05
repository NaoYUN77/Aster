import { isIP } from "node:net";
import {
  checkedTimeout,
  hasUnpairedSurrogate,
  isRecord,
  postProviderJson,
  providerText,
  requireApiKey,
  upstreamStatus,
  UpstreamError,
  type UpstreamErrors,
} from "./web-http-shared.js";

const DEEPSEEK_FETCH_URL = "https://api.deepseek.com/v1/tools/fetch";
const MAX_URL_CHARS = 8_192;
const MAX_TITLE_CHARS = 1_000;
const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_OUTPUT_BYTES = 24 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;

export type WebFetchInput = {
  readonly url: string;
};

export type WebFetchOutput = {
  readonly ok: true;
  readonly provider: "deepseek";
  readonly url: string;
  readonly title: string;
  readonly content: string;
  readonly truncated: boolean;
};

export type WebFetchErrorCode =
  | "INVALID_ARGUMENT"
  | "BUSY"
  | "UPSTREAM_REQUEST_REJECTED"
  | "PROVIDER_AUTH_FAILED"
  | "PROVIDER_BALANCE_REQUIRED"
  | "FETCH_BLOCKED"
  | "CONTENT_UNAVAILABLE"
  | "RATE_LIMITED"
  | "PROVIDER_UNAVAILABLE"
  | "UPSTREAM_HTTP_ERROR"
  | "NETWORK_ERROR"
  | "TIMEOUT"
  | "CANCELLED"
  | "UPSTREAM_PROTOCOL_ERROR"
  | "RESULT_TOO_LARGE";

export type WebFetchFailure = {
  readonly ok: false;
  readonly error: {
    readonly code: WebFetchErrorCode;
    readonly message: string;
    readonly retryable: boolean;
  };
};

export class WebFetchError extends UpstreamError<WebFetchErrorCode> {
  constructor(code: WebFetchErrorCode, message: string, retryable = false) {
    super(code, message, retryable);
    this.name = "WebFetchError";
  }

  failure(): WebFetchFailure {
    return { ok: false, error: { code: this.code, message: this.message, retryable: this.retryable } };
  }
}

type WebFetchOptions = {
  readonly apiKey?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
  /** Tests replace the provider endpoint without making it a deployment setting. */
  readonly endpoint?: string;
};

const invalidInput = (message: string) => new WebFetchError("INVALID_ARGUMENT", message);

const errors: UpstreamErrors<WebFetchError> = {
  isOwn: (error): error is WebFetchError => error instanceof WebFetchError,
  cancelled: () => new WebFetchError("CANCELLED", "Web fetch was cancelled."),
  timeout: () => new WebFetchError("TIMEOUT", "Web fetch timed out.", true),
  unreachable: () => new WebFetchError("NETWORK_ERROR", "Web fetch could not reach the provider.", true),
  unreadable: () => new WebFetchError("NETWORK_ERROR", "Web fetch response could not be read.", true),
  tooLarge: () => new WebFetchError("RESULT_TOO_LARGE", "Web fetch response exceeds the size limit."),
  protocol: () => new WebFetchError("UPSTREAM_PROTOCOL_ERROR", "Web fetch provider returned an invalid response."),
  http: (status) => upstreamStatus(
    status,
    (code, message, retryable) => new WebFetchError(code as WebFetchErrorCode, message, retryable),
    "Web fetch",
    (code) => code === 403
      ? new WebFetchError("FETCH_BLOCKED", "Web fetch was blocked by the provider safety policy.")
      : code === 404
        ? new WebFetchError("CONTENT_UNAVAILABLE", "The page did not provide fetchable content.")
        : undefined,
  ),
};

export function parseWebFetchInput(value: unknown): Required<WebFetchInput> {
  if (!isRecord(value)) throw invalidInput("Arguments must be an object.");
  const unknown = Object.keys(value).find((key) => key !== "url");
  if (unknown !== undefined) throw invalidInput(`Unknown argument: ${unknown}.`);
  if (typeof value.url !== "string") throw invalidInput("url must be a string.");
  const raw = value.url.trim();
  if (!raw) throw invalidInput("url must not be empty.");
  if (hasUnpairedSurrogate(raw) || [...raw].length > MAX_URL_CHARS) {
    throw invalidInput(`url must be valid Unicode and at most ${MAX_URL_CHARS} characters.`);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalidInput("url must be an absolute public HTTP(S) URL.");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if ((url.protocol !== "https:" && url.protocol !== "http:")
    || url.username || url.password || url.port
    || !hostname || isIP(hostname) !== 0
    || hostname === "localhost" || hostname.endsWith(".localhost")
    || hostname.endsWith(".local") || hostname.endsWith(".internal")) {
    throw invalidInput("url must be an absolute public HTTP(S) URL without credentials, a custom port, or an IP-literal host.");
  }
  const normalized = url.toString();
  if ([...normalized].length > MAX_URL_CHARS) {
    throw invalidInput(`url must be at most ${MAX_URL_CHARS} characters after normalization.`);
  }
  return { url: normalized };
}

export async function fetchWeb(input: unknown, options: WebFetchOptions = {}): Promise<WebFetchOutput> {
  const parsed = parseWebFetchInput(input);
  const apiKey = requireApiKey(options.apiKey, () => new WebFetchError("PROVIDER_AUTH_FAILED", "Web fetch credentials are not configured."));
  const timeoutMs = checkedTimeout(options.timeoutMs, DEFAULT_TIMEOUT_MS, () => new WebFetchError("INVALID_ARGUMENT", "Web fetch timeout is invalid."));
  const raw = await postProviderJson(errors, {
    endpoint: options.endpoint ?? DEEPSEEK_FETCH_URL,
    apiKey,
    body: { url: parsed.url },
    timeoutMs,
    maxResponseBytes: MAX_RESPONSE_BYTES,
    signal: options.signal,
    fetch: options.fetch,
  });
  return normalizeResponse(raw, parsed.url);
}

function normalizeResponse(value: unknown, url: string): WebFetchOutput {
  if (!isRecord(value) || typeof value.title !== "string" || typeof value.content !== "string"
    || hasUnpairedSurrogate(value.title) || hasUnpairedSurrogate(value.content)
    || [...value.title].length > MAX_TITLE_CHARS) throw errors.protocol();
  const title = providerText(value.title);
  const content = value.content
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .trim();
  if (title === undefined || !content) throw errors.protocol();
  const full: WebFetchOutput = { ok: true, provider: "deepseek", url, title, content, truncated: false };
  if (Buffer.byteLength(JSON.stringify(full)) <= MAX_OUTPUT_BYTES) return full;

  const bounded = { ...full, content: "", truncated: true };
  let remaining = MAX_OUTPUT_BYTES - Buffer.byteLength(JSON.stringify(bounded));
  if (remaining <= 0) throw new WebFetchError("RESULT_TOO_LARGE", "Web fetch metadata exceeds the output limit.");
  let excerpt = "";
  for (const character of content) {
    const encoded = JSON.stringify(character);
    const bytes = Buffer.byteLength(encoded) - 2;
    if (bytes > remaining) break;
    excerpt += character;
    remaining -= bytes;
  }
  return { ...bounded, content: excerpt.trimEnd() };
}
