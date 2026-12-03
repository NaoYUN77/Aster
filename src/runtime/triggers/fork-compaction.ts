import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";

/**
 * Fork-Compaction engine — prefix-cache-sharing compaction planner.
 *
 * When the summarizer is the *same* model as the main loop, the cheapest compaction request is a
 * fork: reuse `main`'s `system + tools + messages` byte-for-byte and append one short user message
 * asking for the compacted summary. Because the request shares the exact serialized prefix the
 * provider already has hot in KV cache, ~99% of its input tokens are cache hits — a standalone
 * summary call would pay for all of them again. When a *different* (cheaper) model is configured,
 * or the prefix no longer fits under the window safety line, the planner degrades to `standalone`:
 * a bounded transcript digest sent to that other model. Pure functions only — fully unit-testable.
 */

export const COMPACT_INSTRUCTION =
  "Summarize the conversation so far into a compact, durable handoff: goals, decisions, open items, "
  + "file paths and identifiers worth keeping. Reply with the summary only.";

const STANDALONE_SYSTEM =
  "You are a compaction summarizer. Produce a dense, faithful handoff of the transcript you are given.";

const DEFAULT_MAX_TRANSCRIPT_CHARS = 64_000;

export type CompactionMessage = {
  readonly role: string;
  readonly content: unknown;
};

/** The serializable head of the main loop's next request — the bytes the provider caches. */
export type MainRequestPrefix = {
  readonly model: string;
  readonly system: unknown;
  readonly tools: readonly unknown[];
  readonly messages: readonly CompactionMessage[];
};

export type ForkCompactionInput = {
  readonly main: MainRequestPrefix;
  /** Model that would run the summary; `=== main.model` enables the fork path. */
  readonly compactionModel: string;
  readonly contextWindowTokens: number;
  /** Reserve kept free under the window; default ~10% of the window, at least 4 096. */
  readonly safetyMarginTokens?: number;
  /** The user-message line appended in fork mode (also the standalone instruction). */
  readonly instruction?: string;
  /** Standalone-mode transcript cap before middle truncation. */
  readonly maxTranscriptChars?: number;
  /** Token estimator; defaults to pi-ai's text estimator over serialized JSON. */
  readonly estimateTokens?: (value: unknown) => number;
};

export type CompactionReason = "same_model" | "model_changed" | "prefix_over_window";

export type CompactionDiagnostics = {
  readonly reason: CompactionReason;
  readonly prefixTokens: number;
  readonly instructionTokens: number;
  readonly contextWindowTokens: number;
  readonly safetyMarginTokens: number;
  /** Input tokens expected to be served from the provider's warm KV prefix cache. */
  readonly cacheHitTokens: number;
  /** Fraction of this request's input billed as cache hits, 0..1. */
  readonly cacheHitRatio: number;
  /**
   * Estimated input tokens saved versus sending the same context cold — i.e. what a standalone
   * summarizer that re-reads the transcript would pay for its input.
   */
  readonly savedInputTokens: number;
  readonly savedPercent: number;
};

export type ForkPrefixPlan = {
  readonly mode: "fork_prefix";
  readonly request: {
    readonly model: string;
    readonly system: unknown;
    readonly tools: readonly unknown[];
    readonly messages: readonly CompactionMessage[];
  };
  readonly diagnostics: CompactionDiagnostics;
};

export type StandalonePlan = {
  readonly mode: "standalone";
  readonly request: {
    readonly model: string;
    readonly system: string;
    readonly messages: readonly CompactionMessage[];
  };
  readonly diagnostics: CompactionDiagnostics;
};

export type CompactionPlan = ForkPrefixPlan | StandalonePlan;

function defaultEstimate(value: unknown): number {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  return estimateTextTokens(text);
}

function transcriptLine(message: CompactionMessage): string {
  const content = typeof message.content === "string"
    ? message.content
    : JSON.stringify(message.content) ?? "";
  return `${message.role}: ${content}`;
}

/** Render the transcript with the tail preserved; overflow is cut from the middle. */
export function renderTranscript(messages: readonly CompactionMessage[], maxChars: number): string {
  const lines = messages.map(transcriptLine);
  const joined = lines.join("\n");
  if (joined.length <= maxChars) return joined;
  const head = joined.slice(0, Math.floor(maxChars / 2));
  const tail = joined.slice(joined.length - Math.floor(maxChars / 2));
  return `${head}\n… [${joined.length - maxChars} chars elided] …\n${tail}`;
}

function margin(contextWindowTokens: number, override: number | undefined): number {
  if (override !== undefined) return Math.max(0, Math.floor(override));
  return Math.max(4_096, Math.floor(contextWindowTokens * 0.1));
}

/**
 * Decide and build the compaction request.
 *
 * `fork_prefix` is chosen only when it is strictly better: same model *and* the whole prefix plus
 * the instruction fits under the safety line. The returned request reuses `main`'s `system`,
 * `tools` and message objects by reference, so its serialized prefix is byte-identical to the main
 * loop's — the property that makes the provider cache hit deterministic rather than hoped for.
 */
export function planForkCompaction(input: ForkCompactionInput): CompactionPlan {
  const estimate = input.estimateTokens ?? defaultEstimate;
  const instruction = input.instruction?.trim() === "" || input.instruction === undefined
    ? COMPACT_INSTRUCTION
    : input.instruction.trim();
  const safety = margin(input.contextWindowTokens, input.safetyMarginTokens);

  const systemTokens = estimate(input.main.system);
  const toolsTokens = estimate(input.main.tools);
  const messagesTokens = estimate(input.main.messages);
  const prefixTokens = systemTokens + toolsTokens + messagesTokens;
  const instructionTokens = estimate(instruction);

  const sameModel = input.compactionModel === input.main.model;
  const fits = prefixTokens + instructionTokens <= input.contextWindowTokens - safety;
  const reason: CompactionReason = !sameModel ? "model_changed" : fits ? "same_model" : "prefix_over_window";

  if (sameModel && fits) {
    const request = {
      model: input.main.model,
      system: input.main.system,
      tools: input.main.tools,
      messages: [...input.main.messages, { role: "user", content: instruction } satisfies CompactionMessage],
    };
    const cacheHitTokens = prefixTokens;
    const baselineInputTokens = prefixTokens + instructionTokens;
    const expectedInputTokens = baselineInputTokens - cacheHitTokens;
    return {
      mode: "fork_prefix",
      request,
      diagnostics: {
        reason,
        prefixTokens,
        instructionTokens,
        contextWindowTokens: input.contextWindowTokens,
        safetyMarginTokens: safety,
        cacheHitTokens,
        cacheHitRatio: baselineInputTokens === 0 ? 0 : cacheHitTokens / baselineInputTokens,
        savedInputTokens: cacheHitTokens,
        savedPercent: baselineInputTokens === 0 ? 0 : (cacheHitTokens / baselineInputTokens) * 100,
      },
    };
  }

  const transcript = renderTranscript(input.main.messages, input.maxTranscriptChars ?? DEFAULT_MAX_TRANSCRIPT_CHARS);
  const standaloneUser = `${instruction}\n\n<transcript>\n${transcript}\n</transcript>`;
  const standaloneTokens = estimate(standaloneUser);
  return {
    mode: "standalone",
    request: {
      model: input.compactionModel,
      system: STANDALONE_SYSTEM,
      messages: [{ role: "user", content: standaloneUser }],
    },
    diagnostics: {
      reason,
      prefixTokens,
      instructionTokens,
      contextWindowTokens: input.contextWindowTokens,
      safetyMarginTokens: safety,
      cacheHitTokens: 0,
      cacheHitRatio: 0,
      // Against the same cold-call baseline: standalone pays for its digest input in full.
      savedInputTokens: Math.max(0, prefixTokens + instructionTokens - standaloneTokens),
      savedPercent: prefixTokens + instructionTokens === 0
        ? 0
        : Math.max(0, prefixTokens + instructionTokens - standaloneTokens) / (prefixTokens + instructionTokens) * 100,
    },
  };
}
