// Stale tool-result pruning: oversized tool outputs of older user turns fold into a
// deterministic placeholder through context edits, in one batched write per fold.
//
// Interface
//   planToolResultPruning(view, policy?) -> `ToolPrunePlan | undefined`
//   toolPruneWrite(plan)                 -> the `EntryDraft` whose `edits` replace every candidate
//   pruneRequestId(requestId, plan)      -> the stable submission key: same plan, same write
//
// Design rules (token savings vs KV-cache stability):
//   * The newest `protectUserTurns` user turns are fully protected — every tool result inside
//     them stays verbatim, so the task in flight is never cut.
//   * Only stale results above `minResultChars` are candidates, and folding runs only once the
//     recoverable total reaches `minBatchChars`: a fold rewrites old content, so it must land
//     rarely — after one batch, later requests reuse a stable prefix until enough new stale
//     output accumulates.
//   * The replacement keeps `toolCallId`, `toolName`, `isError` and the timestamp, so the
//     assistant-call/tool-result pairing stays legal; the text is a deterministic placeholder
//     that states the tool name and original size — never fabricated content.
//   * Folding is a context edit: the durable entry keeps the original bytes, and a second plan
//     over the same view finds only small stubs — idempotent by construction.
//
// The plan is pure: it reads the context view the caller already fetched and returns the exact
// edit list. The composition root (integration.ts) performs the submission and logs `memory.prune`.

import { createHash } from "node:crypto";
import type { Message, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ContextEdit, EntryDraft, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import { canonicalJson, MEMORY_SCHEMA_VERSION } from "./contracts.js";

/** Entry kind of the bookkeeping write that carries one batch of fold edits. */
export const TOOL_PRUNE_ENTRY_KIND = "personal.context.prune";

export type ToolPrunePolicy = {
  /** User turns counted back from the tail whose tool results are never folded. */
  readonly protectUserTurns: number;
  /** A stale tool result is a fold candidate only above this many characters. */
  readonly minResultChars: number;
  /** Folding runs only when the recoverable total reaches this batch size, in characters. */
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
  /** Sum of the folded tool-result texts before folding. */
  readonly originalChars: number;
  /** `originalChars` minus the placeholder texts that replace them. */
  readonly savedChars: number;
};

/**
 * Find the stale oversized tool results worth folding. `undefined` when fewer than
 * `protectUserTurns` user turns exist, or when the candidates together stay under the batch
 * bound — a small fold would churn the prefix for almost no savings.
 */
export function planToolResultPruning(
  view: { readonly entries: readonly EntryRecord[]; readonly contributions: readonly (readonly Message[])[] },
  policy: ToolPrunePolicy = TOOL_PRUNE_DEFAULTS,
): ToolPrunePlan | undefined {
  // The newest `protectUserTurns` user turns are protected; entries before the user entry that
  // opens that window are stale. With fewer user turns than the window, nothing is stale.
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

/**
 * The write that applies one plan: each candidate's contribution is replaced by its stub, and the
 * `data` keeps the fold's own bookkeeping (which entries, how much was folded). The draft carries
 * no `model` — the write itself adds nothing the model reads.
 */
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

/**
 * The submission key of one request's fold write. The candidate set is part of the key: a retried
 * prepare with the same plan returns the existing submission (no second entry), while a later
 * prepare over a changed stale set writes a new batch.
 */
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

/** The size of one tool result as the model reads it: its text parts only. */
function resultChars(result: ToolResultMessage): number {
  return result.content.reduce((sum, part) => sum + (part.type === "text" ? part.text.length : 0), 0);
}

/** The deterministic placeholder a folded result carries: honest about what was removed. */
function stubText(toolName: string, originalChars: number): string {
  return `[Pruned stale tool output (${toolName}, ${originalChars} chars). Re-run the tool if full content is needed.]`;
}
