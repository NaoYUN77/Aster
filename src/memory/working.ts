import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, DocumentReader, EntryId, Session, Tx } from "@earendil-works/pi-durable";
import {
  assertSchema,
  canonicalJson,
  initialWorkingState,
  MEMORY_LIMITS,
  MEMORY_SCHEMA_VERSION,
  MemoryError,
  WorkingAnchorEntry,
  WorkingCompletedEntry,
  WorkingCompletedSchema,
  WorkingDoc,
  WorkingReceiptDoc,
  WorkingReceiptSchema,
  WorkingStateSchema,
  WorkingUpdateArgsSchema,
  type ActiveTask,
  type SourceRef,
  type WorkingChangeDraft,
  type WorkingCompleted,
  type WorkingReceipt,
  type WorkingState,
} from "./contracts.js";

export type Committer = Pick<Session, "commit">;

export async function readWorking(
  reader: DocumentReader,
  conversationId: ConversationId,
  context: Context,
): Promise<WorkingState> {
  const value = await reader.snapshot(WorkingDoc, conversationId, context);
  if (value === undefined) return initialWorkingState();
  return assertSchema<WorkingState>(WorkingStateSchema, value, "corrupt-state");
}

export async function readWorkingAt(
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

export async function readWorkingReceipt(
  reader: DocumentReader,
  conversationId: ConversationId,
  operationId: string,
  context: Context,
): Promise<WorkingReceipt | undefined> {
  const stored = await reader.snapshot(WorkingReceiptDoc, conversationId, operationId, context);
  return stored === undefined ? undefined : assertSchema<WorkingReceipt>(WorkingReceiptSchema, stored, "corrupt-state");
}

export async function readCompleted(
  tx: Pick<Tx, "entry">,
  entryId: EntryId,
): Promise<WorkingCompleted | undefined> {
  const entry = await tx.entry(WorkingCompletedEntry, entryId);
  return entry === undefined ? undefined : assertSchema<WorkingCompleted>(WorkingCompletedSchema, entry.data, "corrupt-state");
}

export type WorkingUpdateRequest = {
  readonly conversationId: ConversationId;
  readonly operationId: string;
  readonly expectedRevision: number;
  readonly evidence: readonly EntryId[];
  readonly changes: readonly WorkingChangeDraft[];
  readonly now: number;
};

const UNSET_RECEIPT = { at: -1 } as unknown as WorkingReceipt;

export async function applyWorkingUpdate(
  committer: Committer,
  request: WorkingUpdateRequest,
  context: Context,
): Promise<WorkingReceipt> {
  const args = validatedUpdate(request);
  return committer.commit((tx) => applyWorkingUpdateInTx(tx, request, args), context);
}

function validatedUpdate(request: WorkingUpdateRequest) {
  return assertSchema<{ expectedRevision: number; evidence: EntryId[]; changes: WorkingChangeDraft[] }>(
    WorkingUpdateArgsSchema,
    { expectedRevision: request.expectedRevision, evidence: request.evidence, changes: request.changes },
    "invalid-input",
  );
}

export async function applyWorkingUpdateInTx(
  tx: Tx,
  request: WorkingUpdateRequest,
  args: { expectedRevision: number; evidence: EntryId[]; changes: WorkingChangeDraft[] } = validatedUpdate(request),
): Promise<WorkingReceipt> {
  const { conversationId } = request;
    const slot = await tx.doc(WorkingReceiptDoc, conversationId, request.operationId, UNSET_RECEIPT);
    if ((slot as WorkingReceipt).at !== UNSET_RECEIPT.at) {
      return detach(assertSchema<WorkingReceipt>(WorkingReceiptSchema, slot, "corrupt-state"));
    }

    const current = assertSchema<WorkingState>(WorkingStateSchema, await tx.doc(WorkingDoc, conversationId), "corrupt-state");
    const previousRevision = current.revision;
    if (current.revision !== args.expectedRevision) {
      throw new MemoryError("revision-conflict", `Working state is at revision ${current.revision}`, {
        detail: { expectedRevision: args.expectedRevision, revision: current.revision },
      });
    }
    const referenced = new Set<EntryId>([
      ...args.evidence,
      ...args.changes.flatMap((change) => change.op === "task.set"
        ? change.task.progress.flatMap((item) => item.evidence)
        : change.op === "preference.put" ? [change.preference.source] : []),
    ]);
    const resolved = await resolveEvidence(tx, conversationId, referenced);
    const next = project(current, args.changes, args.evidence.map((id) => resolved.get(id)!), resolved, request.now);
    const changed = canonicalJson(next) !== canonicalJson(current);

    let completedEntryId: EntryId | null = null;
    if (current.task.status === "active" && next.task.status === "none") {
      completedEntryId = (await tx.appendEntry(WorkingCompletedEntry, conversationId, {
        data: completionOf(current.task, request.operationId, next.revision, request.now),
      })).id;
    }
    if (changed) Object.assign(await tx.doc(WorkingDoc, conversationId), next);
    const anchor = await tx.appendEntry(WorkingAnchorEntry, conversationId, {
      data: {
        version: MEMORY_SCHEMA_VERSION,
        operationId: request.operationId,
        revision: next.revision,
        changed,
        completedEntryId,
      },
    });
    const receipt: WorkingReceipt = {
      version: MEMORY_SCHEMA_VERSION,
      operationId: request.operationId,
      conversationId,
      expectedRevision: args.expectedRevision,
      previousRevision,
      revision: next.revision,
      changed,
      changes: args.changes.map((change) => detach(change)),
      anchorEntryId: anchor.id,
      completedEntryId,
      at: request.now,
    };
  Object.assign(slot, receipt);
  return receipt;
}

function completionOf(task: ActiveTask, operationId: string, revision: number, now: number): WorkingCompleted {
  return {
    version: MEMORY_SCHEMA_VERSION,
    operationId,
    revision,
    goal: task.goal,
    scope: task.scope,
    sources: task.sources.map((source) => ({ ...source })),
    at: now,
  };
}

async function resolveEvidence(
  tx: Tx,
  conversationId: ConversationId,
  ids: ReadonlySet<EntryId>,
): Promise<ReadonlyMap<EntryId, SourceRef>> {
  const resolved = new Map<EntryId, SourceRef>();
  for (const entryId of ids) {
    const entry = await tx.entry(entryId);
    if (entry === undefined || entry.conversationId !== conversationId) {
      throw new MemoryError("missing-evidence", "Evidence entry is not committed in this conversation", {
        detail: { conversationId, entryId },
      });
    }
    resolved.set(entryId, { conversationId, entryId });
  }
  return resolved;
}

function project(
  current: WorkingState,
  changes: readonly WorkingChangeDraft[],
  evidence: readonly SourceRef[],
  resolved: ReadonlyMap<EntryId, SourceRef>,
  now: number,
): WorkingState {
  let task: WorkingState["task"] = detach(current.task);
  const preferences = detach(current.preferences);
  for (const change of changes) {
    switch (change.op) {
      case "task.set": {
        if (evidence.length === 0) {
          throw new MemoryError("missing-evidence", "A task change needs at least one committed source");
        }
        task = {
          status: "active",
          goal: change.task.goal,
          scope: change.task.scope,
          constraints: [...change.task.constraints],
          progress: change.task.progress.map((item) => ({
            ...item,
            evidence: item.evidence.map((id) => resolved.get(id)!),
          })),
          blockers: [...change.task.blockers],
          nextStep: change.task.nextStep,
          notes: change.task.notes,
          sources: mergeSources(evidence),
        };
        break;
      }
      case "task.clear":
        task = { status: "none" };
        break;
      case "preference.put": {
        if (change.preference.expiresAt !== null && change.preference.expiresAt <= now) {
          throw new MemoryError("invalid-input", "A preference cannot be stored already expired", {
            detail: { id: change.preference.id, expiresAt: change.preference.expiresAt },
          });
        }
        const preference = { ...change.preference, source: resolved.get(change.preference.source)! };
        const index = preferences.findIndex((item) => item.id === preference.id);
        if (index === -1) {
          if (preferences.length >= MEMORY_LIMITS.preferences) {
            throw new MemoryError("invalid-input", "Preference limit reached; remove one first", {
              detail: { limit: MEMORY_LIMITS.preferences, id: preference.id },
            });
          }
          preferences.push(preference);
        } else {
          preferences[index] = preference;
        }
        break;
      }
      case "preference.remove": {
        const index = preferences.findIndex((item) => item.id === change.id);
        if (index === -1) {
          throw new MemoryError("invalid-input", "No preference has that id", { detail: { id: change.id } });
        }
        preferences.splice(index, 1);
        break;
      }
    }
  }
  const unchanged = canonicalJson(task) === canonicalJson(current.task)
    && canonicalJson(preferences) === canonicalJson(current.preferences);
  if (unchanged) return current;
  return { version: MEMORY_SCHEMA_VERSION, revision: current.revision + 1, task, preferences, updatedAt: now };
}

function detach<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function mergeSources(added: readonly SourceRef[]): SourceRef[] {
  const merged: SourceRef[] = [];
  for (const ref of added) {
    if (!merged.some((item) => item.conversationId === ref.conversationId && item.entryId === ref.entryId)) {
      merged.push({ ...ref });
    }
  }
  return merged.slice(-MEMORY_LIMITS.sources);
}

export function activeTask(state: WorkingState): ActiveTask | undefined {
  return state.task.status === "active" ? state.task : undefined;
}
