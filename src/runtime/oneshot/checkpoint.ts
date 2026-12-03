import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { ArtifactStore, type ArtifactPointer } from "./artifact-store.js";

/**
 * Durable "exit on approval" checkpoints.
 *
 * A one-shot worker never waits for a human: when it hits an action that needs approval it writes
 * this checkpoint, reports `needs_approval`, tears down every resource it holds, and exits. The
 * approval UI records a decision against the approval id; a *fresh* worker is then launched with
 * the grant plus this file's path. `markCheckpointConsumed` flips the file to consumed before the
 * new run starts, so a duplicated approval click can never replay the same pending write twice.
 */

export type CheckpointDecision = "approved" | "denied";

export type PendingAction = {
  readonly toolName: string;
  readonly summary: string;
  /** Small redacted preview of the arguments, for the approval UI. Never a blob. */
  readonly argsPreview?: string;
};

/** The launch fields a resumed worker needs, preserved verbatim from the original launch. */
export type CheckpointResumeInput = {
  readonly objective: string;
  readonly compactSummary?: string;
  readonly eventId?: string;
  readonly modelHint?: string;
  readonly allowedTools?: readonly string[];
  readonly resourceKeys?: readonly string[];
};

export type ApprovalCheckpoint = {
  readonly version: 1;
  readonly runId: string;
  readonly jobId: string;
  readonly approvalId: string;
  /** Idempotency key the resumed worker must reuse for the pending write. */
  readonly idempotencyKey: string;
  readonly pendingAction: PendingAction;
  readonly summary: string;
  readonly completedSteps: readonly string[];
  readonly artifactPointers: readonly ArtifactPointer[];
  readonly resumeInput: CheckpointResumeInput;
  readonly createdAt: string;
  readonly consumedAt: string | null;
  readonly consumedDecision: CheckpointDecision | null;
};

export type SaveCheckpointInput = {
  readonly jobId: string;
  readonly approvalId: string;
  readonly idempotencyKey: string;
  readonly pendingAction: PendingAction;
  readonly summary: string;
  readonly completedSteps?: readonly string[];
  readonly artifactPointers?: readonly ArtifactPointer[];
  readonly resumeInput: CheckpointResumeInput;
};

export type CheckpointFailure =
  | "CHECKPOINT_PATH_INVALID"
  | "CHECKPOINT_NOT_FOUND"
  | "CHECKPOINT_CORRUPT"
  | "CHECKPOINT_EXISTS"
  | "CHECKPOINT_CONSUMED"
  | "CHECKPOINT_IO";

export class CheckpointError extends Error {
  constructor(readonly code: CheckpointFailure, message: string) {
    super(message);
    this.name = "CheckpointError";
  }
}

const CHECKPOINT_FILE = "checkpoint.json";

function isCheckpoint(value: unknown): value is ApprovalCheckpoint {
  if (value === null || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return v.version === 1
    && typeof v.runId === "string"
    && typeof v.jobId === "string"
    && typeof v.approvalId === "string"
    && typeof v.idempotencyKey === "string"
    && typeof v.summary === "string"
    && v.pendingAction !== null && typeof v.pendingAction === "object"
    && typeof (v.pendingAction as Record<string, unknown>).toolName === "string"
    && Array.isArray(v.completedSteps)
    && Array.isArray(v.artifactPointers)
    && v.resumeInput !== null && typeof v.resumeInput === "object"
    && typeof (v.resumeInput as Record<string, unknown>).objective === "string"
    && typeof v.createdAt === "string";
}

export class CheckpointStore {
  readonly #artifacts: ArtifactStore;

  constructor(workspaceDir: string) {
    this.#artifacts = new ArtifactStore(workspaceDir);
  }

  /** `runs/<runId>/checkpoint.json` for a validated run id. */
  checkpointPath(runId: string): string {
    return join(this.#artifacts.runDir(runId), CHECKPOINT_FILE);
  }

  /**
   * Atomically persist the approval checkpoint (0600, write-temp-then-rename). One checkpoint per
   * run: a second approval request in the same run is a contract violation, not an overwrite.
   */
  saveApprovalCheckpoint(runId: string, input: SaveCheckpointInput): { path: string; checkpoint: ApprovalCheckpoint } {
    const path = this.checkpointPath(runId);
    if (existsSync(path)) {
      throw new CheckpointError("CHECKPOINT_EXISTS", `checkpoint already exists for run ${runId}`);
    }
    const checkpoint: ApprovalCheckpoint = Object.freeze({
      version: 1,
      runId,
      jobId: input.jobId,
      approvalId: input.approvalId,
      idempotencyKey: input.idempotencyKey,
      pendingAction: Object.freeze({ ...input.pendingAction }),
      summary: input.summary,
      completedSteps: Object.freeze([...(input.completedSteps ?? [])]),
      artifactPointers: Object.freeze([...(input.artifactPointers ?? [])]),
      resumeInput: Object.freeze({
        ...input.resumeInput,
        allowedTools: input.resumeInput.allowedTools === undefined
          ? undefined
          : Object.freeze([...input.resumeInput.allowedTools]),
        resourceKeys: input.resumeInput.resourceKeys === undefined
          ? undefined
          : Object.freeze([...input.resumeInput.resourceKeys]),
      }),
      createdAt: new Date().toISOString(),
      consumedAt: null,
      consumedDecision: null,
    });
    mkdirSync(this.#artifacts.runDir(runId), { recursive: true });
    const tmp = `${path}.tmp-${randomBytes(6).toString("hex")}`;
    try {
      writeFileSync(tmp, JSON.stringify(checkpoint, null, 2), { mode: 0o600 });
      renameSync(tmp, path);
    } catch (error) {
      throw new CheckpointError("CHECKPOINT_IO", `checkpoint write failed: ${(error as Error).message}`);
    }
    return { path, checkpoint };
  }

  /**
   * Load a checkpoint by path. The path must live under the runs root — pointers from envelopes or
   * wire payloads are untrusted and could otherwise read any JSON file on the host.
   */
  loadApprovalCheckpoint(checkpointPath: string): ApprovalCheckpoint {
    const absolute = resolve(isAbsolute(checkpointPath) ? checkpointPath : join(this.#artifacts.workspaceDir, checkpointPath));
    if (!this.#artifacts.isInsideRuns(absolute)) {
      throw new CheckpointError("CHECKPOINT_PATH_INVALID", "checkpoint path is outside the runs root");
    }
    let raw: string;
    try {
      raw = readFileSync(absolute, "utf8");
    } catch {
      throw new CheckpointError("CHECKPOINT_NOT_FOUND", "checkpoint does not exist");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new CheckpointError("CHECKPOINT_CORRUPT", "checkpoint is not valid JSON");
    }
    if (!isCheckpoint(parsed)) {
      throw new CheckpointError("CHECKPOINT_CORRUPT", "checkpoint payload is malformed");
    }
    return parsed;
  }

  /**
   * Flip a pending checkpoint to consumed, atomically. Throws CHECKPOINT_CONSUMED when it was
   * already consumed — that is the single-writer guarantee that prevents an approval from
   * replaying its write under a second worker.
   */
  markCheckpointConsumed(checkpointPath: string, decision: CheckpointDecision): ApprovalCheckpoint {
    const checkpoint = this.loadApprovalCheckpoint(checkpointPath);
    if (checkpoint.consumedAt !== null) {
      throw new CheckpointError("CHECKPOINT_CONSUMED", `checkpoint for run ${checkpoint.runId} was already consumed`);
    }
    const updated: ApprovalCheckpoint = Object.freeze({
      ...checkpoint,
      consumedAt: new Date().toISOString(),
      consumedDecision: decision,
    });
    const tmp = `${checkpointPath}.tmp-${randomBytes(6).toString("hex")}`;
    try {
      writeFileSync(tmp, JSON.stringify(updated, null, 2), { mode: 0o600 });
      renameSync(tmp, checkpointPath);
    } catch (error) {
      throw new CheckpointError("CHECKPOINT_IO", `checkpoint update failed: ${(error as Error).message}`);
    }
    return updated;
  }
}
