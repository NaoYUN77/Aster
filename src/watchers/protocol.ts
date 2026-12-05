export type WatchKind = "github_run" | "github_pr" | "github_events" | "feed" | "x";

export type WatchDeliveryMode = "triage" | "direct";

export type WatchTriageAction = "notify" | "digest" | "suppress";

export type SourceMode = "push" | "poll";

export type SourceStatus = "active" | "backoff" | "error" | "paused" | "stopped";

export const DEFAULT_WATCH_TIMEZONE = "Asia/Shanghai";
export const DEFAULT_WATCH_QUIET_HOURS = "23:00-08:00";
export const DEFAULT_WATCH_DIGEST_TIME = "08:30";
export const DEFAULT_WATCH_TRIAGE_TIMEOUT_MS = 45_000;

export const WATCH_SCHEMA_SQL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS watchers (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     chat_id TEXT NOT NULL,
     thread_ts TEXT,
     kind TEXT NOT NULL,
     target TEXT NOT NULL,
     label TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'active',
     max_events_per_hour INTEGER NOT NULL DEFAULT 10,
     delivery_mode TEXT NOT NULL DEFAULT 'triage',
     triage_prompt TEXT,
     created_at TEXT NOT NULL,
     stopped_at TEXT
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS watchers_live
     ON watchers(chat_id, kind, target) WHERE status IN ('active', 'paused')`,
  `CREATE TABLE IF NOT EXISTS sources (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     watcher_id INTEGER NOT NULL REFERENCES watchers(id) ON DELETE CASCADE,
     kind TEXT NOT NULL,
     location TEXT NOT NULL,
     mode TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'active',
     interval_sec INTEGER NOT NULL,
     next_check_at TEXT,
     reconcile_at TEXT,
     etag TEXT,
     last_modified TEXT,
     cursor TEXT,
     failures INTEGER NOT NULL DEFAULT 0,
     last_error TEXT,
     last_check_at TEXT,
     UNIQUE(watcher_id)
   )`,
  `CREATE INDEX IF NOT EXISTS sources_due ON sources(status, next_check_at)`,
  `CREATE TABLE IF NOT EXISTS events (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
     dedup_key TEXT NOT NULL,
     delivery_id TEXT,
     kind TEXT NOT NULL,
     occurred_at TEXT NOT NULL,
     received_at TEXT NOT NULL,
     facts TEXT NOT NULL,
     UNIQUE(source_id, dedup_key)
   )`,
  `CREATE TABLE IF NOT EXISTS outbox (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     watcher_id INTEGER NOT NULL,
     event_id INTEGER NOT NULL UNIQUE,
     chat_id TEXT NOT NULL,
     thread_ts TEXT,
     text TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'pending',
     attempts INTEGER NOT NULL DEFAULT 0,
     message_id TEXT,
     created_at TEXT NOT NULL,
     sent_at TEXT,
     failure_code TEXT,
     triage_action TEXT,
     triage_reason TEXT,
     triage_urgent INTEGER NOT NULL DEFAULT 0,
     digest_sent_at TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS watch_meta (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL
   )`,
];

export type WatcherRow = {
  readonly id: number;
  readonly chatId: string;
  readonly threadTs: string | null;
  readonly kind: WatchKind;
  readonly target: string;
  readonly label: string;
  readonly status: string;
  readonly maxEventsPerHour: number;
  readonly deliveryMode: WatchDeliveryMode;
  readonly triagePrompt: string | null;
  readonly createdAt: string;
  readonly stoppedAt: string | null;
};

export type SourceRow = {
  readonly id: number;
  readonly watcherId: number;
  readonly kind: WatchKind;
  readonly location: string;
  readonly mode: SourceMode;
  readonly status: SourceStatus;
  readonly intervalSec: number;
  readonly nextCheckAt: string | null;
  readonly reconcileAt: string | null;
  readonly etag: string | null;
  readonly lastModified: string | null;
  readonly cursor: string | null;
  readonly failures: number;
  readonly lastError: string | null;
  readonly lastCheckAt: string | null;
};

export type WatchEventInput = {
  readonly dedupKey: string;
  readonly deliveryId?: string;
  readonly kind: string;
  readonly occurredAt: string;
  readonly facts: Readonly<Record<string, string | number | boolean>>;
  readonly text: string;
};

export type SourceState = {
  readonly etag?: string;
  readonly lastModified?: string;
  readonly cursor?: string;
};

export type SourceCheckResult = {
  readonly events: readonly WatchEventInput[];
  readonly state?: SourceState;
};

export type OutboxRow = {
  readonly id: number;
  readonly watcherId: number;
  readonly eventId: number;
  readonly chatId: string;
  readonly threadTs: string | null;
  readonly text: string;
  readonly status: "pending" | "sending" | "sent" | "suppressed" | "queued_digest" | "failed" | "uncertain";
  readonly attempts: number;
  readonly createdAt: string;
  readonly triageAction?: WatchTriageAction | null;
  readonly triageReason?: string | null;
  readonly triageUrgent?: boolean;
};

export type CreateWatcherInput = {
  readonly chatId: string;
  readonly threadTs?: string;
  readonly kind: WatchKind;
  readonly target: string;
  readonly label: string;
  readonly location: string;
  readonly mode: SourceMode;
  readonly intervalSec: number;
  readonly deliveryMode?: WatchDeliveryMode;
  readonly triagePrompt?: string;
  readonly now: string;
};

export interface WatchStore {
  create(input: CreateWatcherInput): { readonly watcherId: number; readonly sourceId: number };
  list(chatId: string): readonly (WatcherRow & { readonly source: SourceRow })[];
  stop(chatId: string, watcherId: number, now: string): boolean;
  claimDue(now: string, limit: number, leaseSeconds: number): readonly SourceRow[];
  finish(sourceId: number, result: SourceCheckResult, now: string, nextCheckAt: string): number;
  fail(sourceId: number, code: string, now: string, nextCheckAt: string): void;
  ingest(sourceId: number, event: WatchEventInput, now: string): boolean;
  pending(limit: number): readonly OutboxRow[];
  claimOutbox(id: number): boolean;
  sent(id: number, messageId: string, now: string): void;
  failed(id: number, code: string, now: string, uncertain: boolean): void;
  recoverInterrupted(now: string): number;
  dueReconcile(now: string, limit: number): readonly SourceRow[];
}

export interface SourceCheck {
  check(source: SourceRow, signal: AbortSignal): Promise<SourceCheckResult>;
}

export const WATCH_REASON_CODES = [
  "WATCH_TARGET_INVALID",
  "WATCH_LIMIT_EXCEEDED",
  "WATCH_DUPLICATE",
  "WATCH_SOURCE_GONE",
  "WATCH_SOURCE_AUTH",
  "WATCH_RATE_LIMITED",
  "WATCH_FETCH_TIMEOUT",
  "WATCH_PARSE_FAILED",
  "WATCH_FEED_TOO_LARGE",
  "WATCH_DELIVERY_FAILED",
  "WATCH_DELIVERY_UNCERTAIN",
  "WATCH_STORE_ERROR",
  "TRIGGER_SIG_MISMATCH",
  "TRIGGER_CURSOR_GAP",
  "TRIGGER_RELAY_DOWN",
  "TRIGGER_PAYLOAD_INVALID",
  "PROCESS_INTERRUPTED",
] as const;

export type WatchReasonCode = (typeof WATCH_REASON_CODES)[number];

export type WatchersConfig = {
  readonly enabled: boolean;
  readonly maxActive: number;
  readonly maxPerHour: number;
  readonly feedIntervalSec: number;
  readonly xIntervalSec: number;
  readonly githubReconcileMin: number;
  readonly fetchTimeoutMs: number;
  readonly relayUrl?: string;
  readonly relayToken?: string;
  readonly githubToken?: string;
  readonly timezone?: string;
  readonly quietHours?: string | null;
  readonly digestTime?: string;
  readonly triageModel?: string;
  readonly triageTimeoutMs?: number;
};

export function addSeconds(now: Date, seconds: number): string {
  return new Date(now.getTime() + seconds * 1_000).toISOString();
}
