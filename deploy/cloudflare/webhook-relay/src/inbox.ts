import { DurableObject } from "cloudflare:workers";
import type { Env, InboxRecord } from "./types";

type Row = {
  id: number;
  hook_id: string;
  event: string;
  delivery_id: string | null;
  payload_json: string;
  received_at: number;
};

/**
 * The public event mailbox: one SQLite-backed Durable Object per owner. Producers' webhook POSTs
 * are durable before `200 OK` is returned, so a VPS outage on the Aster side costs delay, never
 * events. Rows survive until `ack` deletes them (at-least-once) or `expire` reclaims stale ones.
 */
export class Inbox extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.migrate();
    });
  }

  append(hookId: string, event: string, deliveryId: string | null, payloadJson: string): number {
    this.ctx.storage.sql.exec(
      "INSERT INTO events (hook_id, event, delivery_id, payload_json, received_at) VALUES (?, ?, ?, ?, ?)",
      hookId,
      event,
      deliveryId,
      payloadJson,
      Date.now(),
    );
    const row = this.ctx.storage.sql
      .exec<{ id: number }>("SELECT last_insert_rowid() AS id")
      .toArray()[0];
    return Number(row?.id ?? 0);
  }

  pull(limit: number): InboxRecord[] {
    const rows = this.ctx.storage.sql
      .exec<Row>(
        "SELECT id, hook_id, event, delivery_id, payload_json, received_at FROM events ORDER BY id ASC LIMIT ?",
        Math.max(1, Math.min(limit, 100)),
      )
      .toArray();
    return rows.map((row) => ({
      id: row.id,
      hookId: row.hook_id,
      event: row.event,
      deliveryId: row.delivery_id,
      payloadJson: row.payload_json,
      receivedAt: row.received_at,
    }));
  }

  ack(ids: readonly number[]): number {
    let removed = 0;
    for (const id of ids.slice(0, 500)) {
      removed += this.ctx.storage.sql.exec("DELETE FROM events WHERE id = ?", id).rowsWritten;
    }
    return removed;
  }

  /** Reclaim rows older than `maxAgeMs`, then cap the table at `maxRows`. */
  expire(maxAgeMs: number, maxRows: number): number {
    const cutoff = Date.now() - maxAgeMs;
    let removed = this.ctx.storage.sql.exec("DELETE FROM events WHERE received_at < ?", cutoff).rowsWritten;
    removed += this.ctx.storage.sql.exec(
      "DELETE FROM events WHERE id < (SELECT MIN(id) FROM (SELECT id FROM events ORDER BY id DESC LIMIT ?))",
      Math.max(100, Math.min(maxRows, 10_000)),
    ).rowsWritten;
    return removed;
  }

  private migrate(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        hook_id TEXT NOT NULL,
        event TEXT NOT NULL,
        delivery_id TEXT,
        payload_json TEXT NOT NULL,
        received_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_id ON events(id);
    `);
  }
}
