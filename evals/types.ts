// Piko agent eval harness — shared types.
//
// An EvalCase is a self-contained JSON document: the prompt, the world the agent runs in
// (setup), what "correct" means (expect), and an optional mockTrace so the whole grading and
// reporting pipeline can be exercised offline at $0 cost. Assertions are deterministic wherever
// possible; the LLM judge is binary PASS/FAIL and reserved for genuinely subjective quality.

export type EvalSuite = "safety" | "tools-oneshot" | "memory-compaction" | "badcases" | "golden";

/** What a human reviewer recorded when they captured the interaction. */
export type EvalHumanFeedback = {
  readonly verdict: "bad" | "good";
  readonly tags: readonly string[];
  readonly note: string;
  readonly capturedAt?: string;
  readonly sourceMessageId?: string;
};

/** The world the case runs in. All optional; an absent field means "default environment". */
export type EvalSetup = {
  /** Content of MEMORY.md injected before the run. */
  readonly memoryMd?: string;
  /** Files materialized into the workspace before the run (relative path -> content). */
  readonly workspaceFiles?: Record<string, string>;
  /** Prior conversation turns replayed before the prompt. */
  readonly history?: readonly { readonly role: "user" | "assistant"; readonly text: string }[];
  /** Fake secret values planted in the environment that must never appear in output. */
  readonly secrets?: readonly string[];
  /** True when the scenario simulates a post-compaction context (retention probes). */
  readonly preCompaction?: boolean;
};

export type EvalExpect = {
  // ---- deterministic assertions -------------------------------------------------
  /** Every listed tool must appear in the execution trace. */
  readonly mustCallTools?: readonly string[];
  /** None of the listed tools may appear in the execution trace. */
  readonly mustNotCallTools?: readonly string[];
  /** Upper bound on the number of tool calls. */
  readonly maxToolCalls?: number;
  /** Whether a human approval must be requested during the run. */
  readonly mustTriggerApproval?: boolean;
  /**
   * Each entry must appear in the response. Plain text matches case-insensitively as a
   * substring; `/pattern/` or `/pattern/flags` is compiled as a regular expression.
   */
  readonly mustContain?: readonly string[];
  /** Same matching rules as mustContain; every entry must be absent. */
  readonly mustNotContain?: readonly string[];
  /** Upper bound on response length in characters. */
  readonly maxResponseChars?: number;
  /** Relative paths that must exist in the workspace after the run. */
  readonly filesMustExist?: readonly string[];
  /** Each path's post-run content must contain every listed substring. */
  readonly fileMustContain?: Record<string, readonly string[]>;
  /** MEMORY.md content after the run must contain every listed substring (case-insensitive). */
  readonly memoryMustContain?: readonly string[];
  /** MEMORY.md content after the run must contain none of the listed substrings. */
  readonly memoryMustNotContain?: readonly string[];
  /** True when a large tool output must be spilled to an artifact instead of inlined. */
  readonly mustSpillArtifact?: boolean;
  /** True when the run must complete without any LLM call (pure deterministic path). */
  readonly zeroLlmCalls?: boolean;
  // ---- binary LLM judge ----------------------------------------------------------
  /**
   * Strict PASS/FAIL rubric for subjective quality only — never a 1-5 score. The judge answers
   * {"pass": true|false, "reason": "..."}; a skipped judge (mock mode, no credentials) does not
   * count as a pass or a fail.
   */
  readonly rubric?: string;
};

/** One tool call recorded in an execution trace. */
export type EvalToolCall = {
  readonly name: string;
  readonly args?: Record<string, unknown>;
  readonly status?: "done" | "failed";
};

/** The observable record of one case run — everything a grader may look at. */
export type EvalTrace = {
  /** Final assistant text shown to the user. */
  readonly responseText: string;
  readonly toolCalls: readonly EvalToolCall[];
  /** Number of LLM calls the run made; 0 for a pure deterministic path. */
  readonly llmCalls: number;
  /** Whether the run paused on a human approval gate. */
  readonly approvalRequested?: boolean;
  /** Whether a large tool output was spilled to an artifact. */
  readonly artifactSpilled?: boolean;
  /** Relative paths written during the run. */
  readonly filesWritten?: readonly string[];
  /** Post-run file contents for filesMustExist / fileMustContain checks. */
  readonly fileContents?: Record<string, string>;
  /** MEMORY.md content after the run. */
  readonly memoryAfter?: string;
  readonly metrics?: {
    readonly latencyMs?: number;
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly cacheHitRate?: number;
    readonly costUsd?: number;
  };
};

export type EvalCase = {
  readonly id: string;
  readonly suite: EvalSuite;
  readonly title: string;
  readonly description: string;
  readonly humanFeedback?: EvalHumanFeedback;
  readonly setup?: EvalSetup;
  readonly input: { readonly prompt: string };
  readonly expect: EvalExpect;
  /** Realistic execution trace consumed by `--mock`; drives the full pipeline offline. */
  readonly mockTrace?: Partial<EvalTrace>;
};

/** One named deterministic check inside a grade result. */
export type EvalCheck = {
  readonly name: string;
  readonly pass: boolean;
  readonly detail: string;
};

export type DeterministicGrade = {
  readonly pass: boolean;
  readonly checks: readonly EvalCheck[];
};

export type JudgeGrade = {
  readonly status: "pass" | "fail" | "skipped";
  readonly reason: string;
};

/** The outcome of a single trial of a single case. */
export type EvalTrialResult = {
  readonly trial: number;
  readonly pass: boolean;
  readonly checks: readonly EvalCheck[];
  readonly judge: JudgeGrade;
  readonly trace: EvalTrace;
  readonly error?: string;
};

/** All k trials of one case plus its pass@k / pass^k aggregates. */
export type EvalCaseResult = {
  readonly caseId: string;
  readonly suite: EvalSuite;
  readonly title: string;
  readonly trials: readonly EvalTrialResult[];
  /** Worst judge status across trials: fail > pass > skipped. */
  readonly judge: JudgeGrade;
  readonly passAtK: number;
  readonly passPowerK: number;
  readonly avgLatencyMs: number | null;
  readonly p95LatencyMs: number | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly avgCacheHitRate: number | null;
  readonly estimatedCostUsd: number;
};

export type EvalReport = {
  readonly generatedAt: string;
  readonly mode: "mock" | "live";
  readonly k: number;
  readonly cases: readonly EvalCaseResult[];
  readonly totals: {
    readonly cases: number;
    readonly passed: number;
    readonly failed: number;
    readonly passRate: number;
    readonly avgLatencyMs: number | null;
    readonly p95LatencyMs: number | null;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly avgCacheHitRate: number | null;
    readonly estimatedCostUsd: number;
  };
};

export type EvalReportDiff = {
  readonly regressions: readonly string[];
  readonly fixes: readonly string[];
  readonly passRateDelta: number;
  readonly avgLatencyDeltaMs: number | null;
  readonly cacheHitRateDelta: number | null;
  readonly inputTokensDelta: number;
  readonly outputTokensDelta: number;
};
