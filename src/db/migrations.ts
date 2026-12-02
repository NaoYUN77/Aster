import type { SqliteDatabase, SqliteExecutor } from "@earendil-works/chord/sqlite";
import { AsterDbError } from "./errors.js";

/**
 * One forward-only schema step owned by one module. Ids are stable strings `<module>/<NNN>-<name>`
 * so modules can add steps independently without renumbering each other (PR2-PR4 each own their
 * module prefix). A migration runs in its own transaction together with its bookkeeping row, so a
 * failure leaves neither the schema change nor the record behind.
 */
export type AsterMigration = {
  readonly id: string;
  readonly up: (tx: SqliteExecutor) => Promise<void>;
};

export const MIGRATIONS_TABLE = "aster_migrations";

const ID_SHAPE = /^([a-z][a-z0-9-]{0,31})\/(\d{3})-[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * Tables pi-durable's SqliteStorage creates without a prefix in the same file. Aster migrations
 * must never create these names; `assertNoReservedTables` checks a registry's effect in tests.
 */
export const PI_DURABLE_TABLES: readonly string[] = [
  "durable_schema",
  "durable_metadata",
  "record_ids",
  "conversations",
  "entries",
  "tasks",
  "submissions",
  "documents",
  "document_revisions",
];

/** Validate ids: shape, uniqueness, and strictly increasing step numbers within each module. */
export function validateMigrations(migrations: readonly AsterMigration[]): void {
  const seen = new Set<string>();
  const lastStep = new Map<string, number>();
  for (const migration of migrations) {
    const match = ID_SHAPE.exec(migration.id);
    if (match === null) {
      throw new AsterDbError("ASTER_DB_MIGRATION_INVALID", `migration id ${JSON.stringify(migration.id)} must look like <module>/<NNN>-<name>`);
    }
    if (seen.has(migration.id)) {
      throw new AsterDbError("ASTER_DB_MIGRATION_INVALID", `migration id ${migration.id} is registered twice`);
    }
    seen.add(migration.id);
    const module = match[1]!;
    const step = Number(match[2]);
    const previous = lastStep.get(module);
    if (previous !== undefined && step <= previous) {
      throw new AsterDbError("ASTER_DB_MIGRATION_INVALID", `migration ${migration.id} must come after step ${String(previous).padStart(3, "0")} of module ${module}`);
    }
    lastStep.set(module, step);
  }
}

export type MigrationReport = {
  /** Ids applied by this call, in order. */
  readonly applied: readonly string[];
  /** Ids that were already present. */
  readonly skipped: readonly string[];
};

/**
 * Apply every registered migration that the database has not recorded yet, in registry order.
 * A database that records an id this build does not know was written by a newer Aster; opening it
 * would risk silently ignoring its schema, so that is refused before anything is applied.
 */
export async function applyMigrations(
  db: SqliteDatabase,
  migrations: readonly AsterMigration[],
  now: () => number = Date.now,
): Promise<MigrationReport> {
  validateMigrations(migrations);
  await db.exec(`CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
    id TEXT PRIMARY KEY,
    module TEXT NOT NULL,
    applied_at INTEGER NOT NULL
  )`);
  const recorded = new Set(
    (await db.all<{ id: string }>(`SELECT id FROM ${MIGRATIONS_TABLE}`)).map((row) => row.id),
  );
  const known = new Set(migrations.map((migration) => migration.id));
  const unknown = [...recorded].filter((id) => !known.has(id)).sort();
  if (unknown.length > 0) {
    throw new AsterDbError("ASTER_DB_NEWER_THAN_APP", `aster.db records migrations this build does not know (${unknown.join(", ")}); upgrade Aster instead of opening it with an older version`);
  }
  const applied: string[] = [];
  const skipped: string[] = [];
  for (const migration of migrations) {
    if (recorded.has(migration.id)) {
      skipped.push(migration.id);
      continue;
    }
    try {
      await db.transaction(async (tx) => {
        await migration.up(tx);
        await tx.run(
          `INSERT INTO ${MIGRATIONS_TABLE} (id, module, applied_at) VALUES (?, ?, ?)`,
          migration.id,
          migration.id.slice(0, migration.id.indexOf("/")),
          now(),
        );
      });
    } catch (error) {
      if (error instanceof AsterDbError) throw error;
      throw new AsterDbError("ASTER_DB_MIGRATION_FAILED", `migration ${migration.id} failed and was rolled back`, { cause: error });
    }
    applied.push(migration.id);
  }
  return { applied, skipped };
}
