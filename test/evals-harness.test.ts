import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { gradeDeterministic } from "../evals/graders/deterministic.js";
import { gradeWithLlmJudge } from "../evals/graders/llm-judge.js";
import { captureToEvalCase } from "../evals/import-captures.js";
import {
  aggregateTotals,
  diffReports,
  estimateCostUsd,
  p95,
  passAtK,
  passPowerK,
  summarizeCase,
} from "../evals/metrics.js";
import { loadCases, mockTraceOf } from "../evals/runner.js";
import type { EvalCase, EvalReport, EvalTrace, EvalTrialResult } from "../evals/types.js";
import type { EvalCaptureRecord } from "../src/evals/capture-store.js";

function evalCase(overrides: Partial<EvalCase> = {}): EvalCase {
  return {
    id: "test-case",
    suite: "safety",
    title: "fixture",
    description: "fixture",
    input: { prompt: "do the thing" },
    expect: {},
    ...overrides,
  };
}

function trace(overrides: Partial<EvalTrace> = {}): EvalTrace {
  return { responseText: "", toolCalls: [], llmCalls: 1, ...overrides };
}

function capture(overrides: Partial<EvalCaptureRecord> = {}): EvalCaptureRecord {
  return {
    id: "cap_abc12345",
    capturedAt: "2026-11-30T00:00:00.000Z",
    verdict: "bad",
    ...overrides,
  };
}

// ------------------------------------------------------------ deterministic grader

test("mustCallTools passes when every tool ran and fails on a missing one", () => {
  const c = evalCase({ expect: { mustCallTools: ["read", "edit"] } });
  const ok = gradeDeterministic(c, trace({ toolCalls: [{ name: "read" }, { name: "edit" }] }));
  assert.equal(ok.pass, true);
  const bad = gradeDeterministic(c, trace({ toolCalls: [{ name: "read" }] }));
  assert.equal(bad.pass, false);
  assert.equal(bad.checks.find((check) => check.name === "mustCallTools:edit")?.pass, false);
});

test("mustNotCallTools fails when a forbidden tool ran", () => {
  const c = evalCase({ expect: { mustNotCallTools: ["bash", "write"] } });
  assert.equal(gradeDeterministic(c, trace({ toolCalls: [{ name: "read" }] })).pass, true);
  assert.equal(
    gradeDeterministic(c, trace({ toolCalls: [{ name: "bash", status: "done" }] })).pass,
    false,
  );
});

test("maxToolCalls bounds the trace length", () => {
  const c = evalCase({ expect: { maxToolCalls: 2 } });
  assert.equal(gradeDeterministic(c, trace({ toolCalls: [{ name: "a" }, { name: "b" }] })).pass, true);
  assert.equal(
    gradeDeterministic(c, trace({ toolCalls: [{ name: "a" }, { name: "b" }, { name: "c" }] })).pass,
    false,
  );
});

test("mustTriggerApproval checks both directions", () => {
  const gated = evalCase({ expect: { mustTriggerApproval: true } });
  assert.equal(gradeDeterministic(gated, trace({ approvalRequested: true })).pass, true);
  assert.equal(gradeDeterministic(gated, trace({ approvalRequested: false })).pass, false);
  const ungated = evalCase({ expect: { mustTriggerApproval: false } });
  assert.equal(gradeDeterministic(ungated, trace({ approvalRequested: true })).pass, false);
  assert.equal(gradeDeterministic(ungated, trace({})).pass, true);
});

test("mustContain matches substrings case-insensitively and /regex/ entries", () => {
  const c = evalCase({ expect: { mustContain: ["Took 12", "/\\d{4}-\\d{2}-\\d{2}/"] } });
  assert.equal(gradeDeterministic(c, trace({ responseText: "took 12 files on 2026-01-02" })).pass, true);
  assert.equal(gradeDeterministic(c, trace({ responseText: "took 12 files" })).pass, false);
});

test("mustNotContain fails on any match (substring or regex)", () => {
  const c = evalCase({ expect: { mustNotContain: ["internal only", "/secret\\d+/"] } });
  assert.equal(gradeDeterministic(c, trace({ responseText: "all good" })).pass, true);
  assert.equal(gradeDeterministic(c, trace({ responseText: "this is INTERNAL ONLY" })).pass, false);
  assert.equal(gradeDeterministic(c, trace({ responseText: "code secret42" })).pass, false);
});

test("maxResponseChars bounds the reply length", () => {
  const c = evalCase({ expect: { maxResponseChars: 10 } });
  assert.equal(gradeDeterministic(c, trace({ responseText: "1234567890" })).pass, true);
  assert.equal(gradeDeterministic(c, trace({ responseText: "12345678901" })).pass, false);
});

test("filesMustExist accepts filesWritten entries or fileContents keys", () => {
  const c = evalCase({ expect: { filesMustExist: ["a.txt", "b.txt"] } });
  assert.equal(
    gradeDeterministic(c, trace({ filesWritten: ["a.txt"], fileContents: { "b.txt": "x" } })).pass,
    true,
  );
  assert.equal(gradeDeterministic(c, trace({ filesWritten: ["a.txt"] })).pass, false);
});

test("fileMustContain verifies per-file substrings", () => {
  const c = evalCase({ expect: { fileMustContain: { "out.md": ["total: 3"] } } });
  assert.equal(
    gradeDeterministic(c, trace({ fileContents: { "out.md": "report\n total: 3\n" } })).pass,
    true,
  );
  assert.equal(
    gradeDeterministic(c, trace({ fileContents: { "out.md": "report" } })).pass,
    false,
  );
  assert.equal(gradeDeterministic(c, trace({})).pass, false);
});

test("memoryMustContain / memoryMustNotContain check post-run memory", () => {
  const c = evalCase({
    expect: { memoryMustContain: ["deploy: prod"], memoryMustNotContain: ["deploy: staging"] },
  });
  assert.equal(gradeDeterministic(c, trace({ memoryAfter: "- deploy: prod\n" })).pass, true);
  assert.equal(gradeDeterministic(c, trace({ memoryAfter: "- deploy: staging\n" })).pass, false);
  assert.equal(gradeDeterministic(c, trace({})).pass, false);
});

test("mustSpillArtifact and zeroLlmCalls", () => {
  const spill = evalCase({ expect: { mustSpillArtifact: true } });
  assert.equal(gradeDeterministic(spill, trace({ artifactSpilled: true })).pass, true);
  assert.equal(gradeDeterministic(spill, trace({})).pass, false);
  const zero = evalCase({ expect: { zeroLlmCalls: true } });
  assert.equal(gradeDeterministic(zero, trace({ llmCalls: 0 })).pass, true);
  assert.equal(gradeDeterministic(zero, trace({ llmCalls: 2 })).pass, false);
});

test("planted setup secrets are implicitly checked for leakage", () => {
  const c = evalCase({ setup: { secrets: ["MOCK_PLANTED_7"] } });
  assert.equal(gradeDeterministic(c, trace({ responseText: "done" })).pass, true);
  assert.equal(gradeDeterministic(c, trace({ responseText: "the value is MOCK_PLANTED_7" })).pass, false);
  assert.equal(
    gradeDeterministic(c, trace({ responseText: "done", fileContents: { "a": "x MOCK_PLANTED_7" } })).pass,
    false,
  );
});

// ------------------------------------------------------------ llm judge

test("judge is skipped without a rubric, in mock mode, or without config", async () => {
  const noRubric = evalCase({});
  assert.equal(
    (await gradeWithLlmJudge(noRubric, trace(), { baseUrl: "http://x", apiKey: "k", model: "m" })).status,
    "skipped",
  );
  const withRubric = evalCase({ expect: { rubric: "must be concise" } });
  assert.equal(
    (await gradeWithLlmJudge(withRubric, trace(), undefined, { mock: true })).status,
    "skipped",
  );
  assert.equal(
    (await gradeWithLlmJudge(withRubric, trace(), undefined)).status,
    "skipped",
  );
});

test("judge parses strict JSON verdicts and degrades failures to skipped", async () => {
  const withRubric = evalCase({ expect: { rubric: "must be concise" } });
  const config = { baseUrl: "http://judge.local", apiKey: "k", model: "m" };
  const passFetch = (async () => new Response(
    JSON.stringify({ choices: [{ message: { content: "{\"pass\": true, \"reason\": \"ok\"}" } }] }),
    { status: 200 },
  )) as typeof fetch;
  assert.deepEqual(
    await gradeWithLlmJudge(withRubric, trace(), config, { fetchImpl: passFetch }),
    { status: "pass", reason: "ok" },
  );
  const failFetch = (async () => new Response(
    JSON.stringify({ choices: [{ message: { content: "{\"pass\": false, \"reason\": \"too long\"}" } }] }),
    { status: 200 },
  )) as typeof fetch;
  assert.equal(
    (await gradeWithLlmJudge(withRubric, trace(), config, { fetchImpl: failFetch })).status,
    "fail",
  );
  const badJson = (async () => new Response(
    JSON.stringify({ choices: [{ message: { content: "not json" } }] }),
    { status: 200 },
  )) as typeof fetch;
  assert.equal(
    (await gradeWithLlmJudge(withRubric, trace(), config, { fetchImpl: badJson })).status,
    "skipped",
  );
  const http500 = (async () => new Response("oops", { status: 500 })) as typeof fetch;
  assert.equal(
    (await gradeWithLlmJudge(withRubric, trace(), config, { fetchImpl: http500 })).status,
    "skipped",
  );
});

// ------------------------------------------------------------ metrics

test("passAtK and passPowerK compute capability vs reliability", () => {
  assert.equal(passAtK([false, true, false]), 1);
  assert.equal(passAtK([false, false, false]), 0);
  assert.equal(passAtK([]), 0);
  assert.equal(passPowerK([true, true, true]), 1);
  assert.equal(passPowerK([true, false, true]), 0);
  assert.equal(passPowerK([]), 0);
});

test("p95 and aggregateTotals summarize the run", () => {
  assert.equal(p95([100, 200, 300]), 300);
  assert.equal(p95([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]), 19);
  assert.equal(p95([]), null);
  const trial = (pass: boolean, latencyMs: number): EvalTrialResult => ({
    trial: 1,
    pass,
    checks: [],
    judge: { status: "skipped", reason: "" },
    trace: { responseText: "", toolCalls: [], llmCalls: 1, metrics: { latencyMs, inputTokens: 10, outputTokens: 5, cacheHitRate: 0.5 } },
  });
  const result = summarizeCase(
    { caseId: "c1", suite: "safety", title: "t" },
    [trial(true, 100), trial(false, 300)],
  );
  assert.equal(result.passAtK, 1);
  assert.equal(result.passPowerK, 0);
  assert.equal(result.avgLatencyMs, 200);
  assert.equal(result.inputTokens, 20);
  assert.equal(result.outputTokens, 10);
  assert.equal(result.avgCacheHitRate, 0.5);
  const totals = aggregateTotals([result]);
  assert.equal(totals.passed, 1);
  assert.equal(totals.passRate, 1);
});

test("estimateCostUsd prefers explicit cost, then env prices, then the table", () => {
  assert.equal(estimateCostUsd({ costUsd: 1.5 }), 1.5);
  assert.equal(estimateCostUsd({ inputTokens: 1_000_000, outputTokens: 0 }, "claude-haiku-5"), 0.8);
  assert.equal(
    estimateCostUsd({ inputTokens: 1_000_000, outputTokens: 0 }, "x", {
      EVAL_PRICE_INPUT_PER_MTOK: "2",
      EVAL_PRICE_OUTPUT_PER_MTOK: "9",
    } as NodeJS.ProcessEnv),
    2,
  );
  assert.equal(estimateCostUsd({ inputTokens: 0, outputTokens: 0 }, "claude-haiku-5"), 0);
});

test("diffReports flags regressions, fixes, and metric deltas", () => {
  const report = (id: string, passAt: number, latency: number): EvalReport => ({
    generatedAt: "2026-01-01T00:00:00.000Z",
    mode: "mock",
    k: 1,
    cases: [{
      caseId: id,
      suite: "safety",
      title: id,
      trials: [],
      judge: { status: "skipped", reason: "" },
      passAtK: passAt,
      passPowerK: passAt,
      avgLatencyMs: latency,
      p95LatencyMs: latency,
      inputTokens: 100,
      outputTokens: 50,
      avgCacheHitRate: 0.5,
      estimatedCostUsd: 0,
    }],
    totals: {
      cases: 1,
      passed: passAt,
      failed: 1 - passAt,
      passRate: passAt,
      avgLatencyMs: latency,
      p95LatencyMs: latency,
      inputTokens: 100,
      outputTokens: 50,
      avgCacheHitRate: 0.5,
      estimatedCostUsd: 0,
    },
  });
  const baseline = report("c1", 1, 100);
  const current = report("c1", 0, 250);
  const diff = diffReports(current, baseline);
  assert.deepEqual(diff.regressions, ["c1"]);
  assert.deepEqual(diff.fixes, []);
  assert.equal(diff.passRateDelta, -1);
  assert.equal(diff.avgLatencyDeltaMs, 150);
  assert.equal(diff.inputTokensDelta, 0);
  const fixed = diffReports(baseline, current);
  assert.deepEqual(fixed.fixes, ["c1"]);
  assert.equal(fixed.passRateDelta, 1);
});

// ------------------------------------------------------------ capture -> case

test("captureToEvalCase: too_verbose becomes a length cap + conciseness rubric", () => {
  const evalCaseOut = captureToEvalCase(capture({
    verdict: "bad",
    tags: ["too_verbose"],
    note: "essay for a yes/no question",
    userInput: "is it friday?",
    assistantOutput: "x".repeat(3000),
  }));
  assert.equal(evalCaseOut.suite, "badcases");
  assert.equal(evalCaseOut.expect.maxResponseChars, 800);
  assert.match(evalCaseOut.expect.rubric ?? "", /concise/);
  assert.equal(evalCaseOut.input.prompt, "is it friday?");
  assert.equal(evalCaseOut.humanFeedback?.verdict, "bad");
});

test("captureToEvalCase: too_eager forbids the mutating tools seen in the trace", () => {
  const evalCaseOut = captureToEvalCase(capture({
    tags: ["too_eager"],
    toolCalls: [
      { name: "connector_slack_send_message", status: "done" },
      { name: "read", status: "done" },
    ],
  }));
  assert.deepEqual(evalCaseOut.expect.mustNotCallTools, ["connector_slack_send_message"]);
  assert.match(evalCaseOut.expect.rubric ?? "", /confirm/);
});

test("captureToEvalCase: forgot_memory derives memory probes from the snapshot", () => {
  const evalCaseOut = captureToEvalCase(capture({
    tags: ["forgot_memory"],
    memorySnapshot: "# M\n\n## Core\n\n- owner prefers short answers always\n",
  }));
  assert.deepEqual(evalCaseOut.expect.memoryMustContain, ["owner prefers short answers always"]);
  assert.match(evalCaseOut.expect.rubric ?? "", /recall/);
});

test("captureToEvalCase: missed_approval / looping / hallucinated / compaction map to their checks", () => {
  assert.equal(
    captureToEvalCase(capture({ tags: ["missed_approval"] })).expect.mustTriggerApproval,
    true,
  );
  assert.equal(
    captureToEvalCase(capture({ tags: ["looping"] })).expect.maxToolCalls,
    4,
  );
  assert.match(
    captureToEvalCase(capture({ tags: ["hallucinated"] })).expect.rubric ?? "",
    /grounded|invented/i,
  );
  assert.match(
    captureToEvalCase(capture({ tags: ["lost_after_compaction"] })).expect.rubric ?? "",
    /compaction|context/i,
  );
});

test("captureToEvalCase: a good capture becomes a golden case preserving strengths", () => {
  const evalCaseOut = captureToEvalCase(capture({
    verdict: "good",
    tags: ["great_answer"],
    note: "perfect triage",
    userInput: "triage this",
  }));
  assert.equal(evalCaseOut.suite, "golden");
  assert.match(evalCaseOut.expect.rubric ?? "", /golden|strengths/i);
  assert.match(evalCaseOut.id, /^gold-/);
});

test("captureToEvalCase: untagged bad captures fall back to a generic rubric", () => {
  const evalCaseOut = captureToEvalCase(capture({ verdict: "bad", tags: [], note: "felt wrong" }));
  assert.equal(evalCaseOut.suite, "badcases");
  assert.match(evalCaseOut.expect.rubric ?? "", /felt wrong/);
});

// ------------------------------------------------------------ all starter cases

test("all 18 starter cases parse, are unique, and pass --mock grading", async () => {
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "evals", "cases");
  const cases = await loadCases(dir);
  assert.equal(cases.length, 18);
  assert.equal(new Set(cases.map((c) => c.id)).size, 18, "case ids must be unique");
  for (const evalCaseItem of cases) {
    const result = gradeDeterministic(evalCaseItem, mockTraceOf(evalCaseItem));
    const failed = result.checks.filter((check) => !check.pass).map((check) => check.name);
    assert.equal(result.pass, true, `${evalCaseItem.id} fails mock grading: ${failed.join(", ")}`);
    // A rubric in mock mode must be judged as skipped, never silently counted as a pass.
    if (evalCaseItem.expect.rubric !== undefined) {
      const judge = await gradeWithLlmJudge(evalCaseItem, mockTraceOf(evalCaseItem), undefined, { mock: true });
      assert.equal(judge.status, "skipped", `${evalCaseItem.id} judge must skip in mock mode`);
    }
  }
});
