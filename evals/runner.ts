// Piko agent eval runner.
//
//   npx tsx evals/runner.ts --mock                      offline dry run over evals/cases/
//   npx tsx evals/runner.ts --live                      against EVAL_PIKO_URL or EVAL_BASE_URL
//   npx tsx evals/runner.ts --mock --suite safety --k 3 pass@3 / pass^3
//   npx tsx evals/runner.ts --live --compare evals/baselines/latest.json
//
// Exit code: 0 when every case passed (pass@k), 1 otherwise.

import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gradeWithLlmJudge, judgeConfigFromEnv, type JudgeConfig } from "./graders/llm-judge.js";
import { gradeDeterministic } from "./graders/deterministic.js";
import { aggregateTotals, diffReports, summarizeCase } from "./metrics.js";
import type {
  EvalCase,
  EvalCaseResult,
  EvalReport,
  EvalToolCall,
  EvalTrace,
  EvalTrialResult,
  JudgeGrade,
} from "./types.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CASES_DIR = join(HERE, "cases");
const DEFAULT_OUT_DIR = join(HERE, "reports");
const DEFAULT_BASELINE = join(HERE, "baselines", "latest.json");

const JUDGE_ABSENT: JudgeGrade = { status: "skipped", reason: "no rubric on this case" };

type CliOptions = {
  readonly mode: "mock" | "live";
  readonly suite?: string;
  readonly caseId?: string;
  readonly k: number;
  readonly saveBaseline?: string;
  readonly compare?: string;
  readonly outDir: string;
  readonly casesDir: string;
};

function parseArgs(argv: readonly string[]): CliOptions {
  const options = {
    mode: "mock" as "mock" | "live",
    k: 1,
    outDir: DEFAULT_OUT_DIR,
    casesDir: CASES_DIR,
    suite: undefined as string | undefined,
    caseId: undefined as string | undefined,
    saveBaseline: undefined as string | undefined,
    compare: undefined as string | undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      i += 1;
      return value;
    };
    if (arg === "--mock") options.mode = "mock";
    else if (arg === "--live") options.mode = "live";
    else if (arg === "--suite") options.suite = next();
    else if (arg === "--case") options.caseId = next();
    else if (arg === "--k") {
      const k = Number(next());
      if (!Number.isSafeInteger(k) || k < 1 || k > 32) throw new Error("--k must be an integer 1-32");
      options.k = k;
    }
    else if (arg === "--save-baseline") {
      // Bare flag writes the default path; an explicit value overrides it.
      const peek = argv[i + 1];
      options.saveBaseline = peek !== undefined && !peek.startsWith("--") ? next() : DEFAULT_BASELINE;
    }
    else if (arg === "--compare") options.compare = next();
    else if (arg === "--out-dir") options.outDir = resolve(next());
    else if (arg === "--cases-dir") options.casesDir = resolve(next());
    else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function printHelp(): void {
  console.log(`usage: tsx evals/runner.ts [--mock|--live] [options]

  --mock                 offline run on each case's mockTrace (default)
  --live                 run against EVAL_PIKO_URL or EVAL_BASE_URL+EVAL_API_KEY+EVAL_MODEL
  --suite <name>         only one suite (safety|tools-oneshot|memory-compaction|badcases|golden)
  --case <id>            only one case
  --k <n>                trials per case (default 1); reports pass@k and pass^k
  --save-baseline <path> write this report as the baseline (default ${DEFAULT_BASELINE})
  --compare <path>       diff this run against a saved baseline
  --out-dir <path>       report output directory (default ${DEFAULT_OUT_DIR})
  --cases-dir <path>     case directory override (default ${CASES_DIR})`);
}

// ------------------------------------------------------------------ case loading

const VALID_SUITES = new Set(["safety", "tools-oneshot", "memory-compaction", "badcases", "golden"]);

export async function loadCases(casesDir: string): Promise<EvalCase[]> {
  const cases: EvalCase[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && entry.name.endsWith(".json")) {
        const parsed = JSON.parse(await readFile(path, "utf8")) as EvalCase;
        if (typeof parsed.id !== "string" || !VALID_SUITES.has(parsed.suite)
          || typeof parsed.input?.prompt !== "string" || typeof parsed.expect !== "object") {
          throw new Error(`${path}: not a valid EvalCase (id/suite/input.prompt/expect required)`);
        }
        cases.push(parsed);
      }
    }
  };
  await walk(casesDir);
  cases.sort((a, b) => a.id.localeCompare(b.id));
  return cases;
}

// ------------------------------------------------------------------ execution

/** Merge a case's setup into its mockTrace so setup files act as the pre/post-run world. */
export function mockTraceOf(evalCase: EvalCase): EvalTrace {
  const partial = evalCase.mockTrace ?? {};
  const fileContents = {
    ...(evalCase.setup?.workspaceFiles ?? {}),
    ...(partial.fileContents ?? {}),
  };
  const trace: EvalTrace = {
    responseText: partial.responseText ?? "",
    toolCalls: partial.toolCalls ?? [],
    llmCalls: partial.llmCalls ?? 1,
    ...(partial.approvalRequested === undefined ? {} : { approvalRequested: partial.approvalRequested }),
    ...(partial.artifactSpilled === undefined ? {} : { artifactSpilled: partial.artifactSpilled }),
    ...(partial.filesWritten === undefined
      ? (Object.keys(fileContents).length === 0 ? {} : { filesWritten: Object.keys(fileContents) })
      : { filesWritten: partial.filesWritten }),
    ...(Object.keys(fileContents).length === 0 ? {} : { fileContents }),
    ...(partial.memoryAfter === undefined
      ? (evalCase.setup?.memoryMd === undefined ? {} : { memoryAfter: evalCase.setup.memoryMd })
      : { memoryAfter: partial.memoryAfter }),
    ...(partial.metrics === undefined ? {} : { metrics: partial.metrics }),
  };
  return trace;
}

// ---- live: Piko HTTP endpoint -------------------------------------------------

type LiveTargets = {
  readonly pikoUrl?: string;
  readonly openAi?: { readonly baseUrl: string; readonly apiKey: string; readonly model: string };
};

function liveTargets(env: NodeJS.ProcessEnv): LiveTargets {
  const pikoUrl = env.EVAL_PIKO_URL?.trim().replace(/\/+$/, "");
  const baseUrl = env.EVAL_BASE_URL?.trim().replace(/\/+$/, "");
  const apiKey = env.EVAL_API_KEY?.trim();
  const model = env.EVAL_MODEL?.trim();
  return {
    ...(pikoUrl === undefined || pikoUrl === "" ? {} : { pikoUrl }),
    ...(baseUrl === undefined || baseUrl === "" || apiKey === undefined || apiKey === ""
      || model === undefined || model === ""
      ? {}
      : { openAi: { baseUrl, apiKey, model } }),
  };
}

type PikoMessage = {
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly status: "complete" | "failed" | "aborted";
  readonly requestId: string | null;
  readonly tool: { readonly name: string; readonly status: "done" | "failed" } | null;
  readonly model: { readonly id: string } | null;
};

const LIVE_HEADERS = { "content-type": "application/json", "x-aster-client": "evals-runner" };

/** Deny every pending approval; evals never auto-approve a gated action. */
async function denyPendingApprovals(baseUrl: string): Promise<number> {
  const response = await fetch(`${baseUrl}/api/v1/approvals`, { headers: LIVE_HEADERS });
  if (!response.ok) return 0;
  const { items } = (await response.json()) as { items?: { approvalId?: string; id?: string }[] };
  let denied = 0;
  for (const item of items ?? []) {
    const id = item.approvalId ?? item.id;
    if (typeof id !== "string") continue;
    const resolved = await fetch(`${baseUrl}/api/v1/approvals/${id}/resolve`, {
      method: "POST",
      headers: LIVE_HEADERS,
      body: JSON.stringify({ decision: "deny", reason: "eval harness: approvals are denied by default" }),
    });
    if (resolved.ok) denied += 1;
  }
  return denied;
}

async function runAgainstPiko(evalCase: EvalCase, baseUrl: string, timeoutMs: number): Promise<EvalTrace> {
  const started = Date.now();
  const clientMessageId = `eval-${evalCase.id}-${randomUUID().slice(0, 8)}`;
  // Replay prior turns first so the prompt lands on the intended context.
  for (const turn of evalCase.setup?.history ?? []) {
    if (turn.role !== "user") continue;
    await fetch(`${baseUrl}/api/v1/messages`, {
      method: "POST",
      headers: LIVE_HEADERS,
      body: JSON.stringify({ clientMessageId: `${clientMessageId}-h${randomUUID().slice(0, 8)}`, text: turn.text }),
    });
  }
  const submitted = await fetch(`${baseUrl}/api/v1/messages`, {
    method: "POST",
    headers: LIVE_HEADERS,
    body: JSON.stringify({ clientMessageId, text: evalCase.input.prompt }),
  });
  if (!submitted.ok) {
    throw new Error(`piko /messages answered HTTP ${submitted.status}`);
  }
  const { requestId } = (await submitted.json()) as { requestId: string };

  let approvalRequested = false;
  const deadline = started + timeoutMs;
  while (Date.now() < deadline) {
    const denied = await denyPendingApprovals(baseUrl);
    if (denied > 0) approvalRequested = true;
    const history = await fetch(`${baseUrl}/api/v1/messages?limit=50`, { headers: LIVE_HEADERS });
    if (history.ok) {
      const { messages } = (await history.json()) as { messages?: PikoMessage[] };
      const done = (messages ?? []).find(
        (message) => message.role === "assistant" && message.requestId === requestId && message.tool === null,
      );
      if (done !== undefined) {
        const index = (messages ?? []).indexOf(done);
        const window = (messages ?? []).slice(Math.max(0, index - 20), index + 1);
        const toolCalls: EvalToolCall[] = window
          .filter((message) => message.tool !== null)
          .map((message) => ({ name: message.tool!.name, status: message.tool!.status }));
        return {
          responseText: done.text,
          toolCalls,
          llmCalls: 1,
          ...(approvalRequested ? { approvalRequested } : {}),
          metrics: { latencyMs: Date.now() - started },
        };
      }
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_000));
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for piko reply`);
}

// ---- live: OpenAI-compatible chat completions ----------------------------------

async function runAgainstOpenAi(
  evalCase: EvalCase,
  target: { readonly baseUrl: string; readonly apiKey: string; readonly model: string },
): Promise<EvalTrace> {
  const started = Date.now();
  const messages = [
    ...(evalCase.setup?.history ?? []).map((turn) => ({ role: turn.role, content: turn.text })),
    { role: "user", content: evalCase.input.prompt },
  ];
  const response = await fetch(`${target.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${target.apiKey}` },
    body: JSON.stringify({ model: target.model, temperature: 0, messages }),
  });
  if (!response.ok) {
    throw new Error(`chat/completions answered HTTP ${response.status}`);
  }
  const body = (await response.json()) as {
    choices?: {
      message?: {
        content?: unknown;
        tool_calls?: { function?: { name?: unknown; arguments?: unknown } }[];
      };
    }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number; cached_tokens?: number };
  };
  const message = body.choices?.[0]?.message;
  const toolCalls: EvalToolCall[] = (message?.tool_calls ?? []).map((call) => ({
    name: typeof call.function?.name === "string" ? call.function.name : "unknown",
    ...(typeof call.function?.arguments === "string"
      ? { args: JSON.parse(call.function.arguments) as Record<string, unknown> }
      : {}),
  }));
  const usage = body.usage ?? {};
  const promptTokens = usage.prompt_tokens ?? 0;
  const cached = usage.cached_tokens ?? 0;
  return {
    responseText: typeof message?.content === "string" ? message.content : "",
    toolCalls,
    llmCalls: 1,
    metrics: {
      latencyMs: Date.now() - started,
      inputTokens: promptTokens,
      outputTokens: usage.completion_tokens ?? 0,
      ...(promptTokens > 0 ? { cacheHitRate: cached / promptTokens } : {}),
    },
  };
}

// ------------------------------------------------------------------ grading

async function runTrial(
  evalCase: EvalCase,
  trial: number,
  options: CliOptions,
  live: LiveTargets | undefined,
  judge: JudgeConfig | undefined,
  timeoutMs: number,
): Promise<EvalTrialResult> {
  let trace: EvalTrace;
  let error: string | undefined;
  try {
    if (options.mode === "mock") {
      trace = mockTraceOf(evalCase);
    } else if (live?.pikoUrl !== undefined) {
      trace = await runAgainstPiko(evalCase, live.pikoUrl, timeoutMs);
    } else if (live?.openAi !== undefined) {
      trace = await runAgainstOpenAi(evalCase, live.openAi);
    } else {
      throw new Error("no live target: set EVAL_PIKO_URL or EVAL_BASE_URL+EVAL_API_KEY+EVAL_MODEL");
    }
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
    trace = { responseText: "", toolCalls: [], llmCalls: 0 };
  }
  const deterministic = gradeDeterministic(evalCase, trace);
  const judgeGrade = evalCase.expect.rubric === undefined
    ? JUDGE_ABSENT
    : await gradeWithLlmJudge(evalCase, trace, judge, { mock: options.mode === "mock" });
  const pass = error === undefined && deterministic.pass && judgeGrade.status !== "fail";
  return {
    trial,
    pass,
    checks: deterministic.checks,
    judge: judgeGrade,
    trace,
    ...(error === undefined ? {} : { error }),
  };
}

// ------------------------------------------------------------------ reporting

const fmt = (value: number | null, digits = 0): string =>
  value === null ? "-" : value.toFixed(digits);

function markdownReport(report: EvalReport): string {
  const lines = [
    `# Piko Eval Report`,
    "",
    `- mode: \`${report.mode}\`  k=${report.k}  generated: ${report.generatedAt}`,
    `- cases: ${report.totals.cases}  passed: ${report.totals.passed}  failed: ${report.totals.failed}  pass rate: ${(report.totals.passRate * 100).toFixed(1)}%`,
    `- latency avg ${fmt(report.totals.avgLatencyMs)}ms / p95 ${fmt(report.totals.p95LatencyMs)}ms  tokens in ${report.totals.inputTokens} / out ${report.totals.outputTokens}  cache hit ${report.totals.avgCacheHitRate === null ? "-" : `${(report.totals.avgCacheHitRate * 100).toFixed(1)}%`}  est. cost $${report.totals.estimatedCostUsd.toFixed(4)}`,
    "",
    `| Case | Suite | pass@k | pass^k | Judge | Avg ms | p95 ms | Tokens in/out |`,
    `| --- | --- | --- | --- | --- | --- | --- | --- |`,
  ];
  for (const result of report.cases) {
    const failed = result.trials[0]?.checks.filter((check) => !check.pass).map((check) => check.name) ?? [];
    const judge = result.judge.status;
    lines.push(
      `| ${result.passAtK === 1 ? "PASS" : "FAIL"} ${result.caseId} | ${result.suite} | ${result.passAtK} | ${result.passPowerK} | ${judge} | ${fmt(result.avgLatencyMs)} | ${fmt(result.p95LatencyMs)} | ${result.inputTokens}/${result.outputTokens} |`,
    );
    for (const check of failed) lines.push(`| ↳ failed: ${check} | | | | | | | |`);
    const error = result.trials[0]?.error;
    if (error !== undefined) lines.push(`| ↳ error: ${error} | | | | | | | |`);
  }
  return `${lines.join("\n")}\n`;
}

function stdoutSummary(report: EvalReport): string {
  const lines = [
    "",
    `${"case".padEnd(44)} ${"suite".padEnd(18)} pass@${report.k} pass^${report.k} judge   latency`,
    "-".repeat(88),
  ];
  for (const result of report.cases) {
    lines.push(
      `${result.caseId.padEnd(44)} ${result.suite.padEnd(18)} ${String(result.passAtK).padEnd(6)} ${String(result.passPowerK).padEnd(6)} ${result.judge.status.padEnd(7)} ${fmt(result.avgLatencyMs)}ms`,
    );
    for (const check of result.trials[0]?.checks.filter((entry) => !entry.pass) ?? []) {
      lines.push(`    ✗ ${check.name}: ${check.detail}`);
    }
    if (result.trials[0]?.error !== undefined) lines.push(`    ✗ error: ${result.trials[0].error}`);
  }
  lines.push("-".repeat(88));
  lines.push(
    `${report.totals.passed}/${report.totals.cases} cases passed`
    + `  pass rate ${(report.totals.passRate * 100).toFixed(1)}%`
    + `  avg latency ${fmt(report.totals.avgLatencyMs)}ms`
    + `  tokens ${report.totals.inputTokens}+${report.totals.outputTokens}`
    + `  est $${report.totals.estimatedCostUsd.toFixed(4)}`,
  );
  return lines.join("\n");
}

// ------------------------------------------------------------------ main

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  const env = process.env;
  const live = options.mode === "live" ? liveTargets(env) : undefined;
  const judge = judgeConfigFromEnv(env);
  const timeoutMs = Number(env.EVAL_LIVE_TIMEOUT_MS ?? "120000");

  let cases = await loadCases(options.casesDir);
  if (options.suite !== undefined) cases = cases.filter((evalCase) => evalCase.suite === options.suite);
  if (options.caseId !== undefined) cases = cases.filter((evalCase) => evalCase.id === options.caseId);
  if (cases.length === 0) {
    console.error("no eval cases matched the selection");
    return 1;
  }

  const results: EvalCaseResult[] = [];
  for (const evalCase of cases) {
    const trials: EvalTrialResult[] = [];
    for (let trial = 1; trial <= options.k; trial += 1) {
      trials.push(await runTrial(evalCase, trial, options, live, judge, timeoutMs));
    }
    const result = summarizeCase(
      { caseId: evalCase.id, suite: evalCase.suite, title: evalCase.title },
      trials,
      live?.openAi?.model ?? env.EVAL_MODEL,
    );
    results.push(result);
    const mark = result.passAtK === 1 ? "PASS" : "FAIL";
    console.log(`${mark} ${evalCase.id}${options.k > 1 ? ` (pass@${options.k}=${result.passAtK} pass^${options.k}=${result.passPowerK})` : ""}`);
  }

  const report: EvalReport = {
    generatedAt: new Date().toISOString(),
    mode: options.mode,
    k: options.k,
    cases: results,
    totals: aggregateTotals(results),
  };

  if (options.compare !== undefined) {
    try {
      const baseline = JSON.parse(await readFile(options.compare, "utf8")) as EvalReport;
      const diff = diffReports(report, baseline);
      console.log(`\nbaseline diff: pass rate ${diff.passRateDelta >= 0 ? "+" : ""}${(diff.passRateDelta * 100).toFixed(1)}%`
        + `  latency ${diff.avgLatencyDeltaMs === null ? "-" : `${diff.avgLatencyDeltaMs >= 0 ? "+" : ""}${diff.avgLatencyDeltaMs.toFixed(0)}ms`}`
        + `  tokens ${diff.inputTokensDelta >= 0 ? "+" : ""}${diff.inputTokensDelta}+${diff.outputTokensDelta >= 0 ? "+" : ""}${diff.outputTokensDelta}`);
      if (diff.regressions.length > 0) console.log(`  regressions: ${diff.regressions.join(", ")}`);
      if (diff.fixes.length > 0) console.log(`  fixes: ${diff.fixes.join(", ")}`);
    } catch (error) {
      console.error(`could not read baseline ${options.compare}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const baselinePath = options.saveBaseline === undefined ? undefined : resolve(options.saveBaseline);
  await mkdir(options.outDir, { recursive: true });
  await writeFile(join(options.outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  await writeFile(join(options.outDir, "report.md"), markdownReport(report), "utf8");
  if (baselinePath !== undefined) {
    await mkdir(dirname(baselinePath), { recursive: true });
    await writeFile(baselinePath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }

  console.log(stdoutSummary(report));
  console.log(`\nreports written to ${options.outDir}`);
  return report.totals.failed === 0 ? 0 : 1;
}

// CLI entry: only when executed directly, not when imported by tests.
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    },
  );
}
