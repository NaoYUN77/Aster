import assert from "node:assert/strict";
import test from "node:test";
import {
  COMPACT_INSTRUCTION,
  planForkCompaction,
  renderTranscript,
  type CompactionMessage,
  type MainRequestPrefix,
} from "../src/runtime/triggers/fork-compaction.js";

function mainPrefix(messages: readonly CompactionMessage[], model = "anthropic/claude-main"): MainRequestPrefix {
  return {
    model,
    system: "You are Aster, a personal agent.",
    tools: [{ name: "read" }, { name: "exec" }],
    messages,
  };
}

const MESSAGES: readonly CompactionMessage[] = [
  { role: "user", content: "帮我盯一下 v7 触发器的 PR" },
  { role: "assistant", content: "已创建 watchers 与 relay。" },
  { role: "user", content: "顺便看下 CI" },
  { role: "assistant", content: `详细分析：${"上下文".repeat(2_000)}` },
];

/** Deterministic 1-token-per-10-chars estimator for diagnostics assertions. */
const estimate = (value: unknown): number =>
  Math.ceil((typeof value === "string" ? value : JSON.stringify(value) ?? "").length / 10);

test("same model forks: prefix bytes are preserved 100% and only an instruction is appended", () => {
  const main = mainPrefix(MESSAGES);
  const plan = planForkCompaction({
    main,
    compactionModel: "anthropic/claude-main",
    contextWindowTokens: 200_000,
    estimateTokens: estimate,
  });
  assert.equal(plan.mode, "fork_prefix");
  if (plan.mode !== "fork_prefix") return;

  // The forked request's prefix must serialize byte-identically to the main loop's request.
  assert.equal(plan.request.model, main.model);
  assert.equal(plan.request.system, main.system);
  assert.equal(plan.request.tools, main.tools);
  const prefix = plan.request.messages.slice(0, -1);
  assert.equal(prefix.length, main.messages.length);
  assert.equal(JSON.stringify(prefix), JSON.stringify(main.messages));
  assert.equal(JSON.stringify({ system: plan.request.system, tools: plan.request.tools }),
    JSON.stringify({ system: main.system, tools: main.tools }));

  const appended = plan.request.messages[plan.request.messages.length - 1];
  assert.equal(appended?.role, "user");
  assert.equal(appended?.content, COMPACT_INSTRUCTION);

  // Diagnostics: ~everything but the instruction is a cache hit.
  const d = plan.diagnostics;
  assert.equal(d.reason, "same_model");
  assert.equal(d.cacheHitTokens, d.prefixTokens);
  assert.ok(d.cacheHitRatio > 0.9, `expected >90% cache hit, got ${d.cacheHitRatio}`);
  assert.ok(d.savedPercent > 90);
});

test("a different compaction model falls back to a standalone digest request", () => {
  const main = mainPrefix(MESSAGES);
  const plan = planForkCompaction({
    main,
    compactionModel: "deepseek/deepseek-cheap",
    contextWindowTokens: 200_000,
    estimateTokens: estimate,
  });
  assert.equal(plan.mode, "standalone");
  if (plan.mode !== "standalone") return;

  assert.equal(plan.diagnostics.reason, "model_changed");
  assert.equal(plan.request.model, "deepseek/deepseek-cheap");
  assert.equal(plan.request.messages.length, 1);
  const body = plan.request.messages[0]?.content;
  assert.equal(typeof body, "string");
  assert.match(body as string, /<transcript>/);
  assert.match(body as string, /帮我盯一下 v7 触发器的 PR/);
  assert.match(body as string, /Summarize the conversation/);
  assert.equal(plan.diagnostics.cacheHitTokens, 0);
  assert.equal(plan.diagnostics.cacheHitRatio, 0);
});

test("a prefix over the window safety line degrades to standalone even for the same model", () => {
  const big: readonly CompactionMessage[] = Array.from({ length: 40 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: "x".repeat(5_000),
  }));
  const main = mainPrefix(big);
  const plan = planForkCompaction({
    main,
    compactionModel: "anthropic/claude-main",
    contextWindowTokens: 20_000,
    safetyMarginTokens: 2_000,
    estimateTokens: estimate,
  });
  assert.equal(plan.mode, "standalone");
  assert.equal(plan.diagnostics.reason, "prefix_over_window");
  assert.equal(plan.request.model, "anthropic/claude-main");
});

test("the boundary is inclusive: prefix + instruction at the safety line still forks", () => {
  const small = mainPrefix([{ role: "user", content: "hi" }]);
  const prefixTokens = estimate(small.system) + estimate(small.tools) + estimate(small.messages);
  const instructionTokens = estimate(COMPACT_INSTRUCTION);
  const plan = planForkCompaction({
    main: small,
    compactionModel: small.model,
    contextWindowTokens: prefixTokens + instructionTokens + 4_096,
    safetyMarginTokens: 4_096,
    estimateTokens: estimate,
  });
  assert.equal(plan.mode, "fork_prefix");
});

test("standalone transcript is bounded and middle-truncated", () => {
  const big: readonly CompactionMessage[] = Array.from({ length: 10 }, (_, index) => ({
    role: "user",
    content: `m${index}-` + "y".repeat(1_000),
  }));
  const rendered = renderTranscript(big, 4_000);
  assert.ok(rendered.length <= 4_100);
  assert.match(rendered, /chars elided/);
  assert.match(rendered, /m0-/);
  assert.match(rendered, /m9-/);
});
