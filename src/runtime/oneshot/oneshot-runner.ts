import { randomBytes } from "node:crypto";
import { errorCode } from "../../errors.js";
import { ArtifactStore, type ArtifactKind, type ArtifactPointer, type SpillOptions, type SpillResult } from "./artifact-store.js";
import { CheckpointError, CheckpointStore, type ApprovalCheckpoint, type CheckpointDecision } from "./checkpoint.js";
import {
  enforceExitContract,
  type RunExitEnvelope,
  type RunExitStatus,
  type SideEffectRecord,
  type WorkerOutcome,
} from "./exit-contract.js";

export type ApprovalGrant = {
  readonly approvalId: string;
  readonly decision: CheckpointDecision;
  readonly note?: string;
};

export type OneShotLaunchInput = {
  readonly jobId: string;
  readonly eventId?: string;
  readonly objective: string;
  readonly compactSummary?: string;
  readonly artifactPointers?: readonly ArtifactPointer[];
  readonly approvalGrant?: ApprovalGrant;
  readonly modelHint?: string;
  readonly allowedTools?: readonly string[];
  readonly resourceKeys?: readonly string[];
};

export type ApprovalRequest = {
  readonly approvalId?: string;
  readonly toolName: string;
  readonly summary: string;
  readonly argsPreview?: string;
  readonly idempotencyKey?: string;
  readonly completedSteps?: readonly string[];
};

export class ApprovalRequired extends Error {
  constructor(readonly request: ApprovalRequest) {
    super(`approval required: ${request.toolName}`);
    this.name = "ApprovalRequired";
  }
}

export type TeardownFn = () => void | Promise<void>;

export type OneShotContext = {
  readonly runId: string;
  readonly input: OneShotLaunchInput;
  readonly signal: AbortSignal;
  readonly checkpoint?: ApprovalCheckpoint;
  writeArtifact(name: string, content: string | Buffer, kind?: ArtifactKind, hint?: string): ArtifactPointer;
  spillToolOutput(toolName: string, rawText: string, options?: SpillOptions): SpillResult;
  addKeyFact(fact: string): void;
  markStep(step: string): void;
  recordSideEffect(record: SideEffectRecord): void;
  onTeardown(fn: TeardownFn): void;
};

export type WorkerResult = WorkerOutcome | { readonly approval: ApprovalRequest };

export type OneShotWorker = (ctx: OneShotContext) => Promise<WorkerResult | void>;

export type RunPhase = "running" | "cancelling";

export type ActiveRunSnapshot = {
  readonly runId: string;
  readonly jobId: string;
  readonly phase: RunPhase;
  readonly startedAtMs: number;
  readonly elapsedMs: number;
  readonly resourceKeys: readonly string[];
  readonly objective: string;
  readonly resumedFromRunId?: string;
};

export type NeedsApprovalEvent = {
  readonly runId: string;
  readonly jobId: string;
  readonly approvalId: string;
  readonly toolName: string;
  readonly summary: string;
  readonly checkpointPath: string;
  readonly idempotencyKey: string;
  readonly envelope: RunExitEnvelope;
};

export type OneShotRunnerDeps = {
  readonly workspaceDir: string;
  readonly artifactStore?: ArtifactStore;
  readonly checkpointStore?: CheckpointStore;
  readonly runIdFactory?: () => string;
  readonly now?: () => number;
  readonly onNeedsApproval?: (event: NeedsApprovalEvent) => void | Promise<void>;
  readonly onFinished?: (envelope: RunExitEnvelope) => void;
  readonly revokeLease?: (runId: string) => void | Promise<void>;
  readonly log?: (line: string) => void;
};

export type StartedRun = {
  readonly runId: string;
  readonly done: Promise<RunExitEnvelope>;
};

export type RespawnedRun = {
  readonly cancelled: RunExitEnvelope | undefined;
  readonly run: StartedRun;
};

type RunRecord = {
  runId: string;
  input: OneShotLaunchInput;
  controller: AbortController;
  startedAtMs: number;
  phase: RunPhase;
  cancelReason?: string;
  resumedFromRunId?: string;
  teardowns: TeardownFn[];
  keyFacts: string[];
  completedSteps: string[];
  sideEffects: SideEffectRecord[];
  artifacts: ArtifactPointer[];
  leaseRevoked: boolean;
  done: Promise<RunExitEnvelope>;
};

const OBJECTIVE_PREVIEW_CHARS = 160;

function defaultRunId(): string {
  return `run_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || errorCode(error) === "ABORT_ERR");
}

export class OneShotRunner {
  readonly #deps: OneShotRunnerDeps;
  readonly #artifacts: ArtifactStore;
  readonly #checkpoints: CheckpointStore;
  readonly #active = new Map<string, RunRecord>();

  constructor(deps: OneShotRunnerDeps) {
    this.#deps = deps;
    this.#artifacts = deps.artifactStore ?? new ArtifactStore(deps.workspaceDir);
    this.#checkpoints = deps.checkpointStore ?? new CheckpointStore(deps.workspaceDir);
  }

  get artifactStore(): ArtifactStore {
    return this.#artifacts;
  }

  get checkpointStore(): CheckpointStore {
    return this.#checkpoints;
  }

  activeRuns(nowMs?: number): ActiveRunSnapshot[] {
    const now = nowMs ?? this.#now();
    return [...this.#active.values()].map((record) =>
      Object.freeze({
        runId: record.runId,
        jobId: record.input.jobId,
        phase: record.phase,
        startedAtMs: record.startedAtMs,
        elapsedMs: Math.max(0, now - record.startedAtMs),
        resourceKeys: Object.freeze([...(record.input.resourceKeys ?? [])]),
        objective: record.input.objective.slice(0, OBJECTIVE_PREVIEW_CHARS),
        resumedFromRunId: record.resumedFromRunId,
      }),
    );
  }

  startRun(input: OneShotLaunchInput, worker: OneShotWorker, checkpoint?: ApprovalCheckpoint): StartedRun {
    const record: RunRecord = {
      runId: (this.#deps.runIdFactory ?? defaultRunId)(),
      input: Object.freeze({ ...input }),
      controller: new AbortController(),
      startedAtMs: this.#now(),
      phase: "running",
      resumedFromRunId: checkpoint?.runId,
      teardowns: [],
      keyFacts: [],
      completedSteps: [],
      sideEffects: [],
      artifacts: [],
      leaseRevoked: false,
      done: new Promise<RunExitEnvelope>(() => {}),
    };
    this.#active.set(record.runId, record);
    record.done = this.#execute(record, worker, checkpoint);
    return { runId: record.runId, done: record.done };
  }

  async cancelRun(runId: string, reason = "cancelled"): Promise<RunExitEnvelope | undefined> {
    const record = this.#active.get(runId);
    if (record === undefined) return undefined;
    if (record.phase === "running") {
      record.phase = "cancelling";
      record.cancelReason = reason;
      record.controller.abort(new Error(reason));
    }
    return record.done;
  }

  async cancelAndRespawn(
    oldRunId: string,
    nextInput: OneShotLaunchInput,
    worker: OneShotWorker,
    reason = "superseded",
  ): Promise<RespawnedRun> {
    const cancelled = await this.cancelRun(oldRunId, reason);
    return { cancelled, run: this.startRun(nextInput, worker) };
  }

  async resumeAfterApproval(
    checkpointPath: string,
    grant: ApprovalGrant,
    worker: OneShotWorker,
  ): Promise<{ run: StartedRun; checkpoint: ApprovalCheckpoint }> {
    const checkpoint = this.#checkpoints.loadApprovalCheckpoint(checkpointPath);
    if (checkpoint.consumedAt !== null) {
      throw new CheckpointError("CHECKPOINT_CONSUMED", `checkpoint for run ${checkpoint.runId} was already consumed`);
    }
    const consumed = this.#checkpoints.markCheckpointConsumed(checkpointPath, grant.decision);
    const input: OneShotLaunchInput = {
      jobId: consumed.jobId,
      eventId: consumed.resumeInput.eventId,
      objective: consumed.resumeInput.objective,
      compactSummary: consumed.resumeInput.compactSummary,
      artifactPointers: consumed.artifactPointers,
      approvalGrant: grant,
      modelHint: consumed.resumeInput.modelHint,
      allowedTools: consumed.resumeInput.allowedTools,
      resourceKeys: consumed.resumeInput.resourceKeys,
    };
    return { run: this.startRun(input, worker, consumed), checkpoint: consumed };
  }

  #now(): number {
    return (this.#deps.now ?? Date.now)();
  }

  #context(record: RunRecord, checkpoint?: ApprovalCheckpoint): OneShotContext {
    return {
      runId: record.runId,
      input: record.input,
      signal: record.controller.signal,
      checkpoint,
      writeArtifact: (name, content, kind, hint) => {
        const pointer = this.#artifacts.writeArtifact(record.runId, name, content, kind, hint);
        record.artifacts.push(pointer);
        return pointer;
      },
      spillToolOutput: (toolName, rawText, options) => {
        const result = this.#artifacts.spillOversizedToolOutput(record.runId, toolName, rawText, options);
        if (result.spilled) record.artifacts.push(result.pointer);
        return result;
      },
      addKeyFact: (fact) => record.keyFacts.push(fact),
      markStep: (step) => record.completedSteps.push(step),
      recordSideEffect: (sideEffect) => record.sideEffects.push(sideEffect),
      onTeardown: (fn) => record.teardowns.push(fn),
    };
  }

  async #execute(record: RunRecord, worker: OneShotWorker, checkpoint?: ApprovalCheckpoint): Promise<RunExitEnvelope> {
    const ctx = this.#context(record, checkpoint);
    let envelope: RunExitEnvelope;
    try {
      const result = (await worker(ctx)) ?? {};
      const requestedApproval = "approval" in result ? result.approval : undefined;
      if (requestedApproval !== undefined && record.phase === "running") {
        envelope = await this.#approvalExit(record, requestedApproval);
      } else if (record.phase === "cancelling") {
        envelope = this.#finish(record, "cancelled", {
          summary: `run cancelled: ${record.cancelReason ?? "cancelled"}`,
        });
      } else {
        const outcome = result as WorkerOutcome;
        envelope = this.#finish(record, outcome.status ?? "succeeded", outcome);
      }
    } catch (error) {
      if (error instanceof ApprovalRequired && record.phase === "running") {
        envelope = await this.#approvalExit(record, error.request);
      } else if (record.phase === "cancelling" || isAbort(error)) {
        envelope = this.#finish(record, "cancelled", {
          summary: `run cancelled: ${record.cancelReason ?? (error as Error).message}`,
        });
      } else {
        envelope = this.#finish(record, "failed", {
          summary: `worker failed [${errorCode(error)}]: ${(error as Error).message ?? String(error)}`,
        });
      }
    } finally {
      await this.#teardown(record);
      this.#active.delete(record.runId);
    }
    this.#deps.onFinished?.(envelope);
    return envelope;
  }

  async #approvalExit(record: RunRecord, request: ApprovalRequest): Promise<RunExitEnvelope> {
    const approvalId = request.approvalId ?? `apr_${randomBytes(8).toString("hex")}`;
    const idempotencyKey = request.idempotencyKey ?? `${record.runId}:${request.toolName}:pending`;
    const { path } = this.#checkpoints.saveApprovalCheckpoint(record.runId, {
      jobId: record.input.jobId,
      approvalId,
      idempotencyKey,
      pendingAction: {
        toolName: request.toolName,
        summary: request.summary,
        argsPreview: request.argsPreview,
      },
      summary: request.summary,
      completedSteps: [...record.completedSteps, ...(request.completedSteps ?? [])],
      artifactPointers: record.artifacts,
      resumeInput: {
        objective: record.input.objective,
        compactSummary: record.input.compactSummary,
        eventId: record.input.eventId,
        modelHint: record.input.modelHint,
        allowedTools: record.input.allowedTools,
        resourceKeys: record.input.resourceKeys,
      },
    });
    const envelope = this.#finish(record, "needs_approval", {
      summary: request.summary,
      pendingApproval: { approvalId, toolName: request.toolName, summary: request.summary, checkpointPath: path, idempotencyKey },
    });
    try {
      await this.#deps.onNeedsApproval?.({
        runId: record.runId,
        jobId: record.input.jobId,
        approvalId,
        toolName: request.toolName,
        summary: request.summary,
        checkpointPath: path,
        idempotencyKey,
        envelope,
      });
    } catch (error) {
      this.#deps.log?.(`onNeedsApproval failed for ${record.runId}: ${(error as Error).message}`);
    }
    return envelope;
  }

  #finish(
    record: RunRecord,
    status: RunExitStatus,
    outcome: WorkerOutcome & { pendingApproval?: RunExitEnvelope["pendingApproval"] },
  ): RunExitEnvelope {
    return enforceExitContract(
      {
        runId: record.runId,
        jobId: record.input.jobId,
        status,
        summary: outcome.summary ?? "",
        keyFacts: [...record.keyFacts, ...(outcome.keyFacts ?? [])],
        artifacts: [...record.artifacts, ...(outcome.artifacts ?? [])],
        pendingApproval: outcome.pendingApproval,
        blockers: outcome.blockers ?? [],
        sideEffects: [...record.sideEffects, ...(outcome.sideEffects ?? [])],
        metrics: { durationMs: Math.max(0, this.#now() - record.startedAtMs), ...outcome.metrics },
      },
      {
        spill: (name, content, kind, hint) => this.#artifacts.writeArtifact(record.runId, name, content, kind, hint),
      },
    );
  }

  async #teardown(record: RunRecord): Promise<void> {
    if (!record.leaseRevoked) {
      record.leaseRevoked = true;
      try {
        await this.#deps.revokeLease?.(record.runId);
      } catch (error) {
        this.#deps.log?.(`revokeLease failed for ${record.runId}: ${(error as Error).message}`);
      }
    }
    for (const fn of [...record.teardowns].reverse()) {
      try {
        await fn();
      } catch (error) {
        this.#deps.log?.(`teardown failed for ${record.runId}: ${(error as Error).message}`);
      }
    }
    record.teardowns.length = 0;
  }
}
