import { chmodSync, closeSync, existsSync, mkdirSync, openSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "@earendil-works/chord/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { CORE_MIGRATIONS } from "./core-schema.js";
import { AsterDbError } from "./errors.js";
import { applyMigrations, type AsterMigration, type MigrationReport } from "./migrations.js";

/** File name of the consolidated database inside DATA_DIR. */
export const ASTER_DB_FILE = "aster.db";

/** Owner read/write only: the file holds the pairing secret and MCP OAuth tokens. */
export const ASTER_DB_MODE = 0o600;

const SIDE_FILES = ["-wal", "-shm"] as const;

export type OpenAsterDbOptions = {
  /** Module migrations applied after the core ones, in order. */
  readonly migrations?: readonly AsterMigration[];
  /** Busy wait for locks held by another process (operator CLIs). Default 5,000 ms. */
  readonly busyTimeoutMs?: number;
  readonly now?: () => number;
};

/** Default path of the consolidated database for a data directory. */
export function asterDbPath(dataDir: string): string {
  return join(dataDir, ASTER_DB_FILE);
}

/**
 * Create the database file owner-only before SQLite opens it. SQLite gives the `-wal` and `-shm`
 * files the main file's permission bits, so fixing the main file first fixes all three; existing
 * files (for example created 0644 by an older build) are tightened as well.
 */
export function secureDatabaseFiles(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  if (!existsSync(path)) closeSync(openSync(path, "a", ASTER_DB_MODE));
  for (const file of [path, ...SIDE_FILES.map((suffix) => `${path}${suffix}`)]) {
    if (!existsSync(file)) continue;
    if ((statSync(file).mode & 0o777) !== ASTER_DB_MODE) chmodSync(file, ASTER_DB_MODE);
  }
}

/** Throw unless the database and its present side files are exactly owner read/write. */
export function assertDatabaseFilesPrivate(path: string): void {
  for (const file of [path, ...SIDE_FILES.map((suffix) => `${path}${suffix}`)]) {
    if (!existsSync(file)) continue;
    const mode = statSync(file).mode & 0o777;
    if (mode !== ASTER_DB_MODE) {
      throw new AsterDbError("ASTER_DB_PERMISSIONS", `${file.slice(file.lastIndexOf("/") + 1)} must be mode 600, found ${mode.toString(8)}`);
    }
  }
}

/**
 * The single SQLite connection behind `aster.db`.
 *
 * Every Aster store and pi-durable's `SqliteStorage` share this one asynchronous, serialized
 * connection. The PR0 gate showed that a second, synchronous `DatabaseSync` on the same file inside
 * the same process stalls the event loop for the full busy timeout and then fails with SQLITE_BUSY
 * whenever its write lands between two awaits of a pi-durable transaction (BEGIN IMMEDIATE held
 * across microtasks). Routing everything through one queue removes that: unrelated operations wait
 * for an open transaction instead of contending for the file lock.
 *
 * Rules for callers:
 * - Use `run/get/all/exec` for single statements and `transaction()` for multi-statement atomicity.
 *   Never call the database itself from inside a transaction callback: it waits for that
 *   transaction and never settles (chord `SqliteDatabase` contract).
 * - Need an inserted row id? Use `INSERT ... RETURNING id` with `get()`.
 */
export class AsterDb implements SqliteExecutor {
  #closed = false;
  #durableOpened = false;

  private constructor(readonly path: string, readonly database: SqliteDatabase, readonly migrations: MigrationReport) {}

  /** Open (creating when absent) `aster.db`, enforce 0600, configure the connection, migrate. */
  static async open(path: string, options: OpenAsterDbOptions = {}): Promise<AsterDb> {
    secureDatabaseFiles(path);
    const database = await openNodeSqliteDatabase(path, { busyTimeoutMs: options.busyTimeoutMs ?? 5_000 });
    try {
      // openNodeSqliteDatabase already set journal_mode=WAL, synchronous=NORMAL and the busy timeout.
      await database.exec("PRAGMA foreign_keys = ON");
      // WAL/SHM are created lazily by SQLite with the main file's mode; re-check after first use.
      secureDatabaseFiles(path);
      const report = await applyMigrations(database, [...CORE_MIGRATIONS, ...(options.migrations ?? [])], options.now);
      secureDatabaseFiles(path);
      return new AsterDb(path, database, report);
    } catch (error) {
      await database.close().catch(() => {});
      throw error;
    }
  }

  async exec(sql: string): Promise<void> {
    return await this.#live().exec(sql);
  }

  async run(sql: string, ...params: SqliteValue[]): Promise<void> {
    return await this.#live().run(sql, ...params);
  }

  async runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return await this.#live().runCounted(sql, ...params);
  }

  async get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return await this.#live().get<T>(sql, ...params);
  }

  async all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return await this.#live().all<T>(sql, ...params);
  }

  async transaction<T>(callback: (tx: SqliteExecutor) => Promise<T>): Promise<T> {
    return await this.#live().transaction(callback);
  }

  /** `aster_meta` value, or undefined. */
  async getMeta(key: string): Promise<string | undefined> {
    return (await this.get<{ value: string }>("SELECT value FROM aster_meta WHERE key = ?", key))?.value;
  }

  async setMeta(key: string, value: string, now: number = Date.now()): Promise<void> {
    await this.run(
      "INSERT INTO aster_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      key, value, now,
    );
  }

  /**
   * pi-durable storage on this same connection. Its `close()` leaves the shared connection open;
   * `AsterDb.close()` owns the connection and must run after the storage (and its Harness) closed.
   * Opened at most once per AsterDb: two storages on one connection would race their id minting.
   */
  async openDurableStorage(): Promise<SqliteStorage> {
    const database = this.#live();
    if (this.#durableOpened) {
      throw new AsterDbError("ASTER_DB_DURABLE_OPEN", "durable storage is already open on this aster.db");
    }
    this.#durableOpened = true;
    const view: SqliteDatabase = {
      exec: (sql) => database.exec(sql),
      run: (sql, ...params) => database.run(sql, ...params),
      runCounted: (sql, ...params) => database.runCounted(sql, ...params),
      get: (sql, ...params) => database.get(sql, ...params),
      all: (sql, ...params) => database.all(sql, ...params),
      transaction: (callback) => database.transaction(callback),
      close: async () => {},
    };
    return SqliteStorage.open(view);
  }

  get closed(): boolean {
    return this.#closed;
  }

  /**
   * Close the connection. The chord adapter runs `wal_checkpoint(TRUNCATE)` first, so a cleanly
   * stopped instance leaves an empty WAL, which the offline volume preflight and backups require.
   */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.database.close();
  }

  #live(): SqliteDatabase {
    if (this.#closed) throw new AsterDbError("ASTER_DB_CLOSED", "aster.db is closed");
    return this.database;
  }
}

/** Convenience: `AsterDb.open(asterDbPath(dataDir), options)`. */
export function openAsterDb(dataDir: string, options?: OpenAsterDbOptions): Promise<AsterDb> {
  return AsterDb.open(asterDbPath(dataDir), options);
}
