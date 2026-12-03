import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { oneLine } from "../../watchers/normalize.js";
import type { CursorStore, TriggerEvent } from "./index.js";

/**
 * Webpage content-diff trigger.
 *
 * The fetch → extract → hash pipeline runs entirely outside the model: an unchanged SHA-256 means
 * zero events and therefore zero token cost. Only a real text change emits `poll.webpage_diff`,
 * keyed by `webpage:<targetId>:<newHash>` so a redelivered or repolled page dedupes at the store.
 * URL validation mirrors `src/web-fetch.ts`: public absolute HTTP(S) only — no credentials, no
 * custom port, no IP-literal or local hostnames — and every redirect hop is re-validated before it
 * is followed, so a redirect cannot smuggle the request back inside the network. Responses are
 * capped at 512 KiB.
 */

const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_URL_CHARS = 8_192;
const MAX_REDIRECTS = 3;
const MAX_LINES = 5_000;
const MAX_DIFF_LINES = 12;
const MAX_SNAPSHOT_LINES = 2_000;
const DEFAULT_TIMEOUT_MS = 20_000;

function failure(code: string): Error & { code: string } {
  return Object.assign(new Error(`webpage diff failed (${code})`), { code });
}

/**
 * The SSRF gate. Throws `TRIGGER_TARGET_INVALID` on anything that is not an absolute public
 * HTTP(S) URL without credentials, a custom port, or an IP-literal/local host — the same refusal
 * surface the web-fetch tool enforces.
 */
export function assertPublicPageUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "" || [...trimmed].length > MAX_URL_CHARS) throw failure("TRIGGER_TARGET_INVALID");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw failure("TRIGGER_TARGET_INVALID");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if ((url.protocol !== "https:" && url.protocol !== "http:")
    || url.username || url.password || url.port
    || !hostname || isIP(hostname) !== 0
    || hostname === "localhost" || hostname.endsWith(".localhost")
    || hostname.endsWith(".local") || hostname.endsWith(".internal")
    || hostname.endsWith(".test") || hostname.endsWith(".example") || hostname.endsWith(".invalid")) {
    throw failure("TRIGGER_TARGET_INVALID");
  }
  const normalized = url.toString();
  if ([...normalized].length > MAX_URL_CHARS) throw failure("TRIGGER_TARGET_INVALID");
  return normalized;
}

export type WebpageDiffTarget = {
  readonly id: string;
  readonly url: string;
  /** Optional human label for the event line; falls back to the URL host. */
  readonly label?: string;
};

/** What one successful check persists under `webpage:<targetId>` in the cursor store. */
export type WebpageSnapshot = {
  readonly hash: string;
  readonly checkedAt: string;
  /** Bounded extracted lines, kept only so the next diff can name what changed. */
  readonly lines: readonly string[];
};

export type WebpagePollResult =
  | { readonly changed: false; readonly baseline: boolean; readonly hash: string }
  | { readonly changed: true; readonly baseline: false; readonly hash: string; readonly event: TriggerEvent };

export type WebpageDiffOptions = {
  readonly target: WebpageDiffTarget;
  readonly store: CursorStore;
  readonly now?: () => Date;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
};

function snapshotKey(targetId: string): string {
  return `webpage:${targetId}`;
}

function readSnapshot(store: CursorStore, targetId: string): WebpageSnapshot | undefined {
  const raw = store.get(snapshotKey(targetId));
  if (raw === undefined) return undefined;
  try {
    const parsed = JSON.parse(raw) as { hash?: unknown; checkedAt?: unknown; lines?: unknown };
    if (typeof parsed.hash !== "string" || typeof parsed.checkedAt !== "string"
      || !Array.isArray(parsed.lines) || !parsed.lines.every((line) => typeof line === "string")) {
      return undefined;
    }
    return { hash: parsed.hash, checkedAt: parsed.checkedAt, lines: parsed.lines as string[] };
  } catch {
    return undefined;
  }
}

function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(Math.min(0x10ffff, Number.parseInt(hex, 16))))
    .replace(/&#(\d+);/g, (_, decimal: string) => String.fromCodePoint(Math.min(0x10ffff, Number(decimal))))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

const NOISE_BLOCK = /<(script|style|noscript|template|svg|iframe|canvas)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const HTML_COMMENT = /<!--[\s\S]*?-->/g;
const BLOCK_TAG = /<\/?(?:p|div|section|article|header|footer|main|aside|nav|ul|ol|li|dl|dt|dd|table|thead|tbody|tfoot|tr|td|th|caption|h[1-6]|blockquote|pre|form|fieldset|figure|figcaption|br|hr|option|select|button)\b[^>]*>/gi;
const ANY_TAG = /<[^>]*>/g;

/**
 * Untrusted HTML → clean text lines. Nothing is executed or rendered: noise blocks are removed,
 * block-level tags become line breaks, remaining markup is stripped, entities are decoded, and
 * whitespace collapses to one space per line. The result is what gets hashed and diffed.
 */
export function extractWebpageText(html: string): string[] {
  const text = decodeEntities(
    html
      .replace(HTML_COMMENT, " ")
      .replace(NOISE_BLOCK, " ")
      .replace(BLOCK_TAG, "\n")
      .replace(ANY_TAG, " "),
  );
  const lines: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
    if (line !== "") lines.push(line);
    if (lines.length >= MAX_LINES) break;
  }
  return lines;
}

export function hashLines(lines: readonly string[]): string {
  const hash = createHash("sha256");
  for (const line of lines) hash.update(line, "utf8"), hash.update("\n");
  return hash.digest("hex");
}

export type LineDiff = {
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly addedTotal: number;
  readonly removedTotal: number;
};

/**
 * Minimal line diff: shared prefix and suffix are trimmed, the middle span is the change. This is
 * not a full LCS — it names the single contiguous region that changed, which is what a notification
 * line needs, at zero cost.
 */
export function diffLines(previous: readonly string[], next: readonly string[]): LineDiff {
  let start = 0;
  const shortest = Math.min(previous.length, next.length);
  while (start < shortest && previous[start] === next[start]) start += 1;
  let endPrevious = previous.length - 1;
  let endNext = next.length - 1;
  while (endPrevious >= start && endNext >= start && previous[endPrevious] === next[endNext]) {
    endPrevious -= 1;
    endNext -= 1;
  }
  const removed = previous.slice(start, endPrevious + 1);
  const added = next.slice(start, endNext + 1);
  return {
    added: added.slice(0, MAX_DIFF_LINES),
    removed: removed.slice(0, MAX_DIFF_LINES),
    addedTotal: added.length,
    removedTotal: removed.length,
  };
}

async function readBoundedBody(response: Response): Promise<string> {
  const length = response.headers.get("content-length");
  if (length !== null && Number(length) > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw failure("TRIGGER_PAYLOAD_INVALID");
  }
  if (response.body === null) throw failure("TRIGGER_PAYLOAD_INVALID");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        throw failure("TRIGGER_PAYLOAD_INVALID");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof Error && "code" in error) throw error;
    throw failure("TRIGGER_FETCH_FAILED");
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(bytes);
}

async function fetchPage(url: string, fetchImpl: typeof fetch, signal: AbortSignal): Promise<string> {
  let current = assertPublicPageUrl(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let response: Response;
    try {
      response = await fetchImpl(current, {
        method: "GET",
        redirect: "manual",
        headers: {
          accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
          "user-agent": "aster-triggers/1",
        },
        signal,
      });
    } catch {
      throw failure("TRIGGER_FETCH_FAILED");
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (location === null || hop === MAX_REDIRECTS) throw failure("TRIGGER_FETCH_FAILED");
      // The redirect target is untrusted input: re-validate before following, never blind-follow.
      let next: string;
      try {
        next = new URL(location, current).toString();
      } catch {
        throw failure("TRIGGER_FETCH_FAILED");
      }
      current = assertPublicPageUrl(next);
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw failure(statusCode(response.status));
    }
    return readBoundedBody(response);
  }
  throw failure("TRIGGER_FETCH_FAILED");
}

function statusCode(status: number): string {
  if (status === 404 || status === 410) return "TRIGGER_SOURCE_GONE";
  if (status === 401 || status === 403) return "TRIGGER_SOURCE_AUTH";
  if (status === 429) return "TRIGGER_RATE_LIMITED";
  return "TRIGGER_FETCH_FAILED";
}

function targetName(target: WebpageDiffTarget, url: string): string {
  if (target.label !== undefined && target.label.trim() !== "") return oneLine(target.label, 80);
  try {
    return new URL(url).hostname;
  } catch {
    return oneLine(url, 80);
  }
}

/**
 * One check of a watched page. A first successful fetch writes the baseline silently — a monitor
 * must never fire for content that was already there. An unchanged hash returns `changed: false`
 * with no event object at all: that is the zero-token path this trigger exists for.
 */
export async function pollWebpageDiff(options: WebpageDiffOptions): Promise<WebpagePollResult> {
  const now = (options.now ?? (() => new Date()))();
  const signal = options.signal ?? new AbortController().signal;
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), Math.max(1_000, timeoutMs));
  try {
    const html = await fetchPage(options.target.url, fetchImpl, AbortSignal.any([signal, deadline.signal]));
    const lines = extractWebpageText(html);
    const hash = hashLines(lines);
    const at = now.toISOString();
    const snapshot: WebpageSnapshot = { hash, checkedAt: at, lines: lines.slice(0, MAX_SNAPSHOT_LINES) };
    const previous = readSnapshot(options.store, options.target.id);

    if (previous !== undefined && previous.hash === hash) {
      options.store.set(snapshotKey(options.target.id), JSON.stringify(snapshot), at);
      return { changed: false, baseline: false, hash };
    }
    options.store.set(snapshotKey(options.target.id), JSON.stringify(snapshot), at);
    if (previous === undefined) return { changed: false, baseline: true, hash };

    const diff = diffLines(previous.lines, lines);
    const preview = diff.added[0] ?? diff.removed[0] ?? "";
    const summary = `+${diff.addedTotal}/-${diff.removedTotal} 行`;
    const event: TriggerEvent = {
      type: "poll.webpage_diff",
      dedupeKey: `webpage:${options.target.id}:${hash}`,
      occurredAt: at,
      facts: {
        targetId: options.target.id,
        url: assertPublicPageUrl(options.target.url),
        hash,
        previousHash: previous.hash,
        added: diff.addedTotal,
        removed: diff.removedTotal,
        preview: oneLine(preview, 200),
      },
      text: `网页 ${targetName(options.target, options.target.url)} 有更新（${summary}）${preview === "" ? "" : `：${oneLine(preview, 160)}`}`,
    };
    return { changed: true, baseline: false, hash, event };
  } finally {
    clearTimeout(timer);
  }
}
