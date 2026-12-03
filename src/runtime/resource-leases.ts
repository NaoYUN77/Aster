import { DatabaseSync } from "node:sqlite";
import { errorCode } from "../errors.js";
import {
  RuntimeError,
  type JsonValue,
  type ResourceLease,
} from "./contracts.js";

/**
 * Exclusive resource leases with TTL, fencing tokens and teardown hooks. A lease grants one run
 * exclusive use of a keyed resource (a browser profile, a workspace lock, a staging slot). When the
 * holder dies, the lease expires and the next acquirer takes over with a bumped fencing token — so a
 * zombie holder presenting its old token to `assertFencingToken` is rejected before it can write.
 *
 * Teardown hooks bound by `resource_key` prefix ("browser:", "lock:", "staging:") run inside the
 * reclaiming transaction whenever a lease leaves the held state — expiry takeover, reaping,
 * revocation or voluntary release — so orphaned resources are always cleaned up. Hooks must be
 * idempotent: a crash mid-teardown leaves the row, and the next reaper invokes them again.
 */

export const RUNTIME_LEASES_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS runtime_resource_leases (
  resource_key TEXT PRIMARY KEY,
  owner_run_id TEXT NOT NULL,
  fencing_token INTEGER NOT NULL,
  metadata_json TEXT,
  acquired_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);`;

const LEASE_COLUMNS = `resource_key AS resourceKey, owner_run_id AS ownerRunId,
  fencing_token AS fencingToken, metadata_json AS metadataJson,
  acquired_at AS acquiredAt, expires_at AS expiresAt`;

function leaseRow(record: Record<string, unknown>): ResourceLease {
  return Object.freeze({
    resourceKey: String(record.resourceKey),
    ownerRunId: String(record.ownerRunId),
    fencingToken: Number(record.fencingToken),
    metadata: record.metadataJson === null ? null : (JSON.parse(String(record.metadataJson)) as JsonValue),
    acquiredAt: Number(record.acquiredAt),
    expiresAt: Number(record.expiresAt),
  });
}

function requireText(value: string, field: string, max: number): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new RuntimeError("LEASE_INPUT_INVALID", `${field} must not be empty`);
  }
  if (trimmed.length > max) throw new RuntimeError("LEASE_INPUT_INVALID", `${field} is too long`);
  return trimmed;
}

function requireTtl(ttlMs: number): number {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new RuntimeError("LEASE_INPUT_INVALID", "ttlMs must be a positive number");
  }
  return Math.floor(ttlMs);
}

function requireEpoch(value: number): number {
  if (!Number.isFinite(value)) {
    throw new RuntimeError("LEASE_INPUT_INVALID", "now must be a finite epoch-ms number");
  }
  return Math.floor(value);
}

/** Called when a lease leaves the held state while its owner may be gone; must be idempotent. */
export type TeardownHook = (lease: ResourceLease) => void;

export interface TeardownError {
  readonly resourceKey: string;
  readonly code: string;
}

export interface ReapReport {
  readonly reaped: readonly ResourceLease[];
  readonly errors: readonly TeardownError[];
}

export type AcquireLeaseResult =
  | { readonly ok: true; readonly lease: ResourceLease }
  | { readonly ok: false; readonly holderRunId: string; readonly expiresAt: number };

export class SqliteResourceLeaseStore {
  readonly #db: DatabaseSync;
  readonly #hooks: { readonly prefix: string; readonly hook: TeardownHook }[] = [];
  readonly #teardownErrors: TeardownError[] = [];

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
    this.#db.exec(RUNTIME_LEASES_SCHEMA_SQL);
  }

  /** Bind a teardown hook to a `resource_key` prefix; every matching hook runs on release. */
  registerTeardown(prefix: string, hook: TeardownHook): void {
    this.#hooks.push({ prefix: requireText(prefix, "prefix", 128), hook });
  }

  /**
   * Take the lease when the key is free or the current lease has expired — expiry runs the
   * displaced holder's teardown hooks before the key changes hands. An active lease held by
   * someone else reports its holder; a re-acquire by the same run is an idempotent renewal that
   * keeps its fencing token.
   */
  acquire(
    resourceKey: string,
    runId: string,
    ttlMs: number,
    metadata: JsonValue | null,
    now: number,
  ): AcquireLeaseResult {
    const key = requireText(resourceKey, "resourceKey", 256);
    const owner = requireText(runId, "runId", 256);
    const ttl = requireTtl(ttlMs);
    const at = requireEpoch(now);
    const metadataJson = metadata === null ? null : JSON.stringify(metadata);
    return this.#transaction(() => {
      const existing = this.#lease(key);
      if (existing !== undefined && existing.expiresAt > at && existing.ownerRunId !== owner) {
        return { ok: false, holderRunId: existing.ownerRunId, expiresAt: existing.expiresAt };
      }
      if (existing !== undefined && existing.expiresAt <= at) {
        // Expired: the holder is presumed gone. Tear down whatever it left behind first.
        this.#teardownErrors.push(...this.#runTeardowns([existing]));
      }
      if (existing === undefined) {
        this.#db.prepare(`INSERT INTO runtime_resource_leases
          (resource_key, owner_run_id, fencing_token, metadata_json, acquired_at, expires_at)
          VALUES (?, ?, 1, ?, ?, ?)`).run(key, owner, metadataJson, at, at + ttl);
      } else if (existing.ownerRunId === owner && existing.expiresAt > at) {
        this.#db.prepare(`UPDATE runtime_resource_leases SET metadata_json = ?, expires_at = ?
          WHERE resource_key = ?`).run(metadataJson, at + ttl, key);
      } else {
        const taken = this.#db.prepare(`UPDATE runtime_resource_leases SET
            owner_run_id = ?, fencing_token = fencing_token + 1, metadata_json = ?,
            acquired_at = ?, expires_at = ?
          WHERE resource_key = ? AND fencing_token = ?`)
          .run(owner, metadataJson, at, at + ttl, key, existing.fencingToken);
        if (Number(taken.changes) !== 1) {
          throw new RuntimeError("LEASE_NOT_HELD", "lease changed hands during acquisition");
        }
      }
      return { ok: true, lease: this.#require(key) };
    });
  }

  /** Extend a held lease; owner and fencing token must match or the holder has been displaced. */
  renew(resourceKey: string, runId: string, fencingToken: number, ttlMs: number, now: number): ResourceLease {
    const key = requireText(resourceKey, "resourceKey", 256);
    const owner = requireText(runId, "runId", 256);
    const ttl = requireTtl(ttlMs);
    const at = requireEpoch(now);
    return this.#transaction(() => {
      const changed = this.#db.prepare(`UPDATE runtime_resource_leases SET expires_at = ?
        WHERE resource_key = ? AND owner_run_id = ? AND fencing_token = ?`)
        .run(at + ttl, key, owner, fencingToken);
      if (Number(changed.changes) !== 1) this.#conflict(key, fencingToken);
      return this.#require(key);
    });
  }

  /**
   * Validate an external writer's token before it touches the leased resource. A zombie worker
   * presenting a token from before the takeover — or one whose lease has since expired — is
   * rejected with FENCING_TOKEN_STALE.
   */
  assertFencingToken(resourceKey: string, fencingToken: number, now: number): ResourceLease {
    const key = requireText(resourceKey, "resourceKey", 256);
    const at = requireEpoch(now);
    const row = this.#lease(key);
    if (row === undefined) throw new RuntimeError("LEASE_NOT_HELD", "no lease exists for this resource");
    if (row.fencingToken !== fencingToken || row.expiresAt <= at) {
      throw new RuntimeError("FENCING_TOKEN_STALE", "the fencing token no longer matches a live lease");
    }
    return row;
  }

  /** Voluntary release with ownership proof; bound teardowns still run so nothing leaks. */
  release(resourceKey: string, runId: string, fencingToken: number): boolean {
    const key = requireText(resourceKey, "resourceKey", 256);
    return this.#transaction(() => {
      const row = this.#lease(key);
      if (row === undefined || row.ownerRunId !== runId || row.fencingToken !== fencingToken) {
        return false;
      }
      this.#teardownErrors.push(...this.#runTeardowns([row]));
      this.#db.prepare("DELETE FROM runtime_resource_leases WHERE resource_key = ?").run(key);
      return true;
    });
  }

  /** Force-revoke every lease a run holds — run finished, failed, or was killed. */
  revokeByRun(runId: string): ReapReport {
    const owner = requireText(runId, "runId", 256);
    return this.#transaction(() => {
      const rows = this.#db.prepare(`SELECT ${LEASE_COLUMNS} FROM runtime_resource_leases
        WHERE owner_run_id = ?`).all(owner) as Record<string, unknown>[];
      return this.#reap(rows.map(leaseRow));
    });
  }

  /** Reclaim every lease whose TTL has elapsed; each row's bound teardowns run before deletion. */
  reapExpired(now: number): ReapReport {
    const at = requireEpoch(now);
    return this.#transaction(() => {
      const rows = this.#db.prepare(`SELECT ${LEASE_COLUMNS} FROM runtime_resource_leases
        WHERE expires_at <= ?`).all(at) as Record<string, unknown>[];
      return this.#reap(rows.map(leaseRow));
    });
  }

  /**
   * Cold-start sweep: whatever rows survived the previous process are orphaned by definition, so
   * every one is torn down and deleted before the runtime accepts work.
   */
  reapAllOnBoot(): ReapReport {
    return this.#transaction(() => {
      const rows = this.#db.prepare(`SELECT ${LEASE_COLUMNS} FROM runtime_resource_leases`)
        .all() as Record<string, unknown>[];
      return this.#reap(rows.map(leaseRow));
    });
  }

  get(resourceKey: string): ResourceLease | undefined {
    return this.#lease(resourceKey);
  }

  list(): readonly ResourceLease[] {
    const rows = this.#db.prepare(`SELECT ${LEASE_COLUMNS} FROM runtime_resource_leases
      ORDER BY resource_key`).all() as Record<string, unknown>[];
    return rows.map(leaseRow);
  }

  /** Teardown failures from acquire/release paths, where the report channel has no room. */
  drainTeardownErrors(): TeardownError[] {
    return this.#teardownErrors.splice(0, this.#teardownErrors.length);
  }

  close(): void {
    this.#db.close();
  }

  #reap(leases: readonly ResourceLease[]): ReapReport {
    const errors = this.#runTeardowns(leases);
    const remove = this.#db.prepare(
      "DELETE FROM runtime_resource_leases WHERE resource_key = ? AND fencing_token = ?",
    );
    for (const lease of leases) remove.run(lease.resourceKey, lease.fencingToken);
    return { reaped: leases, errors };
  }

  /** Invoke every prefix-bound hook for each lease; failures are collected, never thrown. */
  #runTeardowns(leases: readonly ResourceLease[]): TeardownError[] {
    const errors: TeardownError[] = [];
    for (const lease of leases) {
      for (const { prefix, hook } of this.#hooks) {
        if (!lease.resourceKey.startsWith(prefix)) continue;
        try {
          hook(lease);
        } catch (error) {
          errors.push({ resourceKey: lease.resourceKey, code: errorCode(error) });
        }
      }
    }
    return errors;
  }

  #lease(resourceKey: string): ResourceLease | undefined {
    const record = this.#db.prepare(`SELECT ${LEASE_COLUMNS} FROM runtime_resource_leases
      WHERE resource_key = ?`).get(resourceKey) as Record<string, unknown> | undefined;
    return record === undefined ? undefined : leaseRow(record);
  }

  #require(resourceKey: string): ResourceLease {
    const lease = this.#lease(resourceKey);
    if (lease === undefined) {
      throw new RuntimeError("LEASE_NOT_HELD", "no lease exists for this resource");
    }
    return lease;
  }

  #conflict(resourceKey: string, fencingToken: number): never {
    const row = this.#lease(resourceKey);
    if (row === undefined) throw new RuntimeError("LEASE_NOT_HELD", "no lease exists for this resource");
    if (row.fencingToken !== fencingToken) {
      throw new RuntimeError("FENCING_TOKEN_STALE", "the fencing token no longer matches a live lease");
    }
    throw new RuntimeError("LEASE_NOT_HELD", "the lease is held by a different run");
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
