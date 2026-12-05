import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage, Message, Usage } from "@earendil-works/pi-ai";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  CompactionTask,
  defineDoc,
  defineDocFamily,
  defineExtension,
  hook,
  UsageDoc,
  type CompactionHooks,
  type ConversationId,
  type DocumentReader,
  type EntryId,
  type EntryRecord,
  type Extension,
  type Harness,
  type HookApi,
  type Session,
  type SubmissionRecord,
  type TaskId,
} from "@earendil-works/pi-durable";
import { Type, type Static } from "typebox";
import {
  assertSchema,
  canonicalJson,
  CYCLE_SNAPSHOT_KIND,
  initialWorkingState,
  MEMORY_BUDGET_DEFAULTS,
  MEMORY_LIMITS,
  MEMORY_SCHEMA_VERSION,
  MemoryBudgetSchema,
  MemoryError,
  softContextCapOf,
  WORKING_ANCHOR_KIND,
  WorkingDoc,
  type CycleSnapshot,
  type MemoryBudget,
  type MemoryErrorCode,
  type SnapshotFacts,
  type WorkingState,
} from "./contracts.js";
import { buildSnapshot, renderSnapshot, snapshotFromHead } from "./context.js";
import { readWorkingAt } from "./working.js";

export const SUMMARY_USAGE_KEY = "app/summary";
export const COMPACTION_SUMMARY_KIND = "personal.compaction.summary";
export const COMPACTION_TURN_KIND = "personal.compaction.turn";
export const COMPACTION_TURN_COUNTER_KIND = "personal.compaction.turn-counter";

export type CompactionCommitter = Pick<Session, "commit">;

export type SummaryModelRef = { readonly provider: string; readonly modelId: string };

export type SummaryModelSource = SummaryModelRef | (() => SummaryModelRef);

export type CompactionObservation = {
  readonly taskId: TaskId;
  readonly conversationId: ConversationId;
  readonly key: string;
  readonly outcome: "succeeded" | "reused" | "declined";
  readonly attempts: number;
  readonly errorCode: MemoryErrorCode | null;
};

export type CompactionUsageObservation = {
  readonly conversationId: ConversationId;
  readonly provider: string;
  readonly modelId: string;
  readonly usage: Usage;
  readonly stopReason: AssistantMessage["stopReason"];
  readonly durationMs: number;
};

export type CompactionExtensionOptions = {
  readonly commit: CompactionCommitter;
  readonly model: SummaryModelSource;
  readonly budget?: MemoryBudget;
  readonly facts?: SnapshotFacts | (() => SnapshotFacts | Promise<SnapshotFacts>);
  readonly maxAttempts?: number;
  readonly onResult?: (observation: CompactionObservation) => void;
  readonly onUsage?: (observation: CompactionUsageObservation) => void;
};

const Version = Type.Literal(MEMORY_SCHEMA_VERSION);
const Identifier = Type.String({ pattern: "^[A-Za-z0-9._:#-]{1,64}$" });
const Timestamp = Type.Integer({ minimum: 0 });
const EntryIdSchema = Type.Unsafe<EntryId>(Type.Integer({ minimum: 1 }));

export const CompactionSummaryRecordSchema = Type.Object(
  {
    version: Version,
    key: Identifier,
    status: Type.Union([Type.Literal("succeeded"), Type.Literal("failed")]),
    cycleId: Type.Union([Identifier, Type.Null()]),
    narrative: Type.Union([Type.String({ maxLength: MEMORY_LIMITS.narrative }), Type.Null()]),
    rendered: Type.Union([Type.String({ maxLength: MEMORY_LIMITS.snapshotText }), Type.Null()]),
    provider: Type.String({ minLength: 1, maxLength: 64 }),
    modelId: Type.String({ minLength: 1, maxLength: 64 }),
    attempts: Type.Integer({ minimum: 0, maximum: 16 }),
    errorCode: Type.Union([Type.String({ maxLength: 64 }), Type.Null()]),
    errorMessage: Type.Union([Type.String({ maxLength: 500 }), Type.Null()]),
    firstKept: EntryIdSchema,
    through: Type.Union([EntryIdSchema, Type.Null()]),
    at: Timestamp,
  },
  { additionalProperties: false },
);
export type CompactionSummaryRecord = Static<typeof CompactionSummaryRecordSchema>;

export const CompactionSummaryDoc = defineDocFamily({
  kind: COMPACTION_SUMMARY_KIND,
  version: MEMORY_SCHEMA_VERSION,
  family: true,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  checkpointWhen: () => false,
  initial: (seed: CompactionSummaryRecord): CompactionSummaryRecord => seed,
});

const UNSET_SUMMARY = { at: -1 } as unknown as CompactionSummaryRecord;

export async function readCompactionSummary(
  reader: DocumentReader,
  conversationId: ConversationId,
  key: string,
  context: Context,
): Promise<CompactionSummaryRecord | undefined> {
  const stored = await reader.snapshot(CompactionSummaryDoc, conversationId, key, context);
  if (stored === undefined || (stored as CompactionSummaryRecord).at === UNSET_SUMMARY.at) return undefined;
  return assertSchema<CompactionSummaryRecord>(CompactionSummaryRecordSchema, stored, "corrupt-state");
}

async function persistSummaryRecord(
  committer: CompactionCommitter,
  conversationId: ConversationId,
  record: CompactionSummaryRecord,
  context: Context,
): Promise<void> {
  await committer.commit(async (tx) => {
    const slot = await tx.doc(CompactionSummaryDoc, conversationId, record.key, UNSET_SUMMARY);
    Object.assign(slot, detach(record));
  }, context);
}

export function deriveCompactionKey(input: {
  readonly conversationId: ConversationId;
  readonly firstKept: EntryId;
  readonly through: EntryId | null;
  readonly anchor: EntryId | null;
  readonly previousCycleId: string | null;
  readonly previousThrough: EntryId | null;
  readonly facts: SnapshotFacts;
  readonly model: SummaryModelRef;
  readonly budget: MemoryBudget;
}): string {
  const digest = createHash("sha256")
    .update(canonicalJson({
      conversationId: input.conversationId,
      firstKept: input.firstKept,
      through: input.through,
      anchor: input.anchor,
      previousCycleId: input.previousCycleId,
      previousThrough: input.previousThrough,
      facts: input.facts,
      provider: input.model.provider,
      modelId: input.model.modelId,
      narrativeTokens: input.budget.narrativeTokens,
      snapshotTokens: input.budget.snapshotTokens,
    }))
    .digest("hex");
  return `s${digest.slice(0, 40)}`;
}

export const CompactionTurnReceiptSchema = Type.Object(
  {
    version: Version,
    requestId: Identifier,
    turn: Type.Integer({ minimum: 1 }),
    at: Timestamp,
  },
  { additionalProperties: false },
);
export type CompactionTurnReceipt = Static<typeof CompactionTurnReceiptSchema>;

export const CompactionTurnDoc = defineDocFamily({
  kind: COMPACTION_TURN_KIND,
  version: MEMORY_SCHEMA_VERSION,
  family: true,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  checkpointWhen: () => false,
  initial: (seed: CompactionTurnReceipt): CompactionTurnReceipt => seed,
});

const CompactionTurnCounterSchema = Type.Object(
  { version: Version, count: Type.Integer({ minimum: 0 }) },
  { additionalProperties: false },
);
type CompactionTurnCounter = Static<typeof CompactionTurnCounterSchema>;

export const CompactionTurnCounterDoc = defineDoc({
  kind: COMPACTION_TURN_COUNTER_KIND,
  version: MEMORY_SCHEMA_VERSION,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  checkpointWhen: () => false,
  initial: (): CompactionTurnCounter => ({ version: MEMORY_SCHEMA_VERSION, count: 0 }),
});

const UNSET_TURN = { at: -1 } as unknown as CompactionTurnReceipt;

export async function recordCompletedUserRequest(
  committer: CompactionCommitter,
  conversationId: ConversationId,
  requestId: string,
  context: Context,
  budget: MemoryBudget = MEMORY_BUDGET_DEFAULTS,
): Promise<{ readonly completedUserTurns: number; readonly shouldEvaluate: boolean }> {
  if (!/^[A-Za-z0-9._:#-]{1,64}$/.test(requestId)) {
    throw new MemoryError("invalid-input", "A request id must be a memory identifier", { detail: { requestId } });
  }
  const evaluateAfter = budget.evaluateAfterUserTurns;
  const completedUserTurns = await committer.commit(async (tx) => {
    const slot = await tx.doc(CompactionTurnDoc, conversationId, requestId, UNSET_TURN);
    const counter = await tx.doc(CompactionTurnCounterDoc, conversationId);
    if ((slot as CompactionTurnReceipt).at !== UNSET_TURN.at) {
      return assertSchema<CompactionTurnCounter>(CompactionTurnCounterSchema, counter, "corrupt-state").count;
    }
    const count = assertSchema<CompactionTurnCounter>(CompactionTurnCounterSchema, counter, "corrupt-state").count + 1;
    counter.count = count;
    Object.assign(slot, { version: MEMORY_SCHEMA_VERSION, requestId, turn: count, at: Date.now() });
    return count;
  }, context);
  return {
    completedUserTurns,
    shouldEvaluate: completedUserTurns > 0 && completedUserTurns % evaluateAfter === 0,
  };
}

export async function readCompactionTurnCount(
  reader: DocumentReader,
  conversationId: ConversationId,
  context: Context,
): Promise<number> {
  const stored = await reader.snapshot(CompactionTurnCounterDoc, conversationId, context);
  if (stored === undefined) return 0;
  return assertSchema<CompactionTurnCounter>(CompactionTurnCounterSchema, stored, "corrupt-state").count;
}

export function nativeCompactionPolicy(
  budget: MemoryBudget,
  reserveTokens: number,
  contextWindow?: number,
): { readonly enabled: true; readonly reserveTokens: number; readonly keepRecentTokens: number; readonly backgroundTokens: number } {
  assertSchema<MemoryBudget>(MemoryBudgetSchema, budget, "invalid-input");
  if (!Number.isInteger(reserveTokens) || reserveTokens <= 0) {
    throw new MemoryError("invalid-input", "reserveTokens must be a positive integer", { detail: { reserveTokens } });
  }
  let backgroundTokens = budget.backgroundTargetTokens;
  if (contextWindow !== undefined) {
    if (!Number.isInteger(contextWindow) || contextWindow <= reserveTokens) {
      throw new MemoryError("budget-exceeded", "The context window leaves no room beyond the reserve", {
        detail: { contextWindow, reserveTokens },
      });
    }
    const { blocking, background } = compactionThresholds(contextWindow, reserveTokens, budget);
    if (background <= 0) {
      throw new MemoryError("budget-exceeded", "The background target must stay below the blocking threshold", {
        detail: { contextWindow, reserveTokens, backgroundTargetTokens: budget.backgroundTargetTokens, blocking },
      });
    }
    if (budget.recentVerbatimTokens >= blocking) {
      throw new MemoryError("budget-exceeded", "The verbatim tail must fit below the blocking threshold", {
        detail: { recentVerbatimTokens: budget.recentVerbatimTokens, blocking },
      });
    }
    backgroundTokens = blocking - background;
  }
  return {
    enabled: true,
    reserveTokens,
    keepRecentTokens: budget.recentVerbatimTokens,
    backgroundTokens,
  };
}

export function compactionThresholds(
  contextWindow: number,
  reserveTokens: number,
  budget: MemoryBudget,
): { readonly blocking: number; readonly background: number } {
  const blocking = contextWindow - reserveTokens;
  return { blocking, background: Math.min(blocking - budget.backgroundTargetTokens, softContextCapOf(budget)) };
}

export type CompactionEvaluation =
  | { readonly kind: "token"; readonly level: "blocking" | "background" }
  | { readonly kind: "rounds" }
  | { readonly kind: "none" };

export function evaluateCompaction(input: {
  readonly inputTokens: number;
  readonly contextWindow: number;
  readonly reserveTokens: number;
  readonly budget: MemoryBudget;
  readonly completedUserTurns: number;
  readonly compactableTokens: number;
}): CompactionEvaluation {
  const { blocking, background } = compactionThresholds(input.contextWindow, input.reserveTokens, input.budget);
  if (input.inputTokens >= blocking) return { kind: "token", level: "blocking" };
  if (input.inputTokens >= background) return { kind: "token", level: "background" };
  if (input.completedUserTurns >= input.budget.evaluateAfterUserTurns && input.compactableTokens > 0) {
    return { kind: "rounds" };
  }
  return { kind: "none" };
}

export type PrefixFingerprint = {
  readonly digest: string;
  readonly instructions: string;
  readonly snapshot: string;
  readonly tools: string;
};

export function requestPrefixFingerprint(input: {
  readonly instructionsText: string;
  readonly snapshotText: string;
  readonly toolNames: readonly string[];
}): PrefixFingerprint {
  const instructions = digestText(input.instructionsText);
  const snapshot = digestText(input.snapshotText);
  const tools = digestText(canonicalJson([...input.toolNames]));
  return { digest: digestText(canonicalJson({ instructions, snapshot, tools })), instructions, snapshot, tools };
}

export type PrefixBlock = "instructions" | "snapshot" | "tools";

export function comparePrefix(
  previous: PrefixFingerprint,
  next: PrefixFingerprint,
): { readonly prefixChanged: boolean; readonly changedBlocks: readonly PrefixBlock[] } {
  const changedBlocks: PrefixBlock[] = [];
  if (previous.instructions !== next.instructions) changedBlocks.push("instructions");
  if (previous.snapshot !== next.snapshot) changedBlocks.push("snapshot");
  if (previous.tools !== next.tools) changedBlocks.push("tools");
  return { prefixChanged: changedBlocks.length > 0, changedBlocks };
}

function digestText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

const SUMMARY_OPEN = "<summary>";
const SUMMARY_CLOSE = "</summary>";

export function summaryBodyOfEntry(entry: EntryRecord): string | undefined {
  for (const message of entry.model ?? []) {
    const text = messageText(message);
    const open = text.indexOf(SUMMARY_OPEN);
    if (open === -1) continue;
    const close = text.lastIndexOf(SUMMARY_CLOSE);
    if (close <= open) continue;
    let body = text.slice(open + SUMMARY_OPEN.length, close);
    if (body.startsWith("\n")) body = body.slice(1);
    if (body.endsWith("\n")) body = body.slice(0, -1);
    return body;
  }
  return undefined;
}

export function publishedSnapshot(entry: EntryRecord): CycleSnapshot | undefined {
  const body = summaryBodyOfEntry(entry);
  return body === undefined ? undefined : snapshotFromHead(body);
}

export type CompactionConfirmDeps = {
  readonly getTask: (
    taskId: TaskId,
    context: Context,
  ) => Promise<
    | {
        readonly state: {
          readonly status: string;
          readonly outcome?: {
            readonly status: string;
            readonly result?: { readonly entryId?: EntryId; readonly submissionId?: unknown };
          };
        };
      }
    | undefined
  >;
  readonly submissionByRequest: (
    conversationId: ConversationId,
    requestId: string,
    context: Context,
  ) => Promise<SubmissionRecord | undefined>;
  readonly contextView: (
    conversationId: ConversationId,
    context: Context,
  ) => Promise<{ readonly head: EntryRecord | undefined }>;
};

export type CompactionConfirmation =
  | { readonly status: "pending"; readonly reason: string }
  | { readonly status: "not-published"; readonly reason: string }
  | {
      readonly status: "switched";
      readonly entryId: EntryId;
      readonly snapshot: CycleSnapshot | undefined;
      readonly native: boolean;
    };

export async function confirmCompactionCycle(
  deps: CompactionConfirmDeps,
  conversationId: ConversationId,
  taskId: TaskId,
  context: Context,
): Promise<CompactionConfirmation> {
  const task = await deps.getTask(taskId, context);
  if (task === undefined) return { status: "not-published", reason: "task-not-found" };
  if (task.state.status !== "terminal") return { status: "pending", reason: "task-not-terminal" };
  const outcome = task.state.outcome;
  if (outcome === undefined) return { status: "pending", reason: "task-not-terminal" };
  if (outcome.status === "failed" || outcome.status === "aborted" || outcome.status === "faulted" || outcome.status === "orphaned") {
    return { status: "not-published", reason: `task-${outcome.status}` };
  }
  if (outcome.status !== "completed") return { status: "not-published", reason: `task-${outcome.status}` };

  const result = outcome.result ?? {};
  if (result.entryId !== undefined) {
    const view = await deps.contextView(conversationId, context);
    if (view.head === undefined || view.head.id !== result.entryId) {
      return { status: "not-published", reason: "head-mismatch" };
    }
    return switched(view.head);
  }
  const submission = await deps.submissionByRequest(conversationId, `compaction:${taskId}`, context);
  if (submission === undefined) {
    return { status: "not-published", reason: "nothing-compacted" };
  }
  if (submission.status === "queued" || submission.status === "placed") {
    return { status: "pending", reason: `submission-${submission.status}` };
  }
  if (submission.status === "unanswered") {
    return { status: "not-published", reason: `submission-unanswered:${submission.reason ?? "stale"}` };
  }
  const view = await deps.contextView(conversationId, context);
  if (view.head === undefined || submission.entry === undefined || view.head.id !== submission.entry) {
    return { status: "not-published", reason: "head-mismatch" };
  }
  return switched(view.head);
}

function switched(head: EntryRecord): CompactionConfirmation {
  const snapshot = publishedSnapshot(head);
  return { status: "switched", entryId: head.id, snapshot, native: snapshot === undefined };
}

export function createHarnessConfirmDeps(harness: Harness): CompactionConfirmDeps {
  return {
    getTask: async (taskId, context) => (await harness.getTask(taskId, context)) as never,
    submissionByRequest: (conversationId, requestId, context) =>
      harness.commit(async (tx) => tx.submissionByRequest(conversationId, requestId), context),
    contextView: async (conversationId, context) => {
      const conversation = await harness.conversation(conversationId, context);
      if (conversation === undefined) {
        throw new MemoryError("not-covered", "Conversation is not visible to this harness", { detail: { conversationId } });
      }
      const view = await conversation.context(context);
      return { head: view.head };
    },
  };
}

export const SUMMARY_SYSTEM_PROMPT = `You are a context summarization assistant. Read the conversation and output ONLY a concise structured handover narrative for the next LLM turn.

Do NOT continue the conversation. Do NOT answer pending user questions. Do NOT invent facts.
Preserve dates and times exactly as stated: never invent or complete a missing year, month, or day — when the source gives only a month and a day, write only the month and the day. Do not emit any structured JSON state block: the host appends the exact working state separately.

Always organize the narrative using these exact headings (omit a bullet only if genuinely none; fold earlier summary facts into the same sections):
## Goal & Status
- Current goal, what is completed, what is in progress, and what is blocked.
## Hard Constraints (DO NOT VIOLATE)
- Copy every explicit user ban, tool restriction (e.g., "do NOT run bash", "use built-in tools only"), style/language rule, and safety preference verbatim.
## Failed Attempts (DO NOT RETRY)
- Record every tool call, command, or approach that already failed, its exact error/reason, and the alternative to use instead so the next turn never retries it.
## Active File Paths & Edits
- Exact verbatim file paths, symbol/function names, and what was modified or still needs editing.
## Decisions & Rationale
- Key decisions, rationale, and exact error messages or dates.
## Exact Next Steps
- Concrete immediate next actions and commands agreed upon (e.g., running tests before committing).`;

const TOOL_RESULT_MAX_CHARS = 2_000;

export function createCompactionExtension(options: CompactionExtensionOptions): Extension {
  if (options.commit === undefined || typeof options.commit.commit !== "function") {
    throw new MemoryError("invalid-input", "createCompactionExtension requires a host commit");
  }
  const initialModel = typeof options.model === "function" ? options.model() : options.model;
  if (initialModel.provider.length === 0 || initialModel.modelId.length === 0) {
    throw new MemoryError("invalid-input", "createCompactionExtension requires a summary model ref");
  }
  const budget = options.budget ?? MEMORY_BUDGET_DEFAULTS;
  assertSchema<MemoryBudget>(MemoryBudgetSchema, budget, "invalid-input");
  const maxAttempts = options.maxAttempts ?? 2;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 5) {
    throw new MemoryError("invalid-input", "maxAttempts must be an integer in 1..5", { detail: { maxAttempts } });
  }
  const config: Required<Omit<CompactionExtensionOptions, "onResult" | "onUsage" | "budget" | "facts" | "maxAttempts">> & {
    readonly budget: MemoryBudget;
    readonly facts: CompactionExtensionOptions["facts"];
    readonly maxAttempts: number;
    readonly onResult: CompactionExtensionOptions["onResult"];
    readonly onUsage: CompactionExtensionOptions["onUsage"];
  } = {
    commit: options.commit,
    model: options.model,
    budget,
    facts: options.facts,
    maxAttempts,
    onResult: options.onResult,
    onUsage: options.onUsage,
  };

  return defineExtension({
    name: "memory-compaction",
    hooks: [
      hook(CompactionTask, {
        beforeCompact: async (compaction, api, ctx) => {
          ctx.abortSignal?.throwIfAborted();
          const facts = await resolveFacts(config.facts);
          const outcome = await runCompaction(config, compaction, api, ctx, facts).catch((error: unknown) => {
            if ((ctx.abortSignal?.aborted ?? false) || isAbortError(error)) throw error;
            return {
              kind: "declined" as const,
              key: undefined,
              attempts: 0,
              error: error instanceof MemoryError ? error : new MemoryError("model-failure", "Compaction failed unexpectedly"),
            };
          });
          if (outcome.key !== undefined) {
            notify(config, {
              taskId: api.taskId,
              conversationId: api.conversationId,
              key: outcome.key,
              outcome: outcome.kind,
              attempts: outcome.attempts,
              errorCode: outcome.kind === "declined" ? outcome.error.code : null,
            });
          }
          return outcome.kind === "declined"
            ? { kind: "decline" as const }
            : { kind: "summary" as const, summary: outcome.rendered };
        },
      }),
    ],
  });
}

type HookOutcome =
  | { readonly kind: "succeeded" | "reused"; readonly key: string; readonly attempts: number; readonly rendered: string }
  | { readonly kind: "declined"; readonly key: string | undefined; readonly attempts: number; readonly error: MemoryError };

type BeforeCompactInput = Parameters<CompactionHooks["beforeCompact"]>[0];

async function runCompaction(
  config: {
    readonly commit: CompactionCommitter;
    readonly model: SummaryModelSource;
    readonly budget: MemoryBudget;
    readonly facts: CompactionExtensionOptions["facts"];
    readonly maxAttempts: number;
    readonly onUsage: CompactionExtensionOptions["onUsage"];
  },
  compaction: BeforeCompactInput,
  api: HookApi,
  ctx: Context,
  facts: SnapshotFacts,
): Promise<HookOutcome> {
  const { conversationId } = api;
  const modelRef = typeof config.model === "function" ? config.model() : config.model;
  const entries = compaction.entries;
  const through = entries.length === 0 ? null : entries[entries.length - 1]!.id;

  let previous: CycleSnapshot | undefined;
  let previousNarrative = "";
  const headEntry = entries[0];
  if (headEntry !== undefined && (headEntry.kind === "pi.compaction" || headEntry.kind === CYCLE_SNAPSHOT_KIND)) {
    const body = summaryBodyOfEntry(headEntry);
    if (body !== undefined) {
      try {
        previous = snapshotFromHead(body);
      } catch (error) {
        const failure = error instanceof MemoryError ? error : new MemoryError("corrupt-state", "Previous snapshot is unreadable");
        const key = deriveCompactionKey({
          conversationId, firstKept: compaction.firstKept, through, anchor: lastAnchor(entries),
          previousCycleId: null, previousThrough: null, facts, model: modelRef, budget: config.budget,
        });
        await persistFailure(config, conversationId, key, compaction.firstKept, through, 0, failure, ctx);
        return { kind: "declined", key, attempts: 0, error: failure };
      }
      previousNarrative = previous === undefined ? body : previous.narrative;
    }
  }
  const previousThrough = previous?.sources?.through ?? null;

  const anchor = lastAnchor(entries);
  const key = deriveCompactionKey({
    conversationId, firstKept: compaction.firstKept, through, anchor,
    previousCycleId: previous?.cycleId ?? null, previousThrough, facts, model: modelRef, budget: config.budget,
  });
  const saved = await readCompactionSummary(api, conversationId, key, ctx).catch(() => undefined);
  if (saved !== undefined && saved.status === "succeeded" && saved.rendered !== null && saved.narrative !== null) {
    const reused = validateSaved(saved, compaction.firstKept, through);
    if (reused !== undefined) return { kind: "reused", key, attempts: saved.attempts, rendered: reused };
  }

  let baseline: WorkingState;
  let boundaryAnchor: EntryId;
  if (anchor !== null) {
    try {
      baseline = await readWorkingAt(api, conversationId, anchor, ctx);
    } catch (error) {
      const failure = error instanceof MemoryError ? error : new MemoryError("not-covered", "Boundary state is unreadable");
      await persistFailure(config, conversationId, key, compaction.firstKept, through, 0, failure, ctx);
      return { kind: "declined", key, attempts: 0, error: failure };
    }
    boundaryAnchor = anchor;
  } else {
    const probe = through;
    if (probe === null) {
      const failure = new MemoryError("invalid-input", "Compaction replaced no entries");
      await persistFailure(config, conversationId, key, compaction.firstKept, through, 0, failure, ctx);
      return { kind: "declined", key, attempts: 0, error: failure };
    }
    let probed: Readonly<WorkingState> | undefined;
    try {
      probed = await api.snapshotAsOf(WorkingDoc, conversationId, probe, ctx);
    } catch (error) {
      const failure = new MemoryError("not-covered", "Working state is not addressable at the boundary", { cause: error });
      await persistFailure(config, conversationId, key, compaction.firstKept, through, 0, failure, ctx);
      return { kind: "declined", key, attempts: 0, error: failure };
    }
    if (probed !== undefined) {
      const failure = new MemoryError(
        "not-covered",
        "Working state exists at the boundary but no anchor in the replaced range pins it; refusing to guess the boundary revision",
      );
      await persistFailure(config, conversationId, key, compaction.firstKept, through, 0, failure, ctx);
      return { kind: "declined", key, attempts: 0, error: failure };
    }
    baseline = initialWorkingState();
    boundaryAnchor = probe;
  }

  const model = api.models.getModel(modelRef.provider, modelRef.modelId);
  if (model === undefined) {
    const failure = new MemoryError("model-failure", `Summary model ${modelRef.provider}/${modelRef.modelId} is not available`);
    await persistFailure(config, conversationId, key, compaction.firstKept, through, 0, failure, ctx);
    return { kind: "declined", key, attempts: 0, error: failure };
  }
  const hasPrevious = previous !== undefined || previousNarrative.length > 0;
  const source = summarySource(compaction.messages, previousNarrative, hasPrevious, compaction.instructions);
  const maxTokens = model.maxTokens > 0
    ? Math.min(config.budget.narrativeTokens, model.maxTokens)
    : config.budget.narrativeTokens;

  let attempts = 0;
  let narrative: string | undefined;
  let lastFailure: MemoryError | undefined;
  while (attempts < config.maxAttempts) {
    attempts += 1;
    const now = Date.now();
    const message = await api.models.completeSimple(model, {
      messages: [
        { role: "system", content: SUMMARY_SYSTEM_PROMPT, timestamp: now },
        { role: "user", content: [{ type: "text", text: source }], timestamp: now },
      ],
    }, { signal: ctx.abortSignal, cacheRetention: "none", maxTokens });
    if (message.usage !== undefined) {
      await recordSummaryUsage(config.commit, conversationId, message.usage, ctx);
      if (config.onUsage !== undefined) {
        try {
          config.onUsage({
            conversationId,
            provider: modelRef.provider,
            modelId: modelRef.modelId,
            usage: message.usage,
            stopReason: message.stopReason,
            durationMs: Math.max(0, Date.now() - now),
          });
        } catch {
        }
      }
    }
    if (message.stopReason === "aborted") {
      ctx.abortSignal?.throwIfAborted();
      lastFailure = new MemoryError("cancelled", "Summary call was aborted");
      break;
    }
    const judged = judgeSummary(message, config.budget.narrativeTokens);
    if ("narrative" in judged) {
      narrative = judged.narrative;
      break;
    }
    lastFailure = judged.error;
    if (message.stopReason !== "error") break;
  }
  if (narrative === undefined) {
    const failure = lastFailure ?? new MemoryError("model-failure", "Summary produced no usable narrative");
    await persistFailure(config, conversationId, key, compaction.firstKept, through, attempts, failure, ctx);
    return { kind: "declined", key, attempts, error: failure };
  }

  const cycleId = `cycle:${api.taskId}`;
  let rendered: string;
  try {
    const snapshot = buildSnapshot({
      cycleId,
      narrative,
      baseline,
      boundary: { kind: "compaction", firstKept: compaction.firstKept, anchor: boundaryAnchor },
      sources: { conversationId, after: previousThrough, through: through ?? compaction.firstKept },
      facts,
    });
    rendered = renderSnapshot(snapshot);
  } catch (error) {
    const failure = error instanceof MemoryError ? error : new MemoryError("budget-exceeded", "Snapshot cannot be rendered within its bound");
    await persistFailure(config, conversationId, key, compaction.firstKept, through, attempts, failure, ctx);
    return { kind: "declined", key, attempts, error: failure };
  }

  await persistSummaryRecord(config.commit, conversationId, {
    version: MEMORY_SCHEMA_VERSION,
    key,
    status: "succeeded",
    cycleId,
    narrative,
    rendered,
    provider: modelRef.provider,
    modelId: modelRef.modelId,
    attempts,
    errorCode: null,
    errorMessage: null,
    firstKept: compaction.firstKept,
    through,
    at: Date.now(),
  }, ctx);
  return { kind: "succeeded", key, attempts, rendered };
}

function validateSaved(saved: CompactionSummaryRecord, firstKept: EntryId, through: EntryId | null): string | undefined {
  if (saved.rendered === null || saved.firstKept !== firstKept) return undefined;
  try {
    const decoded = snapshotFromHead(saved.rendered);
    if (decoded === undefined) return undefined;
    if (decoded.cycleId !== saved.cycleId) return undefined;
    if (decoded.boundary.kind !== "compaction" || decoded.boundary.firstKept !== firstKept) return undefined;
    if (through !== null && decoded.sources?.through !== through) return undefined;
    return saved.rendered;
  } catch {
    return undefined;
  }
}

async function persistFailure(
  config: { readonly commit: CompactionCommitter; readonly model: SummaryModelSource },
  conversationId: ConversationId,
  key: string,
  firstKept: EntryId,
  through: EntryId | null,
  attempts: number,
  error: MemoryError,
  ctx: Context,
): Promise<void> {
  const model = typeof config.model === "function" ? config.model() : config.model;
  await persistSummaryRecord(config.commit, conversationId, {
    version: MEMORY_SCHEMA_VERSION,
    key,
    status: "failed",
    cycleId: null,
    narrative: null,
    rendered: null,
    provider: model.provider,
    modelId: model.modelId,
    attempts,
    errorCode: error.code,
    errorMessage: error.message.slice(0, 500),
    firstKept,
    through,
    at: Date.now(),
  }, ctx).catch(() => {});
}

async function resolveFacts(facts: CompactionExtensionOptions["facts"]): Promise<SnapshotFacts> {
  if (facts === undefined) return { instructionsDigest: null, memoryDigest: null };
  return typeof facts === "function" ? await facts() : facts;
}

function notify(config: { readonly onResult: CompactionExtensionOptions["onResult"] }, observation: CompactionObservation): void {
  try {
    config.onResult?.(observation);
  } catch {
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.message.toLowerCase().includes("abort"));
}

function lastAnchor(entries: readonly EntryRecord[]): EntryId | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index]!.kind === WORKING_ANCHOR_KIND) return entries[index]!.id;
  }
  return null;
}

async function recordSummaryUsage(
  committer: CompactionCommitter,
  conversationId: ConversationId,
  usage: Usage,
  context: Context,
): Promise<void> {
  await committer.commit(async (tx) => {
    const bucket = (await tx.doc(UsageDoc, conversationId)).models;
    const total = bucket[SUMMARY_USAGE_KEY] ?? {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    total.input += usage.input ?? 0;
    total.output += usage.output ?? 0;
    total.cacheRead += usage.cacheRead ?? 0;
    total.cacheWrite += usage.cacheWrite ?? 0;
    total.totalTokens += usage.totalTokens ?? 0;
    total.cost.input += usage.cost?.input ?? 0;
    total.cost.output += usage.cost?.output ?? 0;
    total.cost.cacheRead += usage.cost?.cacheRead ?? 0;
    total.cost.cacheWrite += usage.cost?.cacheWrite ?? 0;
    total.cost.total += usage.cost?.total ?? 0;
    bucket[SUMMARY_USAGE_KEY] = total;
  }, context);
}

function judgeSummary(
  message: AssistantMessage,
  narrativeTokens: number,
): { readonly narrative: string } | { readonly error: MemoryError } {
  const fail = (reason: string): { readonly error: MemoryError } => ({
    error: new MemoryError("model-failure", `Summary is incomplete: ${reason}`, { detail: { reason } }),
  });
  if (message.stopReason === "error") return fail("provider error");
  if (message.stopReason === "length") return fail("hit the token limit");
  if (message.stopReason !== "stop") return fail(`stop reason ${message.stopReason}`);
  if (message.content.some((block) => block.type === "toolCall")) return fail("attempted a tool call");
  const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n").trim();
  if (text.length === 0) return fail("produced no text");
  if (estimateTextTokens(text) > narrativeTokens) return fail("exceeds the narrative token budget");
  return { narrative: text };
}

function summarySource(
  messages: readonly Message[],
  previousNarrative: string,
  hasPrevious: boolean,
  instructions: string | undefined,
): string {
  const parts: string[] = [];
  parts.push(`<previous-summary>\n${hasPrevious && previousNarrative.length > 0 ? previousNarrative : "(none — this is the first compaction)"}\n</previous-summary>`);
  parts.push(`<conversation>\n${serializeMessages(messages, hasPrevious)}\n</conversation>`);
  if (instructions !== undefined && instructions.length > 0) parts.push(`Additional focus: ${instructions}`);
  parts.push("Write the new continuity narrative now.");
  return parts.join("\n\n");
}

function serializeMessages(messages: readonly Message[], skipHeadSummary: boolean): string {
  const parts: string[] = [];
  let skipped = false;
  for (const message of messages) {
    if (message.role === "system") continue;
    if (skipHeadSummary && !skipped && message.role === "user") {
      const text = messageText(message);
      if (text.includes("compacted into the following summary")) {
        skipped = true;
        continue;
      }
    }
    if (message.role === "user") {
      const text = messageText(message);
      if (text.length > 0) parts.push(`[User]: ${text}`);
    } else if (message.role === "assistant") {
      const texts = message.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
      const calls = message.content.flatMap((block) => (block.type === "toolCall"
        ? [`${block.name}(${Object.entries(block.arguments).map(([name, value]) => `${name}=${JSON.stringify(value)}`).join(", ")})`]
        : []));
      if (texts.length > 0) parts.push(`[Assistant]: ${texts.join("\n")}`);
      if (calls.length > 0) parts.push(`[Assistant tool calls]: ${calls.join("; ")}`);
    } else if (message.role === "toolResult") {
      const text = messageText(message);
      if (text.length > 0) {
        const tag = `${message.toolName}${message.isError ? " ERROR" : ""}`;
        parts.push(`[Tool result (${tag})]: ${truncateToolResult(text)}`);
      }
    }
  }
  return parts.join("\n\n");
}

function truncateToolResult(text: string): string {
  if (text.length <= TOOL_RESULT_MAX_CHARS) return text;
  return `${text.slice(0, TOOL_RESULT_MAX_CHARS)}\n\n[... ${text.length - TOOL_RESULT_MAX_CHARS} more characters truncated — the full tool result remains in the stored entries]`;
}

function messageText(message: Message): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content.flatMap((block) => (block.type === "text" && block.text !== undefined ? [block.text] : [])).join("\n");
}

function detach<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
