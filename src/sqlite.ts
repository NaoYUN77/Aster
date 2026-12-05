import type { DatabaseSync } from "node:sqlite";

/**
 * The two primitives every SQLite store needs: a prepared-statement cache (statements live as
 * long as the store) and an immediate transaction wrapper. Pure sugar over `node:sqlite` — no
 * behaviour beyond what each store used to inline.
 */

export type PreparedStatement = ReturnType<DatabaseSync["prepare"]>;

export function stmtCache(db: DatabaseSync): (sql: string) => PreparedStatement {
  const cache = new Map<string, PreparedStatement>();
  return (sql) => {
    let stmt = cache.get(sql);
    if (stmt === undefined) {
      stmt = db.prepare(sql);
      cache.set(sql, stmt);
    }
    return stmt;
  };
}

/** Run `operation` inside BEGIN IMMEDIATE/COMMIT, rolling back when it throws. */
export function withTransaction<T>(db: DatabaseSync, operation: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = operation();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
