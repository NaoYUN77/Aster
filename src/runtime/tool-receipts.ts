import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  RuntimeError,
  type JsonValue,
  type ToolReceipt,
  type ToolReceiptStatus,
} from "./contracts.js";

/**
 * Cross-run side-effect receipts. One-shot workers die and get replaced mid-job; the receipt for
 * each externally visible step is what stops the replacement from sending the same email or filing
 * the same issue twice. `beginStep` decides: a succeeded receipt replays its cached result, an
 * in-flight or uncertain one that is not declared replay-safe demands human confirmation, anything
 * else executes — atomically, so two replacement workers cannot both choose "execute".
 */

export const RUNTIME_RECEIPTS_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS runtime_tool_receipts (
  idempotency_key TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  replay_safe INTEGER NOT NULL,
  status TEXT NOT NULL,
  result_json TEXT,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS runtime_tool_receipts_job
  ON runtime_tool_receipts(job_id);
CREATE INDEX IF NOT EXISTS runtime_tool_receipts_stale
  ON runtime_tool_receipts(status, updated_at);`;

const RECEIPT_COLUMNS = `idempotency_key AS idempotencyKey, job_id AS jobId, run_id AS runId,
  tool_name AS toolName, replay_safe AS replaySafe, status, result_json AS resultJson,
  error_code AS errorCode, created_at AS createdAt, updated_at AS updatedAt`;

function receiptRow(record: Record<string, unknown>): ToolReceipt {
  return Object.freeze({
    idempotencyKey: String(record.idempotencyKey),
    jobId: String(record.jobId),
    runId: String(record.runId),
    toolName: String(record.toolName),
    replaySafe: Number(record.replaySafe) === 1,
    status: String(record.status) as ToolReceiptStatus,
    result: record.resultJson === null ? null : (JSON.parse(String(record.resultJson)) as JsonValue),
    errorCode: record.errorCode === null ? null : String(record.errorCode),
    createdAt: Number(record.createdAt),
    updatedAt: Number(record.updatedAt),
  });
}

function requireText(value: string, field: string, max: number): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new RuntimeError("RECEIPT_INPUT_INVALID", `${field} must not be empty`);
  }
  if (trimmed.length > max) throw new RuntimeError("RECEIPT_INPUT_INVALID", `${field} is too long`);
  return trimmed;
}

function requireEpoch(value: number, field: string): number {
  if (!Number.isFinite(value)) {
    throw new RuntimeError("RECEIPT_INPUT_INVALID", `${field} must be a finite epoch-ms number`);
  }
  return Math.floor(value);
}

/** Deterministic JSON: object keys sorted recursively, so argument order never changes the key. */
export function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
  return `{${entries.join(",")}}`;
}

export interface IdempotencyInput {
  readonly jobId: string;
  readonly stepKey: string;
  readonly toolName: string;
  readonly canonicalArgs?: JsonValue;
}

/**
 * The stable identity of one side-effecting step: same job, same step, same tool, same
 * canonicalized arguments — regardless of which worker run is asking.
 */
export function computeIdempotencyKey(input: IdempotencyInput): string {
  const canonical = canonicalJson({
    args: input.canonicalArgs ?? null,
    jobId: input.jobId,
    stepKey: input.stepKey,
    toolName: input.toolName,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export interface BeginStepInput extends IdempotencyInput {
  readonly runId: string;
  /** True only when re-running the tool is provably harmless (pure reads, upserts). */
  readonly replaySafe: boolean;
  readonly now: number;
}

export type BeginStepResult =
  | { readonly decision: "execute"; readonly receipt: ToolReceipt }
  | { readonly decision: "replay_cached"; readonly receipt: ToolReceipt; readonly result: JsonValue | null }
  | { readonly decision: "needs_human_confirmation"; readonly receipt: ToolReceipt };

export interface ResolveReceiptInput {
  readonly status: "succeeded" | "failed";
  readonly result?: JsonValue | null;
  readonly errorCode?: string;
}

export interface ReceiptFilter {
  readonly status?: ToolReceiptStatus;
  readonly jobId?: string;
  readonly runId?: string;
  readonly limit?: number;
}

export class SqliteToolReceiptStore {
  readonly #db: DatabaseSync;

  constructor(path: string, options: { readonly readOnly?: boolean } = {}) {
    this.#db = new DatabaseSync(path, options.readOnly === true ? { readOnly: true } : {});
    if (options.readOnly === true) {
      this.#db.exec("PRAGMA busy_timeout = 5000");
      return;
    }
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
    this.#db.exec(RUNTIME_RECEIPTS_SCHEMA_SQL);
  }

  /**
   * The replay gate before any externally visible tool call. A `succeeded` receipt returns its
   * stored result — the effect already happened, so nothing runs again. An `in_flight` or
   * `uncertain` receipt can only be re-executed when both the stored record and this caller declare
   * the step replay-safe; otherwise the answer is `needs_human_confirmation`, never a blind retry.
   */
  beginStep(input: BeginStepInput): BeginStepResult {
    const jobId = requireText(input.jobId, "jobId", 256);
    const runId = requireText(input.runId, "runId", 256);
    const stepKey = requireText(input.stepKey, "stepKey", 256);
    const toolName = requireText(input.toolName, "toolName", 256);
    if (typeof input.replaySafe !== "boolean") {
      throw new RuntimeError("RECEIPT_INPUT_INVALID", "replaySafe must be a boolean");
    }
    const at = requireEpoch(input.now, "now");
    const key = computeIdempotencyKey({ jobId, stepKey, toolName, canonicalArgs: input.canonicalArgs });
    return this.#transaction(() => {
      const existing = this.#receipt(key);
      if (existing !== undefined && existing.status === "succeeded") {
        return { decision: "replay_cached", receipt: existing, result: existing.result };
      }
      const unsafe = input.replaySafe === false || (existing !== undefined && !existing.replaySafe);
      if (
        existing !== undefined
        && (existing.status === "in_flight" || existing.status === "uncertain")
        && unsafe
      ) {
        return { decision: "needs_human_confirmation", receipt: existing };
      }
      if (existing === undefined) {
        this.#db.prepare(`INSERT INTO runtime_tool_receipts
          (idempotency_key, job_id, run_id, tool_name, replay_safe, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'in_flight', ?, ?)`)
          .run(key, jobId, runId, toolName, input.replaySafe ? 1 : 0, at, at);
      } else {
        this.#db.prepare(`UPDATE runtime_tool_receipts SET
          run_id = ?, replay_safe = ?, status = 'in_flight', result_json = NULL, error_code = NULL,
          updated_at = ? WHERE idempotency_key = ?`)
          .run(runId, input.replaySafe ? 1 : 0, at, key);
      }
      return { decision: "execute", receipt: this.#require(key) };
    });
  }

  /** The owning run reports the tool call landed; the result becomes replayable. */
  markSucceeded(idempotencyKey: string, runId: string, result: JsonValue | null, now: number): ToolReceipt {
    const at = requireEpoch(now, "now");
    return this.#transaction(() => {
      this.#guardOwned(idempotencyKey, runId);
      this.#db.prepare(`UPDATE runtime_tool_receipts SET status = 'succeeded', result_json = ?,
        error_code = NULL, updated_at = ? WHERE idempotency_key = ?`)
        .run(JSON.stringify(result), at, idempotencyKey);
      return this.#require(idempotencyKey);
    });
  }

  /** The owning run reports a clean failure: no side effect is presumed, so a retry may execute. */
  markFailed(idempotencyKey: string, runId: string, error: string, now: number): ToolReceipt {
    const at = requireEpoch(now, "now");
    const code = requireText(error, "error", 128);
    return this.#transaction(() => {
      this.#guardOwned(idempotencyKey, runId);
      this.#db.prepare(`UPDATE runtime_tool_receipts SET status = 'failed', result_json = NULL,
        error_code = ?, updated_at = ? WHERE idempotency_key = ?`).run(code, at, idempotencyKey);
      return this.#require(idempotencyKey);
    });
  }

  /** The owning run lost contact after the call may have landed; blind replay is forbidden. */
  markUncertain(idempotencyKey: string, runId: string, error: string | null, now: number): ToolReceipt {
    const at = requireEpoch(now, "now");
    const code = error === null ? null : requireText(error, "error", 128);
    return this.#transaction(() => {
      this.#guardOwned(idempotencyKey, runId);
      this.#db.prepare(`UPDATE runtime_tool_receipts SET status = 'uncertain', error_code = ?,
        updated_at = ? WHERE idempotency_key = ?`).run(code, at, idempotencyKey);
      return this.#require(idempotencyKey);
    });
  }

  /**
   * Human settlement of a `needs_human_confirmation` receipt: the operator asserts the effect did
   * (succeeded, with its real result) or did not (failed) happen. Ownership is not required — the
   * human is the authority.
   */
  resolveReceipt(idempotencyKey: string, outcome: ResolveReceiptInput, now: number): ToolReceipt {
    const at = requireEpoch(now, "now");
    if (outcome.status !== "succeeded" && outcome.status !== "failed") {
      throw new RuntimeError("RECEIPT_INPUT_INVALID", "outcome must be succeeded or failed");
    }
    const code = outcome.errorCode === undefined ? null : requireText(outcome.errorCode, "errorCode", 128);
    return this.#transaction(() => {
      const changed = this.#db.prepare(`UPDATE runtime_tool_receipts SET status = ?,
        result_json = ?, error_code = ?, updated_at = ? WHERE idempotency_key = ?`)
        .run(
          outcome.status,
          outcome.status === "succeeded" ? JSON.stringify(outcome.result ?? null) : null,
          code,
          at,
          idempotencyKey,
        );
      if (Number(changed.changes) !== 1) {
        throw new RuntimeError("RECEIPT_NOT_FOUND", "receipt does not exist");
      }
      return this.#require(idempotencyKey);
    });
  }

  /**
   * Crash sweep: rows still in_flight whose last touch predates `staleBefore` (an epoch-ms
   * threshold, typically `now - workerTtl`) are marked uncertain — the run that owned them is gone,
   * so nobody can say whether the effect landed.
   */
  markStaleInFlightAsUncertain(staleBefore: number, now: number): number {
    const threshold = requireEpoch(staleBefore, "staleBefore");
    const at = requireEpoch(now, "now");
    const changed = this.#db.prepare(`UPDATE runtime_tool_receipts SET status = 'uncertain',
      updated_at = ? WHERE status = 'in_flight' AND updated_at <= ?`).run(at, threshold);
    return Number(changed.changes);
  }

  get(idempotencyKey: string): ToolReceipt | undefined {
    return this.#receipt(idempotencyKey);
  }

  list(filter: ReceiptFilter = {}): readonly ToolReceipt[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.status !== undefined) {
      where.push("status = ?");
      params.push(filter.status);
    }
    if (filter.jobId !== undefined) {
      where.push("job_id = ?");
      params.push(filter.jobId);
    }
    if (filter.runId !== undefined) {
      where.push("run_id = ?");
      params.push(filter.runId);
    }
    const limit = Math.max(1, Math.min(filter.limit ?? 200, 1_000));
    const sql = `SELECT ${RECEIPT_COLUMNS} FROM runtime_tool_receipts
      ${where.length === 0 ? "" : `WHERE ${where.join(" AND ")} `}
      ORDER BY created_at ASC, idempotency_key ASC LIMIT ?`;
    const rows = this.#db.prepare(sql).all(...params, limit) as Record<string, unknown>[];
    return rows.map(receiptRow);
  }

  close(): void {
    this.#db.close();
  }

  /** settle methods are for the owning run only; a stale or foreign run is rejected. */
  #guardOwned(idempotencyKey: string, runId: string): void {
    const row = this.#receipt(idempotencyKey);
    if (row === undefined) throw new RuntimeError("RECEIPT_NOT_FOUND", "receipt does not exist");
    if (row.runId !== runId) {
      throw new RuntimeError("RECEIPT_STATE_CONFLICT", "receipt is owned by a different run");
    }
    if (row.status !== "in_flight") {
      throw new RuntimeError("RECEIPT_STATE_CONFLICT", `receipt is ${row.status}, not in_flight`);
    }
  }

  #receipt(idempotencyKey: string): ToolReceipt | undefined {
    const record = this.#db.prepare(`SELECT ${RECEIPT_COLUMNS} FROM runtime_tool_receipts
      WHERE idempotency_key = ?`).get(idempotencyKey) as Record<string, unknown> | undefined;
    return record === undefined ? undefined : receiptRow(record);
  }

  #require(idempotencyKey: string): ToolReceipt {
    const receipt = this.#receipt(idempotencyKey);
    if (receipt === undefined) throw new RuntimeError("RECEIPT_NOT_FOUND", "receipt does not exist");
    return receipt;
  }

  #transaction<T>(operation: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const value = operation();
      this.#db.exec("COMMIT");
      return value;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
}
