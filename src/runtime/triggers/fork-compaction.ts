import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";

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

export type MainRequestPrefix = {
  readonly model: string;
  readonly system: unknown;
  readonly tools: readonly unknown[];
  readonly messages: readonly CompactionMessage[];
};

export type ForkCompactionInput = {
  readonly main: MainRequestPrefix;
  readonly compactionModel: string;
  readonly contextWindowTokens: number;
  readonly safetyMarginTokens?: number;
  readonly instruction?: string;
  readonly maxTranscriptChars?: number;
  readonly estimateTokens?: (value: unknown) => number;
};

export type CompactionReason = "same_model" | "model_changed" | "prefix_over_window";

export type CompactionDiagnostics = {
  readonly reason: CompactionReason;
  readonly prefixTokens: number;
  readonly instructionTokens: number;
  readonly contextWindowTokens: number;
  readonly safetyMarginTokens: number;
  readonly cacheHitTokens: number;
  readonly cacheHitRatio: number;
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
      savedInputTokens: Math.max(0, prefixTokens + instructionTokens - standaloneTokens),
      savedPercent: prefixTokens + instructionTokens === 0
        ? 0
        : Math.max(0, prefixTokens + instructionTokens - standaloneTokens) / (prefixTokens + instructionTokens) * 100,
    },
  };
}
