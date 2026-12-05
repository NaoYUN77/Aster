import { clip, isRecord } from "../records.js";
import { ConnectorError } from "./errors.js";

export { clip, isRecord };

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export type ConnectorFetchOptions = {
  readonly fetch: typeof fetch;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  /** Treat 404 as the caller's requested resource missing. */
  readonly notFound?: boolean;
};

/**
 * One bounded JSON request. Errors are mapped by status only; the provider's body and headers are
 * never included in the error, the tool result or a log.
 */
export async function connectorJson(
  url: string,
  init: RequestInit,
  options: ConnectorFetchOptions,
): Promise<unknown> {
  const response = await connectorResponse(url, init, options);
  const text = await responseText(response);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ConnectorError("CONNECTOR_UPSTREAM_UNAVAILABLE", "connector upstream returned invalid JSON");
  }
}

/**
 * A write request that may legitimately return an empty body (202/204). JSON is parsed when
 * present; the caller only ever returns its own confirmation text to the model.
 */
export async function connectorWrite(
  url: string,
  init: RequestInit,
  options: ConnectorFetchOptions,
): Promise<unknown> {
  const response = await connectorResponse(url, init, options);
  const text = await responseText(response);
  if (text.trim() === "") return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ConnectorError("CONNECTOR_UPSTREAM_UNAVAILABLE", "connector upstream returned invalid JSON");
  }
}

/** Bounded plain-text request, used for Google Docs export; the body is never binary. */
export async function connectorText(
  url: string,
  init: RequestInit,
  options: ConnectorFetchOptions,
): Promise<string> {
  return responseText(await connectorResponse(url, init, options));
}

async function connectorResponse(url: string, init: RequestInit, options: ConnectorFetchOptions): Promise<Response> {
  const timeout = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
  let response: Response;
  try {
    response = await options.fetch(url, { ...init, signal });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new ConnectorError("CONNECTOR_UPSTREAM_UNAVAILABLE", "connector upstream is unavailable");
  }
  if (!response.ok) {
    if (response.status === 401) throw new ConnectorError("CONNECTOR_AUTH_EXPIRED", "connector authorization expired; reauthorize it");
    if (response.status === 403) {
      const remaining = response.headers.get("x-ratelimit-remaining");
      if (remaining === "0") throw new ConnectorError("CONNECTOR_RATE_LIMITED", "connector upstream rate limit reached");
      throw new ConnectorError("CONNECTOR_SCOPE_DENIED", "the connector is missing a required scope");
    }
    if (response.status === 404 && options.notFound === true) {
      throw new ConnectorError("CONNECTOR_UPSTREAM_NOT_FOUND", "the requested connector resource was not found");
    }
    if (response.status === 429) throw new ConnectorError("CONNECTOR_RATE_LIMITED", "connector upstream rate limit reached");
    throw new ConnectorError("CONNECTOR_UPSTREAM_UNAVAILABLE", "connector upstream is unavailable");
  }
  return response;
}

async function responseText(response: Response): Promise<string> {
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
    throw new ConnectorError("CONNECTOR_UPSTREAM_UNAVAILABLE", "connector upstream response was too large");
  }
  return text;
}

/**
 * A client's per-request boilerplate — bearer auth, JSON headers, optional payload — bound to its
 * transport once. `headers` carries provider extras (api versions, user-agent, accept overrides).
 */
export type ConnectorApi = {
  /** GET that expects a JSON body back. */
  readonly get: (token: string, url: string, notFound?: boolean) => Promise<unknown>;
  /** Any method expecting a JSON body back; `payload` is JSON-encoded when present. */
  readonly json: (token: string, method: string, url: string, payload?: unknown, notFound?: boolean) => Promise<unknown>;
  /** Any method whose answer may legitimately be empty (202/204). */
  readonly write: (token: string, method: string, url: string, payload?: unknown) => Promise<unknown>;
  /** Bounded plain-text request (Google Docs export). */
  readonly text: (token: string, url: string, accept: string, notFound?: boolean) => Promise<string>;
  /** A non-JSON body such as Drive's multipart upload. */
  readonly upload: (token: string, method: string, url: string, body: string, contentType: string) => Promise<unknown>;
};

export function connectorApi(options: {
  readonly fetch: typeof fetch;
  readonly timeoutMs: number;
  readonly headers?: Record<string, string>;
}): ConnectorApi {
  const transport = { fetch: options.fetch, timeoutMs: options.timeoutMs };
  const init = (token: string, method: string, payload: unknown): RequestInit => ({
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json",
      ...(payload === undefined ? {} : { "content-type": "application/json" }),
      ...options.headers,
    },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
  return {
    get: (token, url, notFound = false) =>
      connectorJson(url, init(token, "GET", undefined), { ...transport, notFound }),
    json: (token, method, url, payload, notFound = false) =>
      connectorJson(url, init(token, method, payload), { ...transport, notFound }),
    write: (token, method, url, payload) =>
      connectorWrite(url, init(token, method, payload), transport),
    text: (token, url, accept, notFound = false) =>
      connectorText(url, { headers: { authorization: `Bearer ${token}`, accept } }, { ...transport, notFound }),
    upload: (token, method, url, body, contentType) =>
      connectorWrite(url, {
        method,
        headers: { authorization: `Bearer ${token}`, accept: "application/json", "content-type": contentType },
        body,
      }, transport),
  };
}

/** Rejects text outside `1..max` characters after trimming; returns the trimmed text. */
export function requiredText(value: string, field: string, max: number): string {
  const text = value.trim();
  if (text === "" || text.length > max) {
    throw new ConnectorError("CONNECTOR_INVALID_INPUT", `${field} must be 1-${max} characters`);
  }
  return text;
}

/** Rejects text longer than `max` characters; `trim` also normalizes the returned value. */
export function boundedText(value: string, field: string, max: number, trim = false): string {
  const text = trim ? value.trim() : value;
  if (text.length > max) {
    throw new ConnectorError("CONNECTOR_INVALID_INPUT", `${field} must be at most ${max} characters`);
  }
  return text;
}

/** Rejects text that is empty after trimming, or longer than `max`; returns the untrimmed value. */
export function nonEmptyText(value: string, field: string, max: number): string {
  if (value.trim() === "") throw new ConnectorError("CONNECTOR_INVALID_INPUT", `${field} must not be empty`);
  return boundedText(value, field, max);
}

const EMAIL = /^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/;
const MAX_RECIPIENTS = 20;

/** Parses a `to` line of 1-20 comma-separated addresses; the field name is fixed in errors. */
export function emailList(value: string): string[] {
  const addresses = value.split(",").map((entry) => entry.trim()).filter((entry) => entry !== "");
  if (addresses.length === 0 || addresses.length > MAX_RECIPIENTS) {
    throw new ConnectorError("CONNECTOR_INVALID_INPUT", `to must list 1-${MAX_RECIPIENTS} addresses`);
  }
  for (const address of addresses) {
    if (!EMAIL.test(address)) throw new ConnectorError("CONNECTOR_INVALID_INPUT", "to contains an invalid email address");
  }
  return addresses;
}

/** Small header lookup that does not care about provider header casing. */
export function header(headers: unknown, name: string): string {
  if (!Array.isArray(headers)) return "";
  for (const entry of headers) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as { name?: unknown; value?: unknown };
    if (typeof record.name === "string" && record.name.toLowerCase() === name.toLowerCase()
      && typeof record.value === "string") return record.value;
  }
  return "";
}
