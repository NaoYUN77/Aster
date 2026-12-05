import type { JsonValue } from "@earendil-works/chord/json";
import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import {
  defineDoc,
  defineDocFamily,
  defineEntry,
  type ConversationId,
  type EntryId,
  type JsonObject,
  type Session,
} from "@earendil-works/pi-durable";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";

export const MEMORY_SCHEMA_VERSION = 1;
export const WORKING_DOC_VERSION = 3;
export const WORKING_DOC_KIND = "personal.working";
export const WORKING_ANCHOR_KIND = "personal.working.anchor";
export const WORKING_COMPLETED_KIND = "personal.working.completed";
export const WORKING_RECEIPT_KIND = "personal.working.receipt";
export const CYCLE_SNAPSHOT_KIND = "personal.cycle";
export const CORE_MEMORY_PROJECTION_KIND = "personal.memory.projection";
export const CYCLE_BLOCK_OPEN = "<cycle-snapshot>";
export const CYCLE_BLOCK_CLOSE = "</cycle-snapshot>";
export const REVISION_BLOCK_OPEN = "<working-revision>";
export const REVISION_BLOCK_CLOSE = "</working-revision>";
export const UNKNOWN_DATE = "unknown";

export const MEMORY_LIMITS = {
  identifier: 64,
  goal: 500,
  text: 400,
  note: 2_000,
  summary: 12_000,
  constraints: 16,
  progress: 24,
  preferences: 32,
  sources: 16,
  changes: 32,
  segments: 200,
  narrative: 12_000,
  instructions: 32_000,
  snapshotText: 24_000,
} as const;

const Version = Type.Literal(MEMORY_SCHEMA_VERSION);
const Identifier = Type.String({ pattern: "^[A-Za-z0-9._:#-]{1,64}$" });
const Timestamp = Type.Integer({ minimum: 0 });
const EntryIdSchema = Type.Unsafe<EntryId>(Type.Integer({ minimum: 1 }));
const ConversationIdSchema = Type.Unsafe<ConversationId>(Type.Integer({ minimum: 1 }));
const JsonValueSchema = Type.Unsafe<JsonValue>(Type.Unknown());
const MessageSchema = Type.Unsafe<Message>(Type.Unknown());
const Text = (max: number) => Type.String({ minLength: 1, maxLength: max });

export const SourceRefSchema = Type.Object(
  { conversationId: ConversationIdSchema, entryId: EntryIdSchema },
  { additionalProperties: false },
);
export type SourceRef = Static<typeof SourceRefSchema>;

export const SourceRangeSchema = Type.Object(
  {
    conversationId: ConversationIdSchema,
    after: Type.Union([EntryIdSchema, Type.Null()]),
    through: EntryIdSchema,
  },
  { additionalProperties: false },
);
export type SourceRange = Static<typeof SourceRangeSchema>;

export function isEmptyRange(range: SourceRange): boolean {
  return range.after !== null && range.after >= range.through;
}

export function rangeCovers(range: SourceRange, entryId: EntryId): boolean {
  return (range.after === null || entryId > range.after) && entryId <= range.through;
}

const ProgressItemSchema = Type.Object(
  {
    id: Identifier,
    text: Text(MEMORY_LIMITS.text),
    status: Type.Union([Type.Literal("done"), Type.Literal("in-progress"), Type.Literal("blocked")]),
    evidence: Type.Array(SourceRefSchema, { maxItems: MEMORY_LIMITS.sources }),
  },
  { additionalProperties: false },
);

const ProgressItemDraftSchema = Type.Object(
  {
    id: Identifier,
    text: Text(MEMORY_LIMITS.text),
    status: Type.Union([Type.Literal("done"), Type.Literal("in-progress"), Type.Literal("blocked")]),
    evidence: Type.Array(EntryIdSchema, { maxItems: MEMORY_LIMITS.sources }),
  },
  { additionalProperties: false },
);

const ActiveTaskSchema = Type.Object(
  {
    status: Type.Literal("active"),
    goal: Text(MEMORY_LIMITS.goal),
    scope: Type.Union([Text(MEMORY_LIMITS.goal), Type.Null()]),
    constraints: Type.Array(Text(MEMORY_LIMITS.text), { maxItems: MEMORY_LIMITS.constraints }),
    progress: Type.Array(ProgressItemSchema, { maxItems: MEMORY_LIMITS.progress }),
    blockers: Type.Array(Text(MEMORY_LIMITS.text), { maxItems: MEMORY_LIMITS.constraints }),
    nextStep: Type.Union([Text(MEMORY_LIMITS.text), Type.Null()]),
    notes: Type.Union([Text(MEMORY_LIMITS.note), Type.Null()]),
    sources: Type.Array(SourceRefSchema, { maxItems: MEMORY_LIMITS.sources }),
  },
  { additionalProperties: false },
);
export type ActiveTask = Static<typeof ActiveTaskSchema>;

const ActiveTaskDraftSchema = Type.Object(
  {
    status: Type.Literal("active"),
    goal: Text(MEMORY_LIMITS.goal),
    scope: Type.Union([Text(MEMORY_LIMITS.goal), Type.Null()]),
    constraints: Type.Array(Text(MEMORY_LIMITS.text), { maxItems: MEMORY_LIMITS.constraints }),
    progress: Type.Array(ProgressItemDraftSchema, { maxItems: MEMORY_LIMITS.progress }),
    blockers: Type.Array(Text(MEMORY_LIMITS.text), { maxItems: MEMORY_LIMITS.constraints }),
    nextStep: Type.Union([Text(MEMORY_LIMITS.text), Type.Null()]),
    notes: Type.Union([Text(MEMORY_LIMITS.note), Type.Null()]),
  },
  { additionalProperties: false },
);

export const PreferenceSchema = Type.Object(
  {
    id: Identifier,
    text: Text(MEMORY_LIMITS.text),
    scope: Text(MEMORY_LIMITS.text),
    source: SourceRefSchema,
    expiresAt: Type.Union([Timestamp, Type.Null()]),
  },
  { additionalProperties: false },
);
export type Preference = Static<typeof PreferenceSchema>;

const PreferenceDraftSchema = Type.Object(
  {
    id: Identifier,
    text: Text(MEMORY_LIMITS.text),
    scope: Text(MEMORY_LIMITS.text),
    source: EntryIdSchema,
    expiresAt: Type.Union([Timestamp, Type.Null()]),
  },
  { additionalProperties: false },
);

export const WorkingStateSchema = Type.Object(
  {
    version: Version,
    revision: Type.Integer({ minimum: 1 }),
    task: Type.Union([Type.Object({ status: Type.Literal("none") }, { additionalProperties: false }), ActiveTaskSchema]),
    preferences: Type.Array(PreferenceSchema, { maxItems: MEMORY_LIMITS.preferences }),
    updatedAt: Timestamp,
  },
  { additionalProperties: false },
);
export type WorkingState = Static<typeof WorkingStateSchema>;

export const WorkingBaselineSchema = Type.Object(
  {
    version: Version,
    revision: Type.Integer({ minimum: 1 }),
    task: WorkingStateSchema.properties.task,
    preferences: WorkingStateSchema.properties.preferences,
  },
  { additionalProperties: false },
);
export type WorkingBaseline = Static<typeof WorkingBaselineSchema>;

export function baselineOf(state: WorkingState): WorkingBaseline {
  return {
    version: state.version,
    revision: state.revision,
    task: state.task,
    preferences: state.preferences,
  };
}

export function renderBaseline(baseline: WorkingBaseline): string {
  return canonicalJson(baseline);
}

export function initialWorkingState(): WorkingState {
  return {
    version: MEMORY_SCHEMA_VERSION,
    revision: 1,
    task: { status: "none" },
    preferences: [],
    updatedAt: 0,
  };
}

export const WorkingUpdateArgsSchema = Type.Object(
  {
    expectedRevision: Type.Integer({ minimum: 1 }),
    evidence: Type.Array(EntryIdSchema, { maxItems: MEMORY_LIMITS.sources }),
    changes: Type.Array(
      Type.Union([
        Type.Object({ op: Type.Literal("task.set"), task: ActiveTaskDraftSchema }, { additionalProperties: false }),
        Type.Object({ op: Type.Literal("task.clear") }, { additionalProperties: false }),
        Type.Object({ op: Type.Literal("preference.put"), preference: PreferenceDraftSchema }, { additionalProperties: false }),
        Type.Object({ op: Type.Literal("preference.remove"), id: Identifier }, { additionalProperties: false }),
      ]),
      { minItems: 1, maxItems: MEMORY_LIMITS.changes },
    ),
  },
  { additionalProperties: false },
);
export type WorkingUpdateArgs = Static<typeof WorkingUpdateArgsSchema>;

export type WorkingChangeDraft = WorkingUpdateArgs["changes"][number];

export const WorkingUpdateSchema = Type.Object(
  {
    operationId: Identifier,
    conversationId: ConversationIdSchema,
    expectedRevision: Type.Integer({ minimum: 1 }),
    evidence: WorkingUpdateArgsSchema.properties.evidence,
    changes: WorkingUpdateArgsSchema.properties.changes,
  },
  { additionalProperties: false },
);
export type WorkingUpdate = Static<typeof WorkingUpdateSchema>;
export type WorkingChange = WorkingUpdate["changes"][number];

export const WorkingReceiptSchema = Type.Object(
  {
    version: Version,
    operationId: Identifier,
    conversationId: ConversationIdSchema,
    expectedRevision: Type.Integer({ minimum: 1 }),
    previousRevision: Type.Integer({ minimum: 1 }),
    revision: Type.Integer({ minimum: 1 }),
    changed: Type.Boolean(),
    changes: Type.Array(JsonValueSchema, { maxItems: MEMORY_LIMITS.changes }),
    anchorEntryId: EntryIdSchema,
    completedEntryId: Type.Union([EntryIdSchema, Type.Null()]),
    at: Timestamp,
  },
  { additionalProperties: false },
);
export type WorkingReceipt = Static<typeof WorkingReceiptSchema>;

export const WorkingAnchorSchema = Type.Object(
  {
    version: Version,
    operationId: Identifier,
    revision: Type.Integer({ minimum: 1 }),
    changed: Type.Boolean(),
    completedEntryId: Type.Union([EntryIdSchema, Type.Null()]),
  },
  { additionalProperties: false },
);
export type WorkingAnchor = Static<typeof WorkingAnchorSchema>;

export const WorkingCompletedSchema = Type.Object(
  {
    version: Version,
    operationId: Identifier,
    revision: Type.Integer({ minimum: 1 }),
    goal: Text(MEMORY_LIMITS.goal),
    scope: Type.Union([Text(MEMORY_LIMITS.goal), Type.Null()]),
    sources: Type.Array(SourceRefSchema, { maxItems: MEMORY_LIMITS.sources }),
    at: Timestamp,
  },
  { additionalProperties: false },
);
export type WorkingCompleted = Static<typeof WorkingCompletedSchema>;

export const WorkingAnchorEntry = defineEntry<WorkingAnchor>(WORKING_ANCHOR_KIND);

export const WorkingCompletedEntry = defineEntry<WorkingCompleted>(WORKING_COMPLETED_KIND);

export function migrateWorkingDocument(value: JsonObject, fromVersion: number): WorkingState {
  if (fromVersion === WORKING_DOC_VERSION) {
    return assertSchema<WorkingState>(WorkingStateSchema, value, "corrupt-state");
  }
  if (fromVersion !== 1 && fromVersion !== 2) {
    throw new MemoryError("unsupported-version", `Working document version ${fromVersion} is not supported`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new MemoryError("corrupt-state", "Working document is not an object");
  }
  const { profile: _profile, ...rest } = value as JsonObject & { profile?: unknown };
  return assertSchema<WorkingState>(WorkingStateSchema, rest, "corrupt-state");
}

export const WorkingDoc = defineDoc({
  kind: WORKING_DOC_KIND,
  version: WORKING_DOC_VERSION,
  scope: "conversation",
  history: "rewindable",
  fork: "asOf",
  checkpointWhen: () => false,
  initial: initialWorkingState,
  migrate: migrateWorkingDocument,
});

export const WorkingReceiptDoc = defineDocFamily({
  kind: WORKING_RECEIPT_KIND,
  version: MEMORY_SCHEMA_VERSION,
  family: true,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  checkpointWhen: () => false,
  initial: (seed: WorkingReceipt): WorkingReceipt => seed,
});

const CycleBoundarySchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("initial"),
      anchor: Type.Union([EntryIdSchema, Type.Null()]),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("compaction"),
      firstKept: EntryIdSchema,
      anchor: EntryIdSchema,
    },
    { additionalProperties: false },
  ),
]);
export type CycleBoundary = Static<typeof CycleBoundarySchema>;

const SnapshotFactsSchema = Type.Object(
  {
    instructionsDigest: Type.Union([Identifier, Type.Null()]),
    memoryDigest: Type.Union([Identifier, Type.Null()]),
  },
  { additionalProperties: false },
);
export type SnapshotFacts = Static<typeof SnapshotFactsSchema>;

const cycleFields = {
  version: Version,
  cycleId: Identifier,
  baseline: WorkingBaselineSchema,
  boundary: CycleBoundarySchema,
  sources: Type.Union([SourceRangeSchema, Type.Null()]),
  facts: SnapshotFactsSchema,
};
const CycleSnapshotBodySchema = Type.Object(cycleFields, { additionalProperties: false });
export type CycleSnapshotBody = Static<typeof CycleSnapshotBodySchema>;

export const CycleSnapshotSchema = Type.Object(
  { ...cycleFields, narrative: Type.String({ maxLength: MEMORY_LIMITS.narrative }) },
  { additionalProperties: false },
);
export type CycleSnapshot = Static<typeof CycleSnapshotSchema>;

export function encodeCycleSnapshot(snapshot: CycleSnapshot): string {
  const { narrative, ...body } = snapshot;
  return `${narrative}\n\n${CYCLE_BLOCK_OPEN}\n${canonicalJson(body)}\n${CYCLE_BLOCK_CLOSE}`;
}

export function decodeCycleSnapshot(body: string): CycleSnapshot | undefined {
  const open = body.lastIndexOf(CYCLE_BLOCK_OPEN);
  if (open === -1) return undefined;
  const close = body.indexOf(CYCLE_BLOCK_CLOSE, open);
  if (close === -1) throw new MemoryError("corrupt-state", "Cycle snapshot block is not closed");
  const raw = body.slice(open + CYCLE_BLOCK_OPEN.length, close).trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new MemoryError("corrupt-state", "Cycle snapshot block is not JSON", { cause });
  }
  const version = typeof parsed === "object" && parsed !== null ? (parsed as { version?: unknown }).version : undefined;
  if (typeof version !== "number") throw new MemoryError("corrupt-state", "Cycle snapshot block has no version");
  if (version !== MEMORY_SCHEMA_VERSION) {
    throw new MemoryError("unsupported-version", `Cycle snapshot version ${version} is not supported`);
  }
  const body_ = assertSchema<CycleSnapshotBody>(CycleSnapshotBodySchema, migrateStoredSnapshot(parsed), "corrupt-state");
  return { ...body_, narrative: body.slice(0, open).trim() };
}

export function migrateStoredSnapshot(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const snapshot = value as { baseline?: unknown };
  const baseline = snapshot.baseline;
  if (typeof baseline !== "object" || baseline === null || Array.isArray(baseline)) return value;
  if (!("profile" in baseline)) return value;
  const { profile: _profile, ...rest } = baseline as JsonObject & { profile?: unknown };
  return { ...snapshot, baseline: rest };
}

export function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const keys = Object.keys(value).sort();
  const fields = keys.map((key) => {
    const field = (value as { [key: string]: JsonValue })[key];
    if (field === undefined) throw new MemoryError("invalid-input", `Canonical JSON cannot encode undefined at ${key}`);
    return `${JSON.stringify(key)}:${canonicalJson(field)}`;
  });
  return `{${fields.join(",")}}`;
}

const ProjectionDraftSchema = Type.Object(
  {
    kind: Type.String({ minLength: 1, maxLength: 64 }),
    data: JsonValueSchema,
    model: Type.Array(MessageSchema, { maxItems: 16 }),
  },
  { additionalProperties: false },
);

export const MEMORY_ERROR_CODES = [
  "invalid-input",
  "revision-conflict",
  "missing-evidence",
  "not-covered",
  "budget-exceeded",
  "corrupt-state",
  "unsupported-version",
  "stale",
  "cancelled",
  "io-failure",
  "model-failure",
] as const;
export type MemoryErrorCode = (typeof MEMORY_ERROR_CODES)[number];

export const MemoryErrorCodeSchema = Type.Unsafe<MemoryErrorCode>(Type.String({ enum: [...MEMORY_ERROR_CODES] }));

export const MemoryErrorSchema = Type.Object(
  {
    code: MemoryErrorCodeSchema,
    message: Type.String({ maxLength: 500 }),
    detail: JsonValueSchema,
  },
  { additionalProperties: false },
);

export const MEMORY_ERROR_MAPPING: Record<MemoryErrorCode, { appCode: string; retryable: boolean }> = {
  "invalid-input": { appCode: "MEMORY_INVALID_INPUT", retryable: false },
  "revision-conflict": { appCode: "MEMORY_REVISION_CONFLICT", retryable: false },
  "missing-evidence": { appCode: "MEMORY_MISSING_EVIDENCE", retryable: false },
  "not-covered": { appCode: "MEMORY_NOT_COVERED", retryable: false },
  "budget-exceeded": { appCode: "MEMORY_BUDGET_EXCEEDED", retryable: false },
  "corrupt-state": { appCode: "MEMORY_CORRUPT_STATE", retryable: false },
  "unsupported-version": { appCode: "MEMORY_UNSUPPORTED_VERSION", retryable: false },
  stale: { appCode: "MEMORY_STALE", retryable: false },
  cancelled: { appCode: "MEMORY_CANCELLED", retryable: true },
  "io-failure": { appCode: "MEMORY_IO_FAILURE", retryable: true },
  "model-failure": { appCode: "MEMORY_MODEL_FAILURE", retryable: true },
};

export class MemoryError extends Error {
  override name = "MemoryError";
  readonly code: MemoryErrorCode;
  readonly detail: JsonValue;
  constructor(code: MemoryErrorCode, message: string, options: { detail?: JsonValue; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.detail = options.detail ?? null;
  }
  get appCode(): string {
    return MEMORY_ERROR_MAPPING[this.code].appCode;
  }
  toJSON(): Static<typeof MemoryErrorSchema> {
    return { code: this.code, message: this.message.slice(0, 500), detail: this.detail };
  }
}

export function assertSchema<T>(schema: TSchema, value: unknown, code: MemoryErrorCode): T {
  if (!Value.Check(schema, value)) throw new MemoryError(code, "Stored memory value does not match its schema");
  return value as T;
}

export const MemoryBudgetSchema = Type.Object(
  {
    backgroundTargetTokens: Type.Integer({ minimum: 1_024 }),
    recentVerbatimTokens: Type.Integer({ minimum: 512 }),
    snapshotTokens: Type.Integer({ minimum: 256 }),
    narrativeTokens: Type.Integer({ minimum: 128 }),
    instructionsTokens: Type.Integer({ minimum: 256 }),
    evaluateAfterUserTurns: Type.Integer({ minimum: 1 }),
    softContextCapTokens: Type.Optional(Type.Integer({ minimum: 1_024 })),
  },
  { additionalProperties: false },
);
export type MemoryBudget = Static<typeof MemoryBudgetSchema>;

export const SOFT_CONTEXT_CAP_TOKENS_DEFAULT = 64 * 1024;

export function softContextCapOf(budget: MemoryBudget): number {
  return budget.softContextCapTokens ?? SOFT_CONTEXT_CAP_TOKENS_DEFAULT;
}

export const MEMORY_BUDGET_DEFAULTS: MemoryBudget = {
  backgroundTargetTokens: 64 * 1024,
  recentVerbatimTokens: 16 * 1024,
  snapshotTokens: 6 * 1024,
  narrativeTokens: 3 * 1024,
  instructionsTokens: 8 * 1024,
  evaluateAfterUserTurns: 20,
  softContextCapTokens: SOFT_CONTEXT_CAP_TOKENS_DEFAULT,
};

export const ContextPlanSchema = Type.Object(
  {
    version: Version,
    action: Type.Union([
      Type.Object({ kind: Type.Literal("none") }, { additionalProperties: false }),
      Type.Object(
        { kind: Type.Literal("project"), drafts: Type.Array(ProjectionDraftSchema, { minItems: 1, maxItems: 4 }) },
        { additionalProperties: false },
      ),
      Type.Object(
        {
          kind: Type.Literal("compact"),
          reason: Type.Union([Type.Literal("budget"), Type.Literal("rounds"), Type.Literal("facts")]),
        },
        { additionalProperties: false },
      ),
      Type.Object({ kind: Type.Literal("error"), error: MemoryErrorSchema }, { additionalProperties: false }),
    ]),
    budget: Type.Object(
      {
        inputTokens: Type.Integer({ minimum: 0 }),
        blockingLimit: Type.Integer({ minimum: 1 }),
        backgroundLimit: Type.Integer({ minimum: 0 }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
export type ContextPlan = Static<typeof ContextPlanSchema>;

const formatters = new Map<string, Intl.DateTimeFormat>();

export function eventDate(timestamp: number | undefined, timeZone: string): string {
  if (timestamp === undefined) return UNKNOWN_DATE;
  let formatter = formatters.get(timeZone);
  if (formatter === undefined) {
    try {
      formatter = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    } catch (cause) {
      throw new MemoryError("invalid-input", `Unknown time zone: ${timeZone}`, { cause });
    }
    formatters.set(timeZone, formatter);
  }
  return formatter.format(timestamp);
}

export async function workingAtBoundary(
  reader: Pick<Session, "snapshotAsOf">,
  conversationId: ConversationId,
  anchor: EntryId,
  context: Context,
): Promise<WorkingState> {
  let value: Readonly<WorkingState> | undefined;
  try {
    value = await reader.snapshotAsOf(WorkingDoc, conversationId, anchor, context);
  } catch (cause) {
    throw new MemoryError("not-covered", "Working state is not addressable from this conversation", { cause });
  }
  if (value === undefined) throw new MemoryError("not-covered", "No working state exists at that boundary");
  return assertSchema<WorkingState>(WorkingStateSchema, value, "corrupt-state");
}
