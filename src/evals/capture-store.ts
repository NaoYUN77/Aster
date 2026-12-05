import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { stmtCache, STORE_PRAGMAS, withTransaction, type PreparedStatement } from "../sqlite.js";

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

const SECRET_VALUE_PATTERN = new RegExp(
  [
    /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/,
    /\bsk-[A-Za-z0-9_-]{8,}/,
    /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{8,}/,
    /\bgithub_pat_[A-Za-z0-9_]{8,}/,
    /\bAIza[0-9A-Za-z_-]{10,}/,
    /\bxox[baprs]-[A-Za-z0-9-]{10,}/,
    /\bxapp-[A-Za-z0-9-]{10,}/,
    /\bAKIA[0-9A-Z]{16}\b/,
    /\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/,
    /\bhf_[A-Za-z0-9]{8,}/,
    /\bcb_[A-Za-z0-9]{16,}/,
    /-{2,}BEGIN [A-Z ]*PRIVATE KEY-{2,}[\s\S]*?-{2,}END [A-Z ]*PRIVATE KEY-{2,}/,
  ]
    .map((pattern) => `(?:${pattern.source})`)
    .join("|"),
  "g",
);

const KEY_VALUE_PATTERN = new RegExp(
  [
    /(["'](?:[^"']*(?:api[-_ ]?key|secret|password|passwd|credential|access[-_ ]?token|refresh[-_ ]?token|auth[-_ ]?token)[^"']*)["']\s*:\s*)(["'])(?:\\.|(?!\2)[^\\])*\2/,
    /\b((?:api[-_]?key|secret|password|passwd|access[-_]?token|refresh[-_ ]?token|auth[-_ ]?token)[ \t]*=[ \t]*)([^\s&;"']{4,})/,
  ]
    .map((pattern) => `(?:${pattern.source})`)
    .join("|"),
  "gi",
);

const BEARER_PREFIX = /^Bearer\s/i;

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
  readonly limit?: number;
};

function insertSorted(list: EvalCaptureRecord[], record: EvalCaptureRecord): void {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid]!.capturedAt > record.capturedAt) lo = mid + 1;
    else hi = mid;
  }
  list.splice(lo, 0, record);
}

export class EvalCaptureStore {
  readonly #dir: string;
  #db: DatabaseSync | undefined;
  #stmt: ((sql: string) => PreparedStatement) | undefined;
  readonly #byId = new Map<string, EvalCaptureRecord>();
  #sorted: EvalCaptureRecord[] = [];
  #closed = false;

  constructor(dataDir: string, dirName = "eval-captures") {
    this.#dir = join(dataDir, dirName);
  }

  get directory(): string {
    return this.#dir;
  }

  #open(): DatabaseSync {
    if (this.#closed) throw new Error("EvalCaptureStore is closed");
    if (this.#db !== undefined) return this.#db;
    mkdirSync(this.#dir, { recursive: true });
    const db = new DatabaseSync(join(this.#dir, "captures.sqlite"));
    db.exec(`${STORE_PRAGMAS}
      CREATE TABLE IF NOT EXISTS eval_captures (
        id TEXT PRIMARY KEY,
        verdict TEXT NOT NULL,
        created_at TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_eval_captures_verdict_created
        ON eval_captures(verdict, created_at DESC);
      CREATE TABLE IF NOT EXISTS eval_captures_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );`);
    this.#db = db;
    this.#stmt = stmtCache(db);
    this.#hydrate();
    this.#importLegacyJson();
    return db;
  }

  #openForRead(): DatabaseSync | undefined {
    if (this.#closed) return undefined;
    if (this.#db !== undefined) return this.#db;
    if (!existsSync(this.#dir)) return undefined;
    return this.#open();
  }

  #hydrate(): void {
    const rows = this.#stmt!("SELECT payload FROM eval_captures").all() as { payload: string }[];
    for (const row of rows) {
      try {
        const record = JSON.parse(row.payload) as EvalCaptureRecord;
        if (typeof record?.id === "string") this.#byId.set(record.id, record);
      } catch {
      }
    }
    this.#sorted = [...this.#byId.values()].sort((a, b) => (a.capturedAt < b.capturedAt ? 1 : -1));
  }

  #importLegacyJson(): void {
    const done = this.#stmt!("SELECT value FROM eval_captures_meta WHERE key = 'legacy_import'").get() as
      | { value: string }
      | undefined;
    if (done !== undefined) return;
    const names = readdirSync(this.#dir).filter((name) => name.endsWith(".json"));
    if (names.length > 0) {
      const insert = this.#stmt!(
        "INSERT OR IGNORE INTO eval_captures (id, verdict, created_at, payload) VALUES (?, ?, ?, ?)",
      );
      withTransaction(this.#db!, () => {
        for (const name of names) {
          try {
            const record = JSON.parse(readFileSync(join(this.#dir, name), "utf8")) as EvalCaptureRecord;
            if (
              typeof record?.id !== "string"
              || !CAPTURE_ID.test(record.id)
              || (record.verdict !== "bad" && record.verdict !== "good")
              || typeof record.capturedAt !== "string"
            ) continue;
            const result = insert.run(record.id, record.verdict, record.capturedAt, JSON.stringify(record));
            if (Number(result.changes) === 1) {
              this.#byId.set(record.id, record);
              insertSorted(this.#sorted, record);
            }
          } catch {
          }
        }
      });
    }
    this.#stmt!(
      "INSERT INTO eval_captures_meta (key, value) VALUES ('legacy_import', '1') ON CONFLICT(key) DO NOTHING",
    ).run();
  }

  async save(input: EvalCaptureInput): Promise<EvalCaptureRecord> {
    const record: EvalCaptureRecord = {
      ...redactCapture(input),
      id: `cap_${randomUUID().replace(/-/g, "")}`,
      capturedAt: new Date().toISOString(),
    };
    this.#open();
    this.#stmt!(
      "INSERT INTO eval_captures (id, verdict, created_at, payload) VALUES (?, ?, ?, ?)",
    ).run(record.id, record.verdict, record.capturedAt, JSON.stringify(record));
    this.#byId.set(record.id, record);
    insertSorted(this.#sorted, record);
    return record;
  }

  async list(filter: EvalCaptureFilter = {}): Promise<EvalCaptureRecord[]> {
    if (this.#openForRead() === undefined) return [];
    const records: EvalCaptureRecord[] = [];
    for (const record of this.#sorted) {
      if (filter.verdict !== undefined && record.verdict !== filter.verdict) continue;
      if (filter.tag !== undefined && !(record.tags ?? []).includes(filter.tag)) continue;
      records.push(record);
      if (filter.limit !== undefined && records.length >= filter.limit) break;
    }
    return records;
  }

  async get(id: string): Promise<EvalCaptureRecord | undefined> {
    if (!CAPTURE_ID.test(id)) return undefined;
    if (this.#openForRead() === undefined) return undefined;
    return this.#byId.get(id);
  }

  async remove(id: string): Promise<boolean> {
    if (!CAPTURE_ID.test(id)) return false;
    if (this.#openForRead() === undefined) return false;
    const result = this.#stmt!("DELETE FROM eval_captures WHERE id = ?").run(id);
    if (Number(result.changes) === 0) return false;
    this.#byId.delete(id);
    const index = this.#sorted.findIndex((record) => record.id === id);
    if (index !== -1) this.#sorted.splice(index, 1);
    return true;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db?.close();
  }
}
