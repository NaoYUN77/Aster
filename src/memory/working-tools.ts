import type { Context } from "@earendil-works/chord/context";
import { arr, int, lit, obj, str, union } from "@earendil-works/pi-schema";
import {
  defineExtension,
  defineTool,
  type ConversationId,
  type EntryId,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { activeTask, applyWorkingUpdate, readWorking, type Committer } from "./working.js";
import { MEMORY_LIMITS, MemoryError, WorkingUpdateArgsSchema, type WorkingState } from "./contracts.js";

function renderState(state: WorkingState): string {
  const task = activeTask(state);
  const lines = [`revision: ${state.revision}`];
  if (task === undefined) {
    lines.push("task: none");
  } else {
    lines.push(`task: ${task.goal}`);
    if (task.scope !== null) lines.push(`scope: ${task.scope}`);
    if (task.constraints.length > 0) lines.push(`constraints: ${task.constraints.join("; ")}`);
    if (task.blockers.length > 0) lines.push(`blockers: ${task.blockers.join("; ")}`);
    if (task.nextStep !== null) lines.push(`next step: ${task.nextStep}`);
    lines.push(`progress: ${task.progress.length === 0 ? "none" : task.progress.map((item) => `[${item.status}] ${item.text}`).join("; ")}`);
  }
  const preferences = state.preferences.filter((preference) => preference.expiresAt === null || preference.expiresAt > Date.now());
  lines.push(`preferences: ${preferences.length === 0 ? "none" : preferences.map((preference) => `${preference.id}: ${preference.text} (${preference.scope})`).join("; ")}`);
  return lines.join("\n");
}

const structuredStateSchema = obj(
  {
    revision: int({ minimum: 1 }),
    task: union([lit("none"), str({ maxLength: MEMORY_LIMITS.goal })]),
    preferences: arr(
      obj({ id: str({ maxLength: MEMORY_LIMITS.identifier }), text: str({ maxLength: MEMORY_LIMITS.text }) }),
      { maxItems: MEMORY_LIMITS.preferences },
    ),
  },
);

function structuredState(state: WorkingState) {
  const task = activeTask(state);
  return {
    revision: state.revision,
    task: task === undefined ? ("none" as const) : task.goal,
    preferences: state.preferences.map((preference) => ({ id: preference.id, text: preference.text })),
  };
}

const EVIDENCE_HINT_LIMIT = 5;

async function recentUserEntryIds(
  committer: Committer,
  conversationId: ConversationId,
  context: Context,
): Promise<EntryId[]> {
  try {
    return await committer.commit(async (tx) => {
      const page = await tx.scanEntries({ conversationId, order: "descending" }, 500);
      return page.items
        .filter((entry) => entry.kind === "pi.user")
        .slice(0, EVIDENCE_HINT_LIMIT)
        .map((entry) => entry.id)
        .reverse();
    }, context);
  } catch {
    return [];
  }
}

function evidenceHint(ids: readonly EntryId[]): string {
  return `recent user entries (newest last): ${ids.join(", ")}`;
}

export function workingTools(): ToolRegistration[] {
  const read = defineTool({
    name: "working_read",
    description:
      "Read the current working state: the active task, its progress and blockers, and the preferences that outlive it. Call it before updating so the revision you pass is current. The result also lists the numeric entry ids of recent user messages: cite those ids as evidence in working_update, never guess an entry id.",
    parameters: obj({}),
    structuredOutputSchema: structuredStateSchema,
    replay: "safe",
    execute: async (_args, api, context) => {
      const state = await readWorking(api, api.conversationId, context);
      const ids = await recentUserEntryIds(api as unknown as Committer, api.conversationId, context);
      const text = ids.length === 0
        ? renderState(state)
        : `${renderState(state)}\nevidence: cite entry ids of user messages from this conversation; ${evidenceHint(ids)}`;
      return {
        output: [{ type: "text", text }],
        structuredOutput: structuredState(state),
      };
    },
  });

  const update = defineTool({
    name: "working_update",
    description:
      "Change the working state. Pass the revision you read and the entry ids that evidence a task or preference change, taken from the list working_read returns (numeric ids of user messages in this conversation; never guess an entry id). A task change needs at least one evidence entry; preferences need the entry where the user asked for them. The update is ignored when the revision is stale, and repeating the same call does not apply it twice.",
    parameters: WorkingUpdateArgsSchema,
    replay: "safe",
    execute: async (args, api, context) => {
      const now = Date.now();
      try {
        const receipt = await applyWorkingUpdate(api as unknown as Committer, {
          conversationId: api.conversationId,
          operationId: `tool:${api.taskId}`,
          expectedRevision: args.expectedRevision,
          evidence: args.evidence,
          changes: args.changes,
          now,
        }, context);
        const state = await readWorking(api, api.conversationId, context);
        const heading = receipt.changed
          ? `working state updated to revision ${receipt.revision}`
          : `no change; working state stays at revision ${receipt.revision}`;
        return {
          output: [{ type: "text", text: `${heading}\n${renderState(state)}` }],
          structuredOutput: structuredState(state),
          details: { operationId: receipt.operationId, changed: receipt.changed },
        };
      } catch (error) {
        if (!(error instanceof MemoryError)) throw error;
        let text = `${error.code}: ${error.message}`;
        if (error.code === "missing-evidence") {
          const ids = await recentUserEntryIds(api as unknown as Committer, api.conversationId, context);
          if (ids.length > 0) {
            text += `\nEvidence must cite entries committed in this conversation. ${evidenceHint(ids)}. Retry with one of these ids.`;
          }
        }
        return {
          isError: true,
          output: [{ type: "text", text }],
          diagnostics: [{ severity: "warn", code: error.code, message: error.message }],
        };
      }
    },
  });

  return [read, update];
}

export function createWorkingExtension() {
  return defineExtension({ name: "working-memory", tools: workingTools() });
}

export const workingExtension = createWorkingExtension();
