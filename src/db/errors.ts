/**
 * Failures of the consolidated `aster.db`. Messages are operator-facing and never carry row
 * contents, secrets or SQL bindings: only codes, migration ids and file names.
 */
export type AsterDbErrorCode =
  | "ASTER_DB_CLOSED"
  | "ASTER_DB_DURABLE_OPEN"
  | "ASTER_DB_PERMISSIONS"
  | "ASTER_DB_MIGRATION_INVALID"
  | "ASTER_DB_MIGRATION_FAILED"
  | "ASTER_DB_NEWER_THAN_APP";

export class AsterDbError extends Error {
  override name = "AsterDbError";
  constructor(readonly code: AsterDbErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}
