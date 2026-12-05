import { DatabaseSync } from "node:sqlite";

export type TriggerEventType =
  | "poll.webpage_diff"
  | "poll.connector_delta"
  | "time.calendar_upcoming"
  | "time.cron"
  | "push.webhook";

export type TriggerEvent = {
  readonly type: TriggerEventType;
  readonly dedupeKey: string;
  readonly occurredAt: string;
  readonly facts: Readonly<Record<string, string | number | boolean>>;
  readonly text: string;
};

export interface CursorStore {
  get(key: string): string | undefined;
  set(key: string, value: string, now: string): void;
}

export class InMemoryCursorStore implements CursorStore {
  readonly #values = new Map<string, string>();

  get(key: string): string | undefined {
    return this.#values.get(key);
  }

  set(key: string, value: string, _now?: string): void {
    this.#values.set(key, value);
  }
}

const MAX_FACT_BYTES = 8 * 1024;
const MAX_TEXT_CHARS = 2_000;

function boundedFactsJson(facts: Readonly<Record<string, string | number | boolean>>): string {
  const json = JSON.stringify(facts);
  return json.length <= MAX_FACT_BYTES ? json : "{}";
}

export class SqliteTriggerStore implements CursorStore {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS trigger_cursors (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS trigger_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        dedupe_key TEXT NOT NULL UNIQUE,
        occurred_at TEXT NOT NULL,
        received_at TEXT NOT NULL,
        facts_json TEXT NOT NULL,
        text TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS trigger_events_received
        ON trigger_events(received_at);
    `);
  }

  get(key: string): string | undefined {
    const row = this.#db.prepare("SELECT value FROM trigger_cursors WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value;
  }

  set(key: string, value: string, now: string): void {
    this.#db.prepare(
      `INSERT INTO trigger_cursors (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(key, value, now);
  }

  record(event: TriggerEvent, now: string): boolean {
    const result = this.#db.prepare(
      `INSERT OR IGNORE INTO trigger_events (type, dedupe_key, occurred_at, received_at, facts_json, text)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      event.type,
      event.dedupeKey.slice(0, 512),
      event.occurredAt,
      now,
      boundedFactsJson(event.facts),
      event.text.slice(0, MAX_TEXT_CHARS),
    );
    return result.changes === 1;
  }

  count(): number {
    const row = this.#db.prepare("SELECT COUNT(*) AS n FROM trigger_events").get() as { n: number };
    return Number(row.n);
  }

  close(): void {
    this.#db.close();
  }
}

export { pollWebpageDiff, extractWebpageText, diffLines, assertPublicPageUrl } from "./webpage-diff.js";
export type { WebpageDiffTarget, WebpagePollResult, WebpageSnapshot } from "./webpage-diff.js";
export { pollMailDelta, pollCalendarUpcoming, pollChatDelta } from "./connector-poller.js";
export type { MailDeltaOptions, CalendarUpcomingOptions, ChatDeltaOptions, DeltaPollResult } from "./connector-poller.js";
export {
  WebhookInboxClient,
  normalizeInboundWebhook,
  runWebhookPullOnce,
  runWebhookPullLoop,
} from "./webhook-pull.js";
export type { InboxDelivery, WebhookPullOnceResult, WebhookPullLoopOptions } from "./webhook-pull.js";
export { planForkCompaction, COMPACT_INSTRUCTION } from "./fork-compaction.js";
export type { CompactionPlan, ForkCompactionInput, MainRequestPrefix } from "./fork-compaction.js";
