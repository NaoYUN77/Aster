import { isRecord, hasUnpairedSurrogate } from "./records.js";
import { parseStrictJson } from "./strict-json.js";

export { isRecord, hasUnpairedSurrogate };

/**
 * Error base for the upstream provider tools (web search, web fetch, Exa search). Each tool
 * subclasses it with its own error-code union and `name`; the `failure` envelope is identical.
 */
export class UpstreamError<C extends string = string> extends Error {
  readonly code: C;
  readonly retryable: boolean;

  constructor(code: C, message: string, retryable = false) {
    super(message);
    this.code = code;
    this.retryable = retryable;
  }

  failure() {
    return { ok: false as const, error: { code: this.code, message: this.message, retryable: this.retryable } };
  }
}

/**
 * How a provider tool turns aborts, statuses and malformed bodies into its own error type. Keeping
 * the mapping per-tool preserves each tool's error vocabulary and messages.
 */
export type UpstreamErrors<E extends Error> = {
  /** The tool's own error instances must pass through unmapped. */
  readonly isOwn: (error: unknown) => error is E;
  readonly cancelled: () => E;
  readonly timeout: () => E;
  readonly unreachable: () => E;
  readonly unreadable: () => E;
  readonly tooLarge: () => E;
  readonly protocol: () => E;
  readonly http: (status: number) => E;
};

export type ProviderRequest = {
  readonly endpoint: string;
  readonly apiKey: string;
  readonly body: unknown;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly signal?: AbortSignal;
  readonly fetch?: typeof fetch;
};

/**
 * One authenticated POST with a bounded JSON answer. Redirects are never followed so the bearer
 * token cannot leak to another origin; an external abort wins over the per-call deadline.
 */
export async function postProviderJson<E extends Error>(
  errors: UpstreamErrors<E>,
  options: ProviderRequest,
): Promise<unknown> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), options.timeoutMs);
  const signal = options.signal === undefined
    ? deadline.signal
    : AbortSignal.any([options.signal, deadline.signal]);
  try {
    let response: Response;
    try {
      response = await (options.fetch ?? fetch)(options.endpoint, {
        method: "POST",
        redirect: "manual",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${options.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(options.body),
        signal,
      });
    } catch (error) {
      if (options.signal?.aborted) throw errors.cancelled();
      if (deadline.signal.aborted) throw errors.timeout();
      if (errors.isOwn(error)) throw error;
      throw errors.unreachable();
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw errors.http(response.status);
    }
    return await readBoundedJson(response, signal, options.maxResponseBytes, errors).catch((error: unknown) => {
      if (options.signal?.aborted) throw errors.cancelled();
      if (deadline.signal.aborted) throw errors.timeout();
      throw error;
    });
  } finally {
    clearTimeout(timer);
  }
}

/** Streams the body with a hard byte cap; a lying content-length cannot raise it. */
export async function readBoundedJson<E extends Error>(
  response: Response,
  signal: AbortSignal,
  maxBytes: number,
  errors: Pick<UpstreamErrors<E>, "isOwn" | "unreadable" | "tooLarge" | "protocol">,
): Promise<unknown> {
  const length = response.headers.get("content-length");
  if (length !== null && Number(length) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw errors.tooLarge();
  }
  if (response.body === null) throw errors.protocol();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel().catch(() => {});
        throw errors.tooLarge();
      }
      chunks.push(value);
    }
  } catch (error) {
    if (errors.isOwn(error)) throw error;
    if (signal.aborted) throw signal.reason;
    throw errors.unreadable();
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return parseStrictJson(bytes, maxBytes);
  } catch {
    throw errors.protocol();
  }
}

/**
 * Maps an upstream HTTP status onto the shared error vocabulary. `extra` intercepts the codes a
 * provider gives its own meaning (a 403 block page, a 404 with no content).
 */
export function upstreamStatus<E>(
  status: number,
  make: (code: string, message: string, retryable?: boolean) => E,
  name: string,
  extra?: (status: number) => E | undefined,
): E {
  const special = extra?.(status);
  if (special !== undefined) return special;
  if (status === 400 || status === 413) return make("UPSTREAM_REQUEST_REJECTED", `${name} request was rejected.`);
  if (status === 401) return make("PROVIDER_AUTH_FAILED", `${name} authentication failed.`);
  if (status === 402) return make("PROVIDER_BALANCE_REQUIRED", `${name} account balance is insufficient.`);
  if (status === 429) return make("RATE_LIMITED", `${name} rate limit exceeded.`, true);
  if (status === 408 || status >= 500) return make("PROVIDER_UNAVAILABLE", `${name} provider is temporarily unavailable.`, true);
  return make("UPSTREAM_HTTP_ERROR", `${name} provider returned an unexpected status.`);
}

export function requireApiKey<E>(apiKey: string | undefined, missing: () => E): string {
  const key = apiKey?.trim();
  if (key === undefined || key === "") throw missing();
  return key;
}

export function checkedTimeout<E>(timeoutMs: number | undefined, fallback: number, invalid: () => E): number {
  const value = timeoutMs ?? fallback;
  if (!Number.isInteger(value) || value < 1 || value > 300_000) throw invalid();
  return value;
}

/** The `{query, maxResults}` argument shape both search tools accept. */
export function searchArgs<E>(
  value: unknown,
  limits: { readonly maxQueryChars: number; readonly maxResults: number; readonly defaultMaxResults: number },
  invalid: (message: string) => E,
): { readonly query: string; readonly maxResults: number } {
  if (!isRecord(value)) throw invalid("Arguments must be an object.");
  const unknown = Object.keys(value).find((key) => key !== "query" && key !== "maxResults");
  if (unknown !== undefined) throw invalid(`Unknown argument: ${unknown}.`);
  if (typeof value.query !== "string") throw invalid("query must be a string.");
  const query = value.query.trim();
  if (!query) throw invalid("query must not be empty.");
  if (hasUnpairedSurrogate(query)) throw invalid("query must contain valid Unicode text.");
  if ([...query].length > limits.maxQueryChars) {
    throw invalid(`query must be at most ${limits.maxQueryChars} characters.`);
  }
  const maxResults = Object.hasOwn(value, "maxResults") ? value.maxResults : limits.defaultMaxResults;
  if (!Number.isInteger(maxResults) || (maxResults as number) < 1 || (maxResults as number) > limits.maxResults) {
    throw invalid(`maxResults must be an integer between 1 and ${limits.maxResults}.`);
  }
  return { query, maxResults: maxResults as number };
}

/** Collapses provider text to a single line; non-strings and broken Unicode are rejected. */
export function providerText(value: unknown): string | undefined {
  if (typeof value !== "string" || hasUnpairedSurrogate(value)) return undefined;
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
}

/** An http(s) URL without embedded credentials; anything else is not a link the model may open. */
export function safeProviderUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

const ISO_UTC = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(?:Z|\+00:00)$/;
const ISO_UTC_OFFSET_ZERO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(?:Z|\+00:00|-00:00)$/;

/**
 * Validates an ISO-8601 UTC timestamp and normalizes it. `negativeZero` additionally accepts the
 * `-00:00` offset some providers emit.
 */
export function utcIsoDate(value: string, negativeZero = false): string | undefined {
  const match = (negativeZero ? ISO_UTC_OFFSET_ZERO : ISO_UTC).exec(value);
  if (match === null) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()
    || hour > 23 || minute > 59 || second > 59) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? undefined : date.toISOString();
}

/** An output cap measured on the JSON the tool hands back. */
export function fitsOutputBytes(value: unknown, maxBytes: number): boolean {
  return Buffer.byteLength(JSON.stringify(value)) <= maxBytes;
}
