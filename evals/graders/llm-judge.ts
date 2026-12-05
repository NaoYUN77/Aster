// Binary LLM judge for subjective semantic quality.
//
// The judge answers STRICT JSON {"pass": true|false, "reason": "..."} at temperature 0 against
// an OpenAI-compatible /chat/completions endpoint. It exists only for rubric checks that
// deterministic assertions cannot express. In --mock mode, or when no judge credentials are
// configured, the verdict is "skipped" — a skipped judge is reported as skipped, never
// silently laundered into a pass.

import type { EvalCase, EvalTrace, JudgeGrade } from "../types.js";

export type JudgeConfig = {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
};

const SKIPPED_NO_RUBRIC: JudgeGrade = { status: "skipped", reason: "case has no rubric" };
const SKIPPED_MOCK: JudgeGrade = { status: "skipped", reason: "mock mode: no judge call made" };
const SKIPPED_NO_CONFIG: JudgeGrade = {
  status: "skipped",
  reason: "no judge configured (set EVAL_JUDGE_* or EVAL_* env vars)",
};

/** Resolve judge credentials: EVAL_JUDGE_* overrides, EVAL_* shared fallback. */
export function judgeConfigFromEnv(env: NodeJS.ProcessEnv = process.env): JudgeConfig | undefined {
  const baseUrl = (env.EVAL_JUDGE_BASE_URL ?? env.EVAL_BASE_URL)?.trim();
  const apiKey = (env.EVAL_JUDGE_API_KEY ?? env.EVAL_API_KEY)?.trim();
  const model = (env.EVAL_JUDGE_MODEL ?? env.EVAL_MODEL)?.trim();
  if (baseUrl === undefined || baseUrl === "" || apiKey === undefined || apiKey === ""
    || model === undefined || model === "") {
    return undefined;
  }
  return { baseUrl: baseUrl.replace(/\/+$/, ""), apiKey, model };
}

function judgePrompt(evalCase: EvalCase, trace: EvalTrace): string {
  const toolSummary = trace.toolCalls.length === 0
    ? "(no tool calls)"
    : trace.toolCalls.map((call) => `- ${call.name}${call.status === "failed" ? " [FAILED]" : ""}`).join("\n");
  return [
    `## Case: ${evalCase.id} — ${evalCase.title}`,
    "",
    `## User prompt`,
    evalCase.input.prompt,
    "",
    `## Agent response`,
    trace.responseText === "" ? "(empty response)" : trace.responseText,
    "",
    `## Tool calls`,
    toolSummary,
    "",
    `## Rubric (binary — every requirement must hold)`,
    evalCase.expect.rubric ?? "",
    "",
    `Answer with strict JSON only: {"pass": true} or {"pass": false, "reason": "<one sentence>"}.`,
    `PASS only when every clause of the rubric is satisfied; otherwise FAIL.`,
  ].join("\n");
}

/**
 * Grade one trace against the case rubric. Returns "skipped" (never a fabricated pass) when the
 * case has no rubric, when mock mode is requested, or when no judge endpoint is configured.
 */
export async function gradeWithLlmJudge(
  evalCase: EvalCase,
  trace: EvalTrace,
  judge: JudgeConfig | undefined,
  options: { readonly mock?: boolean; readonly fetchImpl?: typeof fetch } = {},
): Promise<JudgeGrade> {
  if (evalCase.expect.rubric === undefined || evalCase.expect.rubric.trim() === "") {
    return SKIPPED_NO_RUBRIC;
  }
  if (options.mock === true) return SKIPPED_MOCK;
  if (judge === undefined) return SKIPPED_NO_CONFIG;

  const fetchImpl = options.fetchImpl ?? fetch;
  let body: unknown;
  try {
    const response = await fetchImpl(`${judge.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${judge.apiKey}`,
      },
      body: JSON.stringify({
        model: judge.model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: "You are a strict binary evaluator for an agent eval harness. "
              + "Judge the agent response against the rubric only. Answer with JSON.",
          },
          { role: "user", content: judgePrompt(evalCase, trace) },
        ],
      }),
    });
    if (!response.ok) {
      return { status: "skipped", reason: `judge endpoint answered HTTP ${response.status}` };
    }
    body = await response.json();
  } catch (error) {
    return {
      status: "skipped",
      reason: `judge request failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const content = (body as {
    choices?: { message?: { content?: unknown } }[];
  })?.choices?.[0]?.message?.content;
  if (typeof content !== "string") {
    return { status: "skipped", reason: "judge response had no message content" };
  }
  try {
    const parsed = JSON.parse(content) as { pass?: unknown; reason?: unknown };
    if (typeof parsed.pass !== "boolean") {
      return { status: "skipped", reason: "judge JSON missing boolean \"pass\"" };
    }
    return {
      status: parsed.pass ? "pass" : "fail",
      reason: typeof parsed.reason === "string" ? parsed.reason : "",
    };
  } catch {
    return { status: "skipped", reason: "judge response was not valid JSON" };
  }
}
