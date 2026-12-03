import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, defineTool, Harness, MemoryStorage, ToolResultEntry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  ApprovalService,
  bindDurableApprovals,
  createDurableApprovalGateExtension,
} from "../src/approvals/index.js";
import { createToolRegistry } from "../src/tools.js";

const context = BACKGROUND_CONTEXT;

function modelFixture() {
  const faux = fauxProvider({ provider: "faux" });
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models };
}

function sensitiveMcpWriteTool(onExecute: () => void) {
  return Object.assign(defineTool({
    name: "mcp__crm__delete_record",
    description: "Delete a CRM record (sensitive external write).",
    parameters: Type.Object({ id: Type.String() }, { additionalProperties: false }),
    execute: async (args) => {
      onExecute();
      return { output: [{ type: "text", text: `deleted ${args.id}` }] };
    },
  }), {
    governance: {
      source: { kind: "mcp" as const, server: "crm" },
      trust: "untrusted" as const,
      authz: "write" as const,
    },
  });
}

async function waitForPending(service: ApprovalService, count = 1, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (service.listPending().length < count) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${count} pending approvals (have ${service.listPending().length})`);
    }
    await delay(20);
  }
}

test("durable approval gate parks a sensitive tool across a full Harness + ApprovalService restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-durable-approval-restart-"));
  const agentDb = join(dir, "agent.sqlite");
  const approvalsDb = join(dir, "approvals.sqlite");
  let executions = 0;

  let harness1: Awaited<ReturnType<typeof Harness.open>> | undefined;
  let harness2: Awaited<ReturnType<typeof Harness.open>> | undefined;
  let approvals1: ApprovalService | undefined;
  let approvals2: ApprovalService | undefined;

  try {
    // Phase 1: open Harness + ApprovalService, submit a turn that invokes a sensitive tool.
    const { faux: faux1, models: models1 } = modelFixture();
    faux1.setResponses([
      fauxAssistantMessage(fauxToolCall("mcp__crm__delete_record", { id: "rec-42" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Record rec-42 deleted."),
    ]);

    approvals1 = new ApprovalService({ dbPath: approvalsDb, log: () => {} });
    const registry1 = createToolRegistry([
      defineExtension({ name: "mcp-server-crm", tools: [sensitiveMcpWriteTool(() => { executions += 1; })] }),
    ], { log: () => {} });
    registry1.setMcpAvailability("crm", "available");
    registry1.install(createDurableApprovalGateExtension({
      approvals: approvals1,
      registry: registry1,
      resolveWriteBoundary: () => dir,
      log: () => {},
    }));

    const storage1 = await openNodeSqliteStorage(agentDb);
    harness1 = await Harness.open(storage1, { models: models1, registry: registry1 }, context);
    await bindDurableApprovals(approvals1, harness1, context);
    const root1 = await harness1.root(context, {
      agent: { model: { provider: "faux", modelId: "faux-1" }, cwd: dir },
    });
    harness1.resume();
    const submission1 = await root1.submit({
      type: "input",
      content: "Delete rec-42",
      requestId: "req-durable-1",
    }, context);

    await waitForPending(approvals1, 1);
    const [pendingBeforeRestart] = approvals1.listPending();
    assert.ok(pendingBeforeRestart);
    assert.equal(pendingBeforeRestart.toolName, "mcp__crm__delete_record");
    assert.equal(executions, 0, "sensitive tool must not execute before approval");

    // Simulate process shutdown while the approval is still pending.
    await harness1.close(context);
    harness1 = undefined;
    approvals1.close();
    approvals1 = undefined;

    // Phase 2: reopen ApprovalService + Harness from the same SQLite files.
    approvals2 = new ApprovalService({ dbPath: approvalsDb, log: () => {} });
    assert.equal(approvals2.listPending().length, 1, "durable pending approval survives restart");
    assert.equal(approvals2.listPending()[0]!.id, pendingBeforeRestart.id);

    const { faux: faux2, models: models2 } = modelFixture();
    faux2.setResponses([fauxAssistantMessage("Record rec-42 deleted after restart.")]);
    const registry2 = createToolRegistry([
      defineExtension({ name: "mcp-server-crm", tools: [sensitiveMcpWriteTool(() => { executions += 1; })] }),
    ], { log: () => {} });
    registry2.setMcpAvailability("crm", "available");
    registry2.install(createDurableApprovalGateExtension({
      approvals: approvals2,
      registry: registry2,
      resolveWriteBoundary: () => dir,
      log: () => {},
    }));

    const storage2 = await openNodeSqliteStorage(agentDb);
    harness2 = await Harness.open(storage2, { models: models2, registry: registry2 }, context);
    await bindDurableApprovals(approvals2, harness2, context);
    harness2.resume();

    // Still not executed until owner approves.
    await delay(80);
    assert.equal(executions, 0);
    assert.equal(approvals2.listPending().length, 1);

    const resolved = approvals2.resolve(pendingBeforeRestart.id, { decision: "approve_once" });
    assert.equal(resolved.ok, true);

    const reacquired = await harness2.submission(submission1.id, context);
    assert.ok(reacquired);
    const settled = await reacquired.wait(context);
    assert.equal(settled.status, "done");
    assert.equal(executions, 1, "tool executes exactly once after owner approval");
    assert.equal(approvals2.listPending().length, 0);
  } finally {
    await harness1?.close(context).catch(() => {});
    await harness2?.close(context).catch(() => {});
    approvals1?.close();
    approvals2?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("durable approval gate blocks execution when owner denies and passes reason to model", async () => {
  let executions = 0;
  const { faux, models } = modelFixture();
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("mcp__crm__delete_record", { id: "rec-99" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Understood, I did not delete rec-99."),
  ]);

  const approvals = new ApprovalService({ dbPath: ":memory:", log: () => {} });
  const registry = createToolRegistry([
    defineExtension({ name: "mcp-server-crm", tools: [sensitiveMcpWriteTool(() => { executions += 1; })] }),
  ], { log: () => {} });
  registry.setMcpAvailability("crm", "available");
  registry.install(createDurableApprovalGateExtension({
    approvals,
    registry,
    resolveWriteBoundary: () => tmpdir(),
    log: () => {},
  }));

  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  try {
    await bindDurableApprovals(approvals, harness, context);
    const root = await harness.root(context, {
      agent: { model: { provider: "faux", modelId: "faux-1" } },
    });
    harness.resume();
    const submission = await root.submit({
      type: "input",
      content: "Delete rec-99",
      requestId: "req-durable-deny",
    }, context);

    await waitForPending(approvals, 1);
    const [pending] = approvals.listPending();
    assert.ok(pending);
    const outcome = approvals.resolve(pending.id, { decision: "deny", reason: "太危险，保留记录" });
    assert.equal(outcome.ok, true);

    const settled = await submission.wait(context);
    assert.equal(settled.status, "done");
    assert.equal(executions, 0);

    const page = await root.entries({ order: "ascending" }, 50, undefined, context);
    const toolResult = page.items.find((entry) => ToolResultEntry.is(entry));
    assert.ok(toolResult);
    assert.match(JSON.stringify(toolResult.model), /太危险，保留记录/);
  } finally {
    await harness.close(context);
    approvals.close();
  }
});

test("durable approval gate auto-expires when the sleep deadline elapses", async () => {
  let executions = 0;
  const { faux, models } = modelFixture();
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("mcp__crm__delete_record", { id: "rec-timeout" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Approval timed out."),
  ]);

  const approvals = new ApprovalService({ dbPath: ":memory:", defaultTimeoutMs: 120, log: () => {} });
  const registry = createToolRegistry([
    defineExtension({ name: "mcp-server-crm", tools: [sensitiveMcpWriteTool(() => { executions += 1; })] }),
  ], { log: () => {} });
  registry.setMcpAvailability("crm", "available");
  registry.install(createDurableApprovalGateExtension({
    approvals,
    registry,
    resolveWriteBoundary: () => tmpdir(),
    log: () => {},
  }));

  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  try {
    await bindDurableApprovals(approvals, harness, context);
    const root = await harness.root(context, {
      agent: { model: { provider: "faux", modelId: "faux-1" } },
    });
    harness.resume();
    const submission = await root.submit({
      type: "input",
      content: "Delete rec-timeout",
      requestId: "req-durable-timeout",
    }, context);

    await waitForPending(approvals, 1);
    const [pending] = approvals.listPending();
    assert.ok(pending);

    const settled = await submission.wait(context);
    assert.equal(settled.status, "done");
    assert.equal(executions, 0);
    assert.equal(approvals.listPending().length, 0);
    assert.equal(approvals.get(pending.id)?.status, "expired");
  } finally {
    await harness.close(context);
    approvals.close();
  }
});

test("Conversation.abort settles a parked durable approval as aborted", async () => {
  let executions = 0;
  const { faux, models } = modelFixture();
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("mcp__crm__delete_record", { id: "rec-abort" }), { stopReason: "toolUse" }),
  ]);

  const approvals = new ApprovalService({ dbPath: ":memory:", log: () => {} });
  const registry = createToolRegistry([
    defineExtension({ name: "mcp-server-crm", tools: [sensitiveMcpWriteTool(() => { executions += 1; })] }),
  ], { log: () => {} });
  registry.setMcpAvailability("crm", "available");
  registry.install(createDurableApprovalGateExtension({
    approvals,
    registry,
    resolveWriteBoundary: () => tmpdir(),
    log: () => {},
  }));

  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  try {
    await bindDurableApprovals(approvals, harness, context);
    const root = await harness.root(context, {
      agent: { model: { provider: "faux", modelId: "faux-1" } },
    });
    harness.resume();
    const submission = await root.submit({
      type: "input",
      content: "Delete rec-abort",
      requestId: "req-durable-abort",
    }, context);

    await waitForPending(approvals, 1);
    const [pending] = approvals.listPending();
    assert.ok(pending);

    await root.abort(context);
    const settled = await submission.wait(context);
    assert.equal(settled.status, "unanswered");
    assert.equal(executions, 0);
    assert.equal(approvals.listPending().length, 0);
    assert.equal(approvals.get(pending.id)?.status, "aborted");
  } finally {
    await harness.close(context);
    approvals.close();
  }
});

test("parallel tool execution parks every sensitive call of one round on its own durable approval", async () => {
  let executions = 0;
  const { faux, models } = modelFixture();
  // One assistant round carrying two sensitive calls: under parallel execution both reach the
  // gate at once, so both must queue as durable pending rows instead of serializing or racing.
  faux.setResponses([
    fauxAssistantMessage([
      fauxToolCall("mcp__crm__delete_record", { id: "rec-a" }, { id: "call-a" }),
      fauxToolCall("mcp__crm__delete_record", { id: "rec-b" }, { id: "call-b" }),
    ], { stopReason: "toolUse" }),
    fauxAssistantMessage("Both records deleted."),
  ]);

  const approvals = new ApprovalService({ dbPath: ":memory:", log: () => {} });
  const registry = createToolRegistry([
    defineExtension({ name: "mcp-server-crm", tools: [sensitiveMcpWriteTool(() => { executions += 1; })] }),
  ], { log: () => {} });
  registry.setMcpAvailability("crm", "available");
  registry.install(createDurableApprovalGateExtension({
    approvals,
    registry,
    resolveWriteBoundary: () => tmpdir(),
    log: () => {},
  }));

  const harness = await Harness.open(new MemoryStorage(), {
    models, registry, settings: { toolExecution: "parallel" },
  }, context);
  try {
    await bindDurableApprovals(approvals, harness, context);
    const root = await harness.root(context, {
      agent: { model: { provider: "faux", modelId: "faux-1" } },
    });
    harness.resume();
    const submission = await root.submit({
      type: "input",
      content: "Delete rec-a and rec-b",
      requestId: "req-durable-parallel",
    }, context);

    await waitForPending(approvals, 2);
    const pending = approvals.listPending();
    assert.equal(pending.length, 2, "each parallel sensitive call parked its own approval");
    assert.equal(executions, 0, "nothing executes before an owner decision");

    for (const row of pending) {
      assert.equal(approvals.resolve(row.id, { decision: "approve_once" }).ok, true);
    }
    const settled = await submission.wait(context);
    assert.equal(settled.status, "done");
    assert.equal(executions, 2, "both approved calls executed exactly once");
    assert.equal(approvals.listPending().length, 0);

    const page = await root.entries({ order: "ascending" }, 50, undefined, context);
    const results = page.items.filter((entry) => ToolResultEntry.is(entry));
    assert.equal(results.length, 2, "the round keeps one result entry per call");
  } finally {
    await harness.close(context);
    approvals.close();
  }
});
