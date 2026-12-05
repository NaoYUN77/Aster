import { DatabaseSync } from "node:sqlite";

/**
 * Durable cursor for notification-grade SSE events (spec 02 §3.2). Only events a client must not
 * lose across a disconnect are persisted: PA host messages plus approval/credential requests and
 * their resolutions. The table rolls over at 7 days or ~2000 rows (pruning is amortized across
 * appends, so a small overshoot between prune passes is expected), whichever hits first.
 */

export const PERSISTED_SSE_EVENTS = new Set([
  "host.message",
  "approval.requested",
  "approval.resolved",
  "credential.request",
  "credential.resolved",
  // Handoffs and secret injections are owner-actionable pending items: replay them after a
  // reconnect exactly like approvals. browser.status stays transient (snapshot carries it).
  "browser.handoff.requested",
  "browser.handoff.resolved",
  "secret.injection.requested",
  "secret.injection.resolved",
  // A worker's pending approval is owner-actionable too: replay it after a reconnect exactly
  // like the approvals surface. runtime.event stays transient (it is audit noise, not state).
  "runtime.approval",
]);

export type StoredSseEvent = {
  readonly id: number;
  readonly eventType: string;
  readonly payload: unknown;
  readonly createdAt: number;
};

const RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
const RETENTION_ROWS = 2_000;
const PRUNE_EVERY = 64;

export class SseEventStore {
  private readonly db: DatabaseSync;
  private readonly stmts = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  /** Append counter: retention pruning amortizes across this many writes. */
  private appends = 0;

  private stmt(sql: string): ReturnType<DatabaseSync["prepare"]> {
    let prepared = this.stmts.get(sql);
    if (prepared === undefined) {
      prepared = this.db.prepare(sql);
      this.stmts.set(sql, prepared);
    }
    return prepared;
  }

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sse_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sse_events_id ON sse_events(id);
    `);
  }

  /** Persist one notification event and return its cursor id. */
  append(eventType: string, payload: unknown, now = Date.now()): number {
    const result = this.stmt("INSERT INTO sse_events (event_type, payload_json, created_at) VALUES (?, ?, ?)")
      .run(eventType, JSON.stringify(payload ?? null), now);
    // Pruning ran on every append; the two DELETEs only move when the table actually overflows,
    // so amortize: the same bound is enforced once per PRUNE_EVERY appends.
    if (++this.appends % PRUNE_EVERY === 0) this.prune(now);
    return Number(result.lastInsertRowid);
  }

  /** Newest cursor id, or 0 when nothing was ever persisted. */
  latestId(): number {
    const row = this.stmt("SELECT MAX(id) AS latest FROM sse_events").get() as { latest: number | null };
    return row.latest ?? 0;
  }

  /**
   * Events after the cursor, oldest first. `approval.requested` rows whose approval already has a
   * resolution anywhere in the table are filtered out: a resolved approval must never re-notify.
   */
  after(cursor: number, limit = 500): StoredSseEvent[] {
    const rows = this.stmt("SELECT id, event_type, payload_json, created_at FROM sse_events WHERE id > ? ORDER BY id ASC LIMIT ?")
      .all(cursor, limit) as unknown as { id: number; event_type: string; payload_json: string; created_at: number }[];
    const resolvedKeys = new Set<string>();
    for (const row of rows) {
      if (row.event_type === "approval.resolved" || row.event_type === "credential.resolved") {
        const key = resolutionKey(row.payload_json);
        if (key !== null) resolvedKeys.add(key);
      }
    }
    // A resolution seen in an earlier slice still filters a later replayed request, so scan the
    // whole table for resolution keys once; the table is small (<= 2000 rows) by design.
    for (const row of this.stmt("SELECT payload_json FROM sse_events WHERE event_type IN ('approval.resolved', 'credential.resolved')")
      .all() as unknown as { payload_json: string }[]) {
      const key = resolutionKey(row.payload_json);
      if (key !== null) resolvedKeys.add(key);
    }
    const events: StoredSseEvent[] = [];
    for (const row of rows) {
      // Parse each payload exactly once: the key check and the emitted event share the result.
      const parsed = row.event_type === "approval.requested" || row.event_type === "credential.request"
        ? { key: resolutionKey(row.payload_json), payload: JSON.parse(row.payload_json) as unknown }
        : { key: null, payload: JSON.parse(row.payload_json) as unknown };
      if (parsed.key !== null && resolvedKeys.has(parsed.key)) continue;
      events.push({
        id: row.id,
        eventType: row.event_type,
        payload: parsed.payload,
        createdAt: row.created_at,
      });
    }
    return events;
  }

  private prune(now: number): void {
    this.stmt("DELETE FROM sse_events WHERE created_at < ?").run(now - RETENTION_MS);
    this.stmt(
      "DELETE FROM sse_events WHERE id < (SELECT MIN(id) FROM (SELECT id FROM sse_events ORDER BY id DESC LIMIT ?))",
    ).run(RETENTION_ROWS);
  }

  close(): void {
    this.db.close();
  }
}

/** Best-effort correlation key of a request/resolution payload: approval id or credential request id. */
function resolutionKey(payloadJson: string): string | null {
  try {
    const payload = JSON.parse(payloadJson) as Record<string, unknown>;
    for (const field of ["approvalId", "requestId", "id", "credentialId"]) {
      const value = payload[field];
      if (typeof value === "string" && value !== "") return `${field}:${value}`;
      if (typeof value === "number") return `${field}:${value}`;
    }
    return null;
  } catch {
    return null;
  }
}
