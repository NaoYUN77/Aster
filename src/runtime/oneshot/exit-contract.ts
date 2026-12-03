import type { ArtifactKind, ArtifactPointer } from "./artifact-store.js";

/**
 * The structured exit contract every one-shot worker returns to the main agent.
 *
 * The envelope is the *only* thing that crosses the worker boundary, so its size is contract, not
 * convention: the whole serialized envelope stays under ~800 tokens. `enforceExitContract` is the
 * enforcement point — it clips every field deterministically, and when a `spill` sink is provided
 * it moves oversized text into an artifact and ships the pointer instead of the bytes.
 */

export type RunExitStatus = "succeeded" | "partial" | "needs_approval" | "cancelled" | "failed";

export const EXIT_CONTRACT_LIMITS = {
  /** Serialized-envelope character cap; ~4 chars per token keeps the envelope under ~800 tokens. */
  envelopeChars: 3_200,
  summaryChars: 1_200,
  keyFacts: 8,
  keyFactChars: 200,
  artifacts: 10,
  blockers: 10,
  blockerChars: 200,
  sideEffects: 20,
  sideEffectSummaryChars: 200,
  fieldChars: 200,
} as const;

export type SideEffectStatus = "completed" | "failed" | "skipped" | "pending";

export type SideEffectRecord = {
  readonly toolName: string;
  readonly idempotencyKey: string;
  readonly status: SideEffectStatus;
  readonly summary: string;
};

export type PendingApprovalRef = {
  readonly approvalId: string;
  readonly toolName: string;
  readonly summary: string;
  /** Where the resume checkpoint was written; a fresh worker reads it after the user approves. */
  readonly checkpointPath: string;
  readonly idempotencyKey: string;
};

export type ExitMetrics = {
  readonly durationMs: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly modelId?: string;
};

export type RunExitEnvelope = {
  readonly version: 1;
  readonly runId: string;
  readonly jobId: string;
  readonly status: RunExitStatus;
  readonly summary: string;
  readonly keyFacts: readonly string[];
  /** Pointers only — artifact bodies are never inlined into the envelope. */
  readonly artifacts: readonly ArtifactPointer[];
  readonly pendingApproval?: PendingApprovalRef;
  readonly blockers: readonly string[];
  readonly sideEffects: readonly SideEffectRecord[];
  readonly metrics: ExitMetrics;
};

/** Fields the runner accepts from a worker; the runner stamps runId/jobId/metrics itself. */
export type WorkerOutcome = {
  readonly status?: Exclude<RunExitStatus, "needs_approval" | "cancelled">;
  readonly summary?: string;
  readonly keyFacts?: readonly string[];
  readonly artifacts?: readonly ArtifactPointer[];
  readonly blockers?: readonly string[];
  readonly sideEffects?: readonly SideEffectRecord[];
  readonly metrics?: Partial<ExitMetrics>;
};

export type RawExitInput = Omit<Partial<RunExitEnvelope>, "version" | "metrics" | "status"> & {
  readonly runId: string;
  readonly jobId: string;
  readonly status: RunExitStatus;
  readonly metrics: ExitMetrics;
};

/** Optional sink used to move oversized text out of the envelope into the runs tree. */
export type ExitContractDeps = {
  readonly spill?: (name: string, content: string, kind: ArtifactKind, hint?: string) => ArtifactPointer;
};

const STATUSES: readonly RunExitStatus[] = ["succeeded", "partial", "needs_approval", "cancelled", "failed"];
const SIDE_EFFECT_STATUSES: readonly SideEffectStatus[] = ["completed", "failed", "skipped", "pending"];

function clip(text: unknown, max: number): string {
  const value = typeof text === "string" ? text : String(text ?? "");
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
}

function clipList(values: unknown, maxItems: number, maxChars: number): string[] {
  if (!Array.isArray(values)) return [];
  return values.slice(0, maxItems).map((item) => clip(item, maxChars));
}

function sanitizePointer(pointer: ArtifactPointer): ArtifactPointer {
  return Object.freeze({
    path: String(pointer.path),
    relativePath: String(pointer.relativePath),
    kind: pointer.kind,
    bytes: Number(pointer.bytes) || 0,
    sha256: String(pointer.sha256),
    hint: clip(pointer.hint, EXIT_CONTRACT_LIMITS.fieldChars),
  });
}

function sanitizeSideEffect(record: SideEffectRecord): SideEffectRecord {
  const status = (SIDE_EFFECT_STATUSES as readonly string[]).includes(record.status) ? record.status : "failed";
  return Object.freeze({
    toolName: clip(record.toolName, 80),
    idempotencyKey: clip(record.idempotencyKey, EXIT_CONTRACT_LIMITS.fieldChars),
    status,
    summary: clip(record.summary, EXIT_CONTRACT_LIMITS.sideEffectSummaryChars),
  });
}

/**
 * Clip `raw` into a contract-valid envelope. The order matters: the summary is shortened first
 * (spilling its full text to an artifact when a sink is attached, so nothing is lost), collection
 * fields are capped, then — if the serialized envelope still exceeds the size budget — optional
 * collections are dropped from the tail until the envelope fits. The result is always light enough
 * to hand to the main agent without a second pass.
 */
export function enforceExitContract(raw: RawExitInput, deps: ExitContractDeps = {}): RunExitEnvelope {
  const artifacts: ArtifactPointer[] = Array.isArray(raw.artifacts)
    ? raw.artifacts.slice(0, EXIT_CONTRACT_LIMITS.artifacts).map(sanitizePointer)
    : [];

  let summary = typeof raw.summary === "string" ? raw.summary : String(raw.summary ?? "");
  if (summary.length > EXIT_CONTRACT_LIMITS.summaryChars) {
    const pointer = deps.spill?.(
      "exit-summary.txt",
      summary,
      "exit_overflow",
      `full exit summary (${summary.length} chars)`,
    );
    if (pointer !== undefined) artifacts.unshift(pointer);
    const ref = pointer === undefined ? "" : ` [full text: ${pointer.relativePath}]`;
    summary = `${summary.slice(0, EXIT_CONTRACT_LIMITS.summaryChars - ref.length - 1)}…${ref}`;
  }
  if (artifacts.length > EXIT_CONTRACT_LIMITS.artifacts) {
    artifacts.length = EXIT_CONTRACT_LIMITS.artifacts;
  }

  const envelope: RunExitEnvelope = {
    version: 1,
    runId: clip(raw.runId, EXIT_CONTRACT_LIMITS.fieldChars),
    jobId: clip(raw.jobId, EXIT_CONTRACT_LIMITS.fieldChars),
    status: (STATUSES as readonly string[]).includes(raw.status) ? raw.status : "failed",
    summary,
    keyFacts: Object.freeze(clipList(raw.keyFacts, EXIT_CONTRACT_LIMITS.keyFacts, EXIT_CONTRACT_LIMITS.keyFactChars)),
    artifacts: Object.freeze(artifacts),
    pendingApproval: raw.pendingApproval === undefined
      ? undefined
      : Object.freeze({
          approvalId: clip(raw.pendingApproval.approvalId, EXIT_CONTRACT_LIMITS.fieldChars),
          toolName: clip(raw.pendingApproval.toolName, 80),
          summary: clip(raw.pendingApproval.summary, EXIT_CONTRACT_LIMITS.fieldChars),
          checkpointPath: String(raw.pendingApproval.checkpointPath),
          idempotencyKey: clip(raw.pendingApproval.idempotencyKey, EXIT_CONTRACT_LIMITS.fieldChars),
        }),
    blockers: Object.freeze(clipList(raw.blockers, EXIT_CONTRACT_LIMITS.blockers, EXIT_CONTRACT_LIMITS.blockerChars)),
    sideEffects: Object.freeze(
      (Array.isArray(raw.sideEffects) ? raw.sideEffects : [])
        .slice(0, EXIT_CONTRACT_LIMITS.sideEffects)
        .map(sanitizeSideEffect),
    ),
    metrics: {
      durationMs: Math.max(0, Number(raw.metrics.durationMs) || 0),
      ...(raw.metrics.inputTokens === undefined ? {} : { inputTokens: Number(raw.metrics.inputTokens) || 0 }),
      ...(raw.metrics.outputTokens === undefined ? {} : { outputTokens: Number(raw.metrics.outputTokens) || 0 }),
      ...(raw.metrics.cacheReadTokens === undefined ? {} : { cacheReadTokens: Number(raw.metrics.cacheReadTokens) || 0 }),
      ...(raw.metrics.modelId === undefined ? {} : { modelId: clip(raw.metrics.modelId, 120) }),
    },
  };

  // Final budget pass: shed optional payload until the serialized envelope fits. Facts go first,
  // then blockers, then side effects, then artifact pointers — the summary and status always stay.
  const mutable = envelope as {
    -readonly [K in keyof RunExitEnvelope]: RunExitEnvelope[K];
  };
  const fits = (): boolean => JSON.stringify(envelope).length <= EXIT_CONTRACT_LIMITS.envelopeChars;
  for (const key of ["keyFacts", "blockers", "sideEffects", "artifacts"] as const) {
    while (!fits() && envelope[key].length > 0) {
      mutable[key] = Object.freeze(envelope[key].slice(0, -1)) as never;
    }
    if (fits()) return Object.freeze(envelope);
  }
  while (!fits() && envelope.summary.length > 0) {
    mutable.summary = envelope.summary.slice(0, Math.ceil(envelope.summary.length / 2));
  }
  return Object.freeze(envelope);
}
