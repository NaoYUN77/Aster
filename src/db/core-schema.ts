import type { AsterMigration } from "./migrations.js";

/**
 * Core tables of `aster.db` shared by every module. Module-owned tables (web, approvals, usage,
 * reminders, routines, watchers, connectors) arrive with their own migrations in later PRs.
 *
 * - `aster_meta`: file-level facts (schema origin, import provenance). Never secrets.
 * - `settings`: small JSON values such as the pairing identity and the model selection. `secret = 1`
 *   rows are stripped from a default `aster export`.
 * - `oauth_state`: MCP OAuth state per server (tokens: always secret, never exported by default).
 */
export const CORE_MIGRATIONS: readonly AsterMigration[] = [
  {
    id: "core/001-meta-settings-oauth",
    up: async (tx) => {
      await tx.exec(`
        CREATE TABLE aster_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE settings (
          key TEXT PRIMARY KEY,
          value_json TEXT NOT NULL,
          secret INTEGER NOT NULL DEFAULT 0 CHECK (secret IN (0, 1)),
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE oauth_state (
          server TEXT PRIMARY KEY,
          state_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
    },
  },
];
