import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { obj, num } from "@earendil-works/pi-schema";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { ApprovalService } from "../src/approvals/index.js";
import { SubagentInvalidToolsError, SubagentManager } from "../src/subagents/manager.js";
import { createSubagentExtension } from "../src/subagents/tools.js";
import { personalTools } from "../src/tools.js";

const READ_GOV = { source: { kind: "builtin" as const, extension: "test" }, trust: "trusted" as const, authz: "read" as const };
const WRITE_GOV = { source: { kind: "builtin" as const, extension: "test" }, trust: "trusted" as const, authz: "write" as const };

function harness(dir: string, extensions: ReturnType<typeof defineExtension>[], approvals?: ApprovalService) {
  const workspace = join(dir, "workspace");
  const faux = fauxProvider({ provider: "faux", models: [{ id: "m1" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const manager = new SubagentManager({
    dataDir: dir,
    workspace,
    models,
    defaultModel: { provider: "faux", modelId: "m1" },
    extensions: [CodingTools, personalTools, ...extensions],
    ...(approvals === undefined ? {} : { approvals }),
    log: () => {},
  });
  return { faux, manager, workspace };
}

/** Read-only fixture that sleeps for `ms` before answering. */
function timedProbeExt() {
  return defineExtension({
    name: "timed-probe",
    tools: [
      Object.assign(defineTool({
        name: "timed_probe",
        description: "Sleeps for ms milliseconds then answers.",
        parameters: obj({ ms: num() }),
        replay: "safe",
        execute: async ({ ms }) => {
          await new Promise((r) => setTimeout(r, ms));
          return { output: [{ type: "text", text: `slept ${ms}` }] };
        },
      }), { governance: READ_GOV }),
    ],
  });
}

test("spec01: spawn_subagents runs 4 read-only branches concurrently and aggregates every result", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-rw-parallel-"));
  const { faux, manager } = harness(dir, [timedProbeExt()]);
  try {
    // Each branch calls timed_probe(300). Serial execution would cost >= 1200ms; concurrent
    // execution should finish well under that even with harness startup overhead.
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("timed_probe", { ms: 300 })], { stopReason: "toolUse" }),
      fauxAssistantMessage("branch one done"),
      fauxAssistantMessage([fauxToolCall("timed_probe", { ms: 300 })], { stopReason: "toolUse" }),
      fauxAssistantMessage("branch two done"),
      fauxAssistantMessage([fauxToolCall("timed_probe", { ms: 300 })], { stopReason: "toolUse" }),
      fauxAssistantMessage("branch three done"),
      fauxAssistantMessage([fauxToolCall("timed_probe", { ms: 300 })], { stopReason: "toolUse" }),
      fauxAssistantMessage("branch four done"),
    ]);
    const ext = createSubagentExtension(manager);
    const batch = ext.tools!.find((t) => t.name === "spawn_subagents")!;
    const startedAt = Date.now();
    const out = await batch.execute(
      { tasks: [1, 2, 3, 4].map((n) => ({ task: `investigate topic ${n} and call timed_probe` })) },
      { conversationId: 1, taskId: 1, callId: "call-batch" } as ToolExecutionApi,
      BACKGROUND_CONTEXT,
    );
    const elapsed = Date.now() - startedAt;
    const structured = out.structuredOutput as {
      results: { status: string; summary: string }[];
      completedCount: number;
      totalCount: number;
    };
    assert.equal(structured.totalCount, 4);
    assert.equal(structured.completedCount, 4, JSON.stringify(structured.results.map((r) => r.status)));
    assert.ok(
      elapsed < 1_100,
      `4 concurrent 300ms branches took ${elapsed}ms — serialization would cost >= 1200ms of probe time alone`,
    );
    assert.ok(structured.results.every((r) => r.summary.includes("done")));
  } finally {
    await manager.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("spec01: readonly sub-agents never touch the approval service and cannot obtain write/shell tools", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-rw-noapproval-"));
  const approvals = new ApprovalService({ dbPath: ":memory:", log: () => {} });
  const { faux, manager } = harness(dir, [timedProbeExt()], approvals);
  let approvalRequests = 0;
  const original = approvals.requestApproval.bind(approvals);
  approvals.requestApproval = async (...args: Parameters<typeof original>) => {
    approvalRequests += 1;
    return original(...args);
  };
  try {
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("timed_probe", { ms: 10 })], { stopReason: "toolUse" }),
      fauxAssistantMessage("readonly research done"),
    ]);
    const outcome = await manager.spawn({ task: "research only", mode: "wait" });
    assert.equal(outcome.mode, "wait");
    assert.equal(outcome.result.status, "completed");
    assert.equal(approvalRequests, 0, "read-only sub-agent must never raise an approval request");
    assert.equal(approvals.listPending().length, 0);

    // Explicitly requesting bash/write in a readonly spawn is rejected, never silently granted.
    await assert.rejects(
      manager.spawn({ task: "sneaky", tools: ["bash"], mode: "wait" }),
      (error: unknown) => error instanceof SubagentInvalidToolsError,
    );
    await assert.rejects(
      manager.spawn({ task: "sneaky", extraTools: ["write"], mode: "wait" }),
      (error: unknown) => error instanceof SubagentInvalidToolsError,
    );
  } finally {
    approvals.close();
    await manager.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("spec01: write sub-agents serialize strictly on the single-writer lock", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-rw-writeserial-"));
  const intervals: { start: number; end: number }[] = [];
  const probeExt = defineExtension({
    name: "write-probe",
    tools: [
      Object.assign(defineTool({
        name: "write_probe",
        description: "Records its execution interval while sleeping 150ms.",
        parameters: obj({}),
        replay: "safe",
        execute: async () => {
          const start = Date.now();
          await new Promise((r) => setTimeout(r, 150));
          intervals.push({ start, end: Date.now() });
          return { output: [{ type: "text", text: "written" }] };
        },
      }), { governance: WRITE_GOV }),
    ],
  });
  const { faux, manager } = harness(dir, [probeExt]);
  try {
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("write_probe", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage("writer one done"),
      fauxAssistantMessage([fauxToolCall("write_probe", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage("writer two done"),
    ]);
    const [first, second] = await Promise.all([
      manager.spawn({ task: "write task one", kind: "write", tools: ["write_probe"], mode: "background" }),
      manager.spawn({ task: "write task two", kind: "write", tools: ["write_probe"], mode: "background" }),
    ]);
    assert.equal(first.mode, "background");
    assert.equal(second.mode, "background");
    const results = await manager.wait([first.id, second.id], { timeoutMs: 15_000 });
    assert.deepEqual(results.map((r) => r.status), ["completed", "completed"]);
    assert.equal(intervals.length, 2);
    const [a, b] = intervals[0]!.start <= intervals[1]!.start ? [intervals[0]!, intervals[1]!] : [intervals[1]!, intervals[0]!];
    assert.ok(
      b.start >= a.end,
      `write executions overlapped: first [${a.start},${a.end}], second started at ${b.start} — the single-writer lock is broken`,
    );
  } finally {
    await manager.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("spec01: spawn_subagents rejects write tasks mixed into the batch", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-rw-batchguard-"));
  const { manager } = harness(dir, []);
  try {
    const ext = createSubagentExtension(manager);
    const batch = ext.tools!.find((t) => t.name === "spawn_subagents")!;
    // The schema has no per-task kind field at all: a write branch cannot even be expressed.
    // Branches explicitly asking for write/shell tools fail validation instead of running.
    const outcome = await batch.execute(
      { tasks: [{ task: "sneaky shell", tools: ["bash"] }, { task: "sneaky write", tools: ["write"] }] },
      { conversationId: 1, taskId: 1, callId: "call-guard" } as ToolExecutionApi,
      BACKGROUND_CONTEXT,
    );
    assert.equal(outcome.isError, true, "a batch whose branches all fail to spawn is an error result");
    const structured = outcome.structuredOutput as { failures?: { task: string }[] };
    assert.equal(structured.failures?.length, 2);
  } finally {
    await manager.close();
    await rm(dir, { recursive: true, force: true });
  }
});
