// Eval capture store: one-click bad-case / golden-set snapshots.
//
// A capture freezes one judged interaction (verdict + tags + note + whatever context the caller
// or the route could gather) as a single JSON file under `<dataDir>/eval-captures/`. The files
// are the raw material `evals/import-captures.ts` turns into regression cases, so anything that
// lands here may end up committed to the repo: every string field is sanitized BEFORE it is
// written, never at export time. Redaction is therefore a write-path invariant, not a courtesy.

import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type EvalCaptureVerdict = "bad" | "good";

export type EvalFeedbackTag =
  | "forgot_memory"
  | "wrong_tool"
  | "too_verbose"
  | "too_eager"
  | "looping"
  | "hallucinated"
  | "missed_approval"
  | "lost_after_compaction"
  | "slow_or_expensive"
  | "great_answer"
  | "other";

export const EVAL_FEEDBACK_TAGS: readonly EvalFeedbackTag[] = [
  "forgot_memory",
  "wrong_tool",
  "too_verbose",
  "too_eager",
  "looping",
  "hallucinated",
  "missed_approval",
  "lost_after_compaction",
  "slow_or_expensive",
  "great_answer",
  "other",
];

export type EvalCaptureMessage = {
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
};

export type EvalCaptureToolCall = {
  readonly name: string;
  readonly args?: Record<string, unknown>;
  readonly status?: "done" | "failed";
};

export type EvalCaptureMetrics = {
  readonly latencyMs?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheHitRate?: number;
};

export type EvalCaptureInput = {
  readonly verdict: EvalCaptureVerdict;
  readonly tags?: readonly EvalFeedbackTag[];
  readonly note?: string;
  readonly messageId?: string;
  readonly conversationId?: string;
  readonly model?: string;
  readonly userInput?: string;
  readonly assistantOutput?: string;
  readonly recentMessages?: readonly EvalCaptureMessage[];
  readonly toolCalls?: readonly EvalCaptureToolCall[];
  readonly memorySnapshot?: string;
  readonly metrics?: EvalCaptureMetrics;
};

export type EvalCaptureRecord = EvalCaptureInput & {
  readonly id: string;
  readonly capturedAt: string;
};

const CAPTURE_ID = /^cap_[A-Za-z0-9_-]{8,64}$/;
const REDACTED = "[REDACTED]";

/**
 * Credential shapes masked inside any captured string. These are intentionally broader than the
 * CI gate's own patterns (shorter minimum lengths): a capture must stay safe to commit even when
 * the secret inside it is truncated. Combined into one alternation so a string is scanned once
 * instead of once per shape; alternation order preserves the per-pattern precedence.
 */
const SECRET_VALUE_PATTERN = new RegExp(
  [
    // "Authorization: Bearer …" and bare "Bearer …" header values.
    /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/,
    // OpenAI-style keys (sk-, sk-proj-, sk_live_…).
    /\bsk-[A-Za-z0-9_-]{8,}/,
    // GitHub PATs (ghp_, github_pat_, gho_/ghu_/ghs_/ghr_ family).
    /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{8,}/,
    /\bgithub_pat_[A-Za-z0-9_]{8,}/,
    // Google API keys.
    /\bAIza[0-9A-Za-z_-]{10,}/,
    // Slack tokens (xoxb/xoxp/xoxa/xoxr/xoxs, xapp).
    /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
    /\bxapp-[A-Za-z0-9-]{10,}/,
    // AWS access key ids.
    /\bAKIA[0-9A-Z]{16}\b/,
    // Telegram bot tokens (<bot-id>:<secret>).
    /\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/,
    // Hugging Face tokens.
    /\bhf_[A-Za-z0-9]{8,}/,
    // Box tokens.
    /\bcb_[A-Za-z0-9]{16,}/,
    // PEM private-key blocks, header through footer.
    /-{2,}BEGIN [A-Z ]*PRIVATE KEY-{2,}[\s\S]*?-{2,}END [A-Z ]*PRIVATE KEY-{2,}/,
  ]
    .map((pattern) => `(?:${pattern.source})`)
    .join("|"),
  "g",
);

/**
 * `"apiKey": "…"`, `'secret': '…'`, `token = …`, `password: …` — the key name is enough; the
 * value is masked whatever it looks like. Kept conservative on key names so prose mentioning a
 * word like "token" is not mangled. One pass; the replacer picks the alternative that matched.
 */
const KEY_VALUE_PATTERN = new RegExp(
  [
    // JSON / JS object literal style: "apiKey": "value", 'secret': 'value' → groups 1,2
    /(["'](?:[^"']*(?:api[-_ ]?key|secret|password|passwd|credential|access[-_ ]?token|refresh[-_ ]?token|auth[-_ ]?token)[^"']*)["']\s*:\s*)(["'])(?:\\.|(?!\2)[^\\])*\2/,
    // URL query / env / ini style: api_key=value, TOKEN=value, password=… → groups 3,4
    /\b((?:api[-_]?key|secret|password|passwd|access[-_]?token|refresh[-_ ]?token|auth[-_ ]?token)[ \t]*=[ \t]*)([^\s&;"']{4,})/,
  ]
    .map((pattern) => `(?:${pattern.source})`)
    .join("|"),
  "gi",
);

const BEARER_PREFIX = /^Bearer\s/i;

/** Mask every credential-shaped substring in one string. */
export function redactSecrets(text: string): string {
  return text
    .replace(KEY_VALUE_PATTERN, (match: string, key?: string, quote?: string, envKey?: string) =>
      key !== undefined ? `${key}${quote}${REDACTED}${quote}` : `${envKey}${REDACTED}`)
    .replace(SECRET_VALUE_PATTERN, (match) =>
      BEARER_PREFIX.test(match) ? `Bearer ${REDACTED}` : REDACTED);
}

function redactArgs(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactArgs);
  if (typeof value === "object" && value !== null) {
    // Null-prototype record so an "__proto__" key stays a normal own property.
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [key, item] of Object.entries(value)) {
      out[key] = /api[-_ ]?key|secret|password|passwd|credential|(?:access|refresh|auth)[-_ ]?token/i.test(key)
        ? REDACTED
        : redactArgs(item);
    }
    return out;
  }
  return value;
}

/** Apply the write-path invariant: no captured string reaches disk unsanitized. */
export function redactCapture(input: EvalCaptureInput): EvalCaptureInput {
  return {
    ...input,
    ...(input.note === undefined ? {} : { note: redactSecrets(input.note) }),
    ...(input.userInput === undefined ? {} : { userInput: redactSecrets(input.userInput) }),
    ...(input.assistantOutput === undefined ? {} : { assistantOutput: redactSecrets(input.assistantOutput) }),
    ...(input.recentMessages === undefined
      ? {}
      : {
          recentMessages: input.recentMessages.map((message) => ({
            ...message,
            text: redactSecrets(message.text),
          })),
        }),
    ...(input.toolCalls === undefined
      ? {}
      : {
          toolCalls: input.toolCalls.map((call) => ({
            ...call,
            ...(call.args === undefined ? {} : { args: redactArgs(call.args) as Record<string, unknown> }),
          })),
        }),
    ...(input.memorySnapshot === undefined ? {} : { memorySnapshot: redactSecrets(input.memorySnapshot) }),
  };
}

export type EvalCaptureFilter = {
  readonly verdict?: EvalCaptureVerdict;
  readonly tag?: EvalFeedbackTag;
};

/**
 * Append-only JSON-file store for captured interactions. The directory is created lazily on the
 * first save so a deployment that never captures keeps a clean data dir. `remove` exists so the
 * owner can prune a capture that turned out useless; there is no update path by design.
 */
export class EvalCaptureStore {
  readonly #dir: string;
  #ready: Promise<unknown> | undefined;
  /**
   * Parsed records by file name. Captures are append-only and immutable by design — there is no
   * update path — so a listed file never needs a second read. `save` primes the entry, `remove`
   * evicts it; unreadable files are deliberately not cached so the next list retries them.
   */
  readonly #cache = new Map<string, EvalCaptureRecord>();

  constructor(dataDir: string) {
    this.#dir = join(dataDir, "eval-captures");
  }

  get directory(): string {
    return this.#dir;
  }

  #ensure(): Promise<unknown> {
    this.#ready ??= mkdir(this.#dir, { recursive: true });
    return this.#ready;
  }

  #path(id: string): string {
    return join(this.#dir, `${id}.json`);
  }

  async save(input: EvalCaptureInput): Promise<EvalCaptureRecord> {
    const record: EvalCaptureRecord = {
      ...redactCapture(input),
      id: `cap_${randomUUID().replace(/-/g, "")}`,
      capturedAt: new Date().toISOString(),
    };
    await this.#ensure();
    await writeFile(this.#path(record.id), `${JSON.stringify(record, null, 2)}\n`, "utf8");
    this.#cache.set(`${record.id}.json`, record);
    return record;
  }

  async list(filter: EvalCaptureFilter = {}): Promise<EvalCaptureRecord[]> {
    await this.#ensure();
    const names = (await readdir(this.#dir).catch(() => [] as string[]))
      .filter((name) => name.endsWith(".json"));
    // Only files never seen before hit the disk — and they fan out instead of serializing.
    const missing = names.filter((name) => !this.#cache.has(name));
    if (missing.length > 0) {
      const parsed = await Promise.all(
        missing.map(async (name) => [name, await this.#read(join(this.#dir, name))] as const),
      );
      for (const [name, record] of parsed) {
        if (record !== undefined) this.#cache.set(name, record);
      }
    }
    const records: EvalCaptureRecord[] = [];
    for (const name of names) {
      const record = this.#cache.get(name);
      if (record === undefined) continue;
      if (filter.verdict !== undefined && record.verdict !== filter.verdict) continue;
      if (filter.tag !== undefined && !(record.tags ?? []).includes(filter.tag)) continue;
      records.push(record);
    }
    // Newest first: the UI's "recent bad cases" list is the primary consumer.
    records.sort((a, b) => b.capturedAt.localeCompare(a.capturedAt));
    return records;
  }

  async get(id: string): Promise<EvalCaptureRecord | undefined> {
    if (!CAPTURE_ID.test(id)) return undefined;
    const cached = this.#cache.get(`${id}.json`);
    if (cached !== undefined) return cached;
    const record = await this.#read(this.#path(id));
    if (record !== undefined) this.#cache.set(`${id}.json`, record);
    return record;
  }

  async remove(id: string): Promise<boolean> {
    if (!CAPTURE_ID.test(id)) return false;
    try {
      this.#cache.delete(`${id}.json`);
      await rm(this.#path(id));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async #read(path: string): Promise<EvalCaptureRecord | undefined> {
    try {
      const parsed = JSON.parse(await readFile(path, "utf8")) as EvalCaptureRecord;
      return typeof parsed?.id === "string" ? parsed : undefined;
    } catch {
      // A half-written or hand-edited file is skipped, not fatal: one bad file must not take the
      // whole capture list down.
      return undefined;
    }
  }
}
