import { DatabaseSync } from "node:sqlite";

/**
 * v7 trigger ecosystem: shared event contract plus the durable substrate every trigger half needs.
 *
 * Every producer in this directory — webpage diff, connector delta polls, relay webhook pull, cron
 * heartbeats — emits the same `TriggerEvent`: a deterministic `dedupeKey` (the spec's `dedupe_key`),
 * bounded scalar facts, and one line of host-composed text. Uniqueness is enforced exactly once, at
 * the store, so a replayed delivery or a refetched delta cannot surface twice. Modules depend on
 * these types through `import type` only, so the barrel never creates a runtime import cycle.
 */

export type TriggerEventType =
  | "poll.webpage_diff"
  | "poll.connector_delta"
  | "time.calendar_upcoming"
  | "time.cron"
  | "push.webhook";

/** One thing that happened. `dedupeKey` is semantic (spec `dedupe_key`), never a delivery id. */
export type TriggerEvent = {
  readonly type: TriggerEventType;
  readonly dedupeKey: string;
  readonly occurredAt: string;
  /** Structured facts only: identifiers, states, links. Never a body of text to be trusted. */
  readonly facts: Readonly<Record<string, string | number | boolean>>;
  /** One deterministic line the host composed; the model may later rewrite it, never the reverse. */
  readonly text: string;
};

/** Persistent position for incremental pollers: historyId, deltaLink, last ts — opaque strings. */
export interface CursorStore {
  /** Missing keys come back `undefined`; stored values are returned verbatim. */
  get(key: string): string | undefined;
  set(key: string, value: string, now: string): void;
}

/** Test and in-process cursor store; a restart loses it, which only replays deduped events. */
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

/**
 * SQLite-backed cursors and dedupe for the trigger runtime.
 *
 * `trigger_events.dedupe_key` is UNIQUE, so `record` is idempotent: a relay redelivery after a
 * crash, or a connector delta that replays the tail, reports `false` instead of duplicating. The
 * store is deliberately detached from the watchers schema — triggers are a separate v7 surface and
 * must not share migration fate with them.
 */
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

  /**
   * Insert one event under its dedupe key. Returns `true` when the event was new; `false` means the
   * key already existed — the caller must not re-deliver, but may still ack the transport.
   */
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

  /** Persisted event count, for diagnostics and tests. */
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
