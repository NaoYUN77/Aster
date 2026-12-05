import { createHash } from "node:crypto";
import type { Message, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ContextEdit, EntryDraft, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import { canonicalJson, MEMORY_SCHEMA_VERSION } from "./contracts.js";

export const TOOL_PRUNE_ENTRY_KIND = "personal.context.prune";

export type ToolPrunePolicy = {
  readonly protectUserTurns: number;
  readonly minResultChars: number;
  readonly minBatchChars: number;
};

export const TOOL_PRUNE_DEFAULTS: ToolPrunePolicy = {
  protectUserTurns: 2,
  minResultChars: 4_000,
  minBatchChars: 12_000,
};

export type ToolPruneCandidate = {
  readonly entryId: EntryId;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly isError: boolean;
  readonly timestamp: number;
  readonly originalChars: number;
  readonly stubChars: number;
};

export type ToolPrunePlan = {
  readonly candidates: readonly ToolPruneCandidate[];
  readonly originalChars: number;
  readonly savedChars: number;
};

export function planToolResultPruning(
  view: { readonly entries: readonly EntryRecord[]; readonly contributions: readonly (readonly Message[])[] },
  policy: ToolPrunePolicy = TOOL_PRUNE_DEFAULTS,
): ToolPrunePlan | undefined {
  let staleBefore = 0;
  let seen = 0;
  for (let index = view.entries.length - 1; index >= 0; index -= 1) {
    if (view.entries[index]!.kind !== "pi.user") continue;
    seen += 1;
    if (seen === policy.protectUserTurns) {
      staleBefore = index;
      break;
    }
  }
  const candidates: ToolPruneCandidate[] = [];
  for (let index = 0; index < staleBefore; index += 1) {
    const entry = view.entries[index]!;
    if (entry.kind !== "pi.tool-result") continue;
    const result = (view.contributions[index] ?? []).find(isToolResult);
    if (result === undefined) continue;
    const originalChars = resultChars(result);
    if (originalChars <= policy.minResultChars) continue;
    candidates.push({
      entryId: entry.id,
      toolCallId: result.toolCallId,
      toolName: result.toolName,
      isError: result.isError,
      timestamp: result.timestamp,
      originalChars,
      stubChars: stubText(result.toolName, originalChars).length,
    });
  }
  const originalChars = candidates.reduce((sum, candidate) => sum + candidate.originalChars, 0);
  if (candidates.length === 0 || originalChars < policy.minBatchChars) return undefined;
  return {
    candidates,
    originalChars,
    savedChars: candidates.reduce((sum, candidate) => sum + candidate.originalChars - candidate.stubChars, 0),
  };
}

export function toolPruneWrite(plan: ToolPrunePlan): EntryDraft {
  return {
    kind: TOOL_PRUNE_ENTRY_KIND,
    data: {
      version: MEMORY_SCHEMA_VERSION,
      kind: "tool-prune",
      targets: plan.candidates.map((candidate) => ({
        entryId: candidate.entryId,
        toolCallId: candidate.toolCallId,
        toolName: candidate.toolName,
        originalChars: candidate.originalChars,
      })),
      originalChars: plan.originalChars,
      savedChars: plan.savedChars,
    },
    edits: plan.candidates.map((candidate): ContextEdit => ({
      target: candidate.entryId,
      action: "replace",
      messages: [{
        role: "toolResult",
        toolCallId: candidate.toolCallId,
        toolName: candidate.toolName,
        content: [{ type: "text", text: stubText(candidate.toolName, candidate.originalChars) }],
        isError: candidate.isError,
        timestamp: candidate.timestamp,
      }],
    })),
  };
}

export function pruneRequestId(requestId: string, plan: ToolPrunePlan): string {
  const digest = createHash("sha256")
    .update(canonicalJson(plan.candidates.map((candidate) => [candidate.entryId, candidate.originalChars])))
    .digest("hex")
    .slice(0, 16);
  return `memory:prune:${requestId}:${digest}`;
}

function isToolResult(message: Message): message is ToolResultMessage {
  return message.role === "toolResult";
}

function resultChars(result: ToolResultMessage): number {
  return result.content.reduce((sum, part) => sum + (part.type === "text" ? part.text.length : 0), 0);
}

function stubText(toolName: string, originalChars: number): string {
  return `[Pruned stale tool output (${toolName}, ${originalChars} chars). Re-run the tool if full content is needed.]`;
}
