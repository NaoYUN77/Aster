// Eval metrics: pass@k / pass^k aggregation, latency, tokens, cache hit rate, cost, diffing.
//
// pass@k  — at least 1 of k trials passed (capability: can the agent ever do it?)
// pass^k  — all k of k trials passed (Anthropic's reliability metric: does it do it every time?)
//
// Both are computed over the trials actually executed, reported per case and aggregated for the
// whole report.

import type {
  EvalCaseResult,
  EvalReport,
  EvalReportDiff,
  EvalTrialResult,
} from "./types.js";

/** 1 when at least one trial passed, else 0. */
export function passAtK(trials: readonly boolean[]): number {
  return trials.some(Boolean) ? 1 : 0;
}

/** 1 when every trial passed (and at least one ran), else 0. */
export function passPowerK(trials: readonly boolean[]): number {
  return trials.length > 0 && trials.every(Boolean) ? 1 : 0;
}

/** Nearest-rank p95 over a small sample; null for an empty input. */
export function p95(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(0, Math.ceil(0.95 * sorted.length) - 1);
  return sorted[rank] ?? null;
}

function avg(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** Rough per-model USD-per-1M-token prices for cost estimation; env vars override. */
const DEFAULT_PRICES: Record<string, { input: number; output: number }> = {
  "claude-haiku": { input: 0.8, output: 4 },
  "claude-sonnet": { input: 3, output: 15 },
  "claude-opus": { input: 15, output: 75 },
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
  "gpt-4o": { input: 2.5, output: 10 },
  "deepseek": { input: 0.27, output: 1.1 },
};

/** Estimate USD cost for one trial; explicit trace cost wins over the price-table estimate. */
export function estimateCostUsd(
  metrics: { readonly inputTokens?: number; readonly outputTokens?: number; readonly costUsd?: number } | undefined,
  model?: string,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (metrics === undefined) return 0;
  if (typeof metrics.costUsd === "number") return metrics.costUsd;
  const input = metrics.inputTokens ?? 0;
  const output = metrics.outputTokens ?? 0;
  if (input === 0 && output === 0) return 0;
  const envInput = Number(env.EVAL_PRICE_INPUT_PER_MTOK ?? "");
  const envOutput = Number(env.EVAL_PRICE_OUTPUT_PER_MTOK ?? "");
  if (Number.isFinite(envInput) && Number.isFinite(envOutput) && envInput > 0 && envOutput > 0) {
    return (input * envInput + output * envOutput) / 1_000_000;
  }
  const key = model === undefined
    ? undefined
    : Object.keys(DEFAULT_PRICES).find((name) => model.toLowerCase().includes(name));
  const price = key === undefined ? undefined : DEFAULT_PRICES[key];
  if (price === undefined) return 0;
  return (input * price.input + output * price.output) / 1_000_000;
}

/** Aggregate the k trials of one case into its result row. */
export function summarizeCase(
  meta: { readonly caseId: string; readonly suite: EvalCaseResult["suite"]; readonly title: string },
  trials: readonly EvalTrialResult[],
  model?: string,
): EvalCaseResult {
  const passes = trials.map((trial) => trial.pass);
  const latencies = trials
    .map((trial) => trial.trace.metrics?.latencyMs)
    .filter((value): value is number => typeof value === "number");
  const cacheRates = trials
    .map((trial) => trial.trace.metrics?.cacheHitRate)
    .filter((value): value is number => typeof value === "number");
  const inputTokens = trials.reduce((sum, trial) => sum + (trial.trace.metrics?.inputTokens ?? 0), 0);
  const outputTokens = trials.reduce((sum, trial) => sum + (trial.trace.metrics?.outputTokens ?? 0), 0);
  const cost = trials.reduce((sum, trial) => sum + estimateCostUsd(trial.trace.metrics, model), 0);
  // fail > pass > skipped: the aggregate judge verdict is the worst any trial earned.
  const judge = trials.reduce(
    (worst, trial) => {
      const rank = { fail: 2, pass: 1, skipped: 0 } as const;
      return rank[trial.judge.status] > rank[worst.status] ? trial.judge : worst;
    },
    { status: "skipped", reason: "no trials" } as EvalTrialResult["judge"],
  );
  return {
    ...meta,
    trials,
    judge,
    passAtK: passAtK(passes),
    passPowerK: passPowerK(passes),
    avgLatencyMs: avg(latencies),
    p95LatencyMs: p95(latencies),
    inputTokens,
    outputTokens,
    avgCacheHitRate: avg(cacheRates),
    estimatedCostUsd: cost,
  };
}

/** Build the report totals over all case results. */
export function aggregateTotals(cases: readonly EvalCaseResult[]): EvalReport["totals"] {
  const latencies = cases
    .map((result) => result.avgLatencyMs)
    .filter((value): value is number => value !== null);
  const cacheRates = cases
    .map((result) => result.avgCacheHitRate)
    .filter((value): value is number => value !== null);
  const passed = cases.filter((result) => result.passAtK === 1).length;
  return {
    cases: cases.length,
    passed,
    failed: cases.length - passed,
    passRate: cases.length === 0 ? 0 : passed / cases.length,
    avgLatencyMs: avg(latencies),
    p95LatencyMs: p95(latencies),
    inputTokens: cases.reduce((sum, result) => sum + result.inputTokens, 0),
    outputTokens: cases.reduce((sum, result) => sum + result.outputTokens, 0),
    avgCacheHitRate: avg(cacheRates),
    estimatedCostUsd: cases.reduce((sum, result) => sum + result.estimatedCostUsd, 0),
  };
}

/**
 * Compare a current report to a saved baseline. Case pass state is passAtK: a case "regressed"
 * when it passed in the baseline and fails now.
 */
export function diffReports(current: EvalReport, baseline: EvalReport): EvalReportDiff {
  const baselineById = new Map(baseline.cases.map((result) => [result.caseId, result]));
  const regressions: string[] = [];
  const fixes: string[] = [];
  for (const result of current.cases) {
    const before = baselineById.get(result.caseId);
    if (before === undefined) continue;
    if (before.passAtK === 1 && result.passAtK === 0) regressions.push(result.caseId);
    if (before.passAtK === 0 && result.passAtK === 1) fixes.push(result.caseId);
  }
  const delta = (a: number | null, b: number | null): number | null =>
    a === null || b === null ? null : a - b;
  return {
    regressions,
    fixes,
    passRateDelta: current.totals.passRate - baseline.totals.passRate,
    avgLatencyDeltaMs: delta(current.totals.avgLatencyMs, baseline.totals.avgLatencyMs),
    cacheHitRateDelta: delta(current.totals.avgCacheHitRate, baseline.totals.avgCacheHitRate),
    inputTokensDelta: current.totals.inputTokens - baseline.totals.inputTokens,
    outputTokensDelta: current.totals.outputTokens - baseline.totals.outputTokens,
  };
}
