// Stale tool-result pruning acceptance: oversized tool outputs of older user turns fold into a
// deterministic placeholder through one batched context-edit write.
//
// The newest two user turns are fully protected, results under the size floor are never touched,
// folding waits for the batch bound so the request prefix stays stable between folds, a second
// prepare folds nothing twice, and durable history keeps the original bytes — the fold only
// changes what the model reads.
//
// The fixture mirrors the raw style of test/memory-integration.test.ts: a real Harness with the
// composition root attached and turns appended by hand, so each test controls exactly which
// results are stale.

import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
  Harness,
  type Conversation,
  type EntryId,
  type EntryRecord,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createToolRegistry } from "../src/tools.js";
import { MEMORY_BUDGET_DEFAULTS } from "../src/memory/contracts.js";
import { measureRequest } from "../src/memory/context.js";
import {
  createMemoryIntegration,
  type MemoryIntegration,
  type MemoryLogEvent,
} from "../src/memory/integration.js";
import { planToolResultPruning, TOOL_PRUNE_ENTRY_KIND } from "../src/memory/pruning.js";

const context = BACKGROUND_CONTEXT;
const INSTRUCTIONS = "SYSTEM RULES: be concise.";

type Fixture = {
  readonly directory: string;
  readonly integration: MemoryIntegration;
  readonly logs: MemoryLogEvent[];
  harness: Harness;
  root: Conversation;
};

async function openFixture(name: string): Promise<Fixture> {
  const directory = await mkdtemp(join(tmpdir(), name));
  const database = join(directory, "agent.sqlite");
  const workspace = join(directory, "workspace");
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, "MEMORY.md"), "", { flag: "a" });
  const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 128_000 }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const logs: MemoryLogEvent[] = [];
  const integration = createMemoryIntegration({
    root: directory,
    instructions: INSTRUCTIONS,
    model: { provider: "faux", modelId: "faux-1" },
    contextWindow: 128_000,
    budget: MEMORY_BUDGET_DEFAULTS,
    reserveTokens: 16_384,
    timezone: "UTC",
    log: (event) => logs.push(event),
  });
  const registry = createToolRegistry();
  for (const extension of integration.extensions()) registry.install(extension);
  const harness = await Harness.open(await openNodeSqliteStorage(database), {
    models,
    registry,
    settings: { compaction: integration.compactionSettings() },
  }, context);
  const root = await harness.root(context);
  await root.configure({
    model: { provider: "faux", modelId: "faux-1" },
    cwd: workspace,
    instructions: INSTRUCTIONS,
  }, context);
  integration.attach(harness, root);
  harness.resume();
  return { directory, integration, logs, harness, root };
}

async function dispose(fixture: Fixture): Promise<void> {
  fixture.integration.close();
  await fixture.harness.close(context).catch(() => {});
  await rm(fixture.directory, { recursive: true, force: true }).catch(() => {});
}

/**
 * One user turn appended by hand: the input, an assistant tool call, and the tool's result of
 * `resultChars` bytes. Returns the result entry's id.
 */
async function appendTurn(fixture: Fixture, turn: number, resultChars: number): Promise<EntryId> {
  const callId = `call-${turn}`;
  return fixture.harness.commit(async (tx) => {
    await tx.appendEntry(fixture.root.id, {
      kind: "pi.user",
      model: [{ role: "user", content: [{ type: "text", text: `question ${turn}` }], timestamp: turn * 1_000 }],
    });
    await tx.appendEntry(fixture.root.id, {
      kind: "pi.assistant",
      model: [fauxAssistantMessage(
        fauxToolCall("shell", { command: `cmd-${turn}` }, { id: callId }),
        { stopReason: "toolUse", timestamp: turn * 1_000 + 1 },
      )],
    });
    return (await tx.appendEntry(fixture.root.id, {
      kind: "pi.tool-result",
      model: [{
        role: "toolResult",
        toolCallId: callId,
        toolName: "shell",
        content: [{ type: "text", text: "x".repeat(resultChars) }],
        isError: false,
        timestamp: turn * 1_000 + 2,
      }],
    })).id;
  }, context);
}

/** One `prepare` exactly as the request path runs it — pruning lives inside it. */
async function prepare(fixture: Fixture, requestId: string): Promise<void> {
  await fixture.integration.prepareRequest({ requestId, text: "next question" }, context);
}

function textOf(message: Message): string {
  if (typeof message.content === "string") return message.content;
  return message.content.reduce<string>((sum, part) => sum + (part.type === "text" ? part.text : ""), "");
}

function contributionOf(view: { readonly entries: readonly EntryRecord[]; readonly contributions: readonly (readonly Message[])[] }, entryId: EntryId): readonly Message[] {
  const index = view.entries.findIndex((entry) => entry.id === entryId);
  assert.ok(index >= 0, `entry ${entryId} must be in the view`);
  return view.contributions[index]!;
}

function pruneEntries(view: { entries: readonly EntryRecord[] }): EntryRecord[] {
  return view.entries.filter((entry) => entry.kind === TOOL_PRUNE_ENTRY_KIND);
}

/**
 * The call/result protocol: every toolCall an assistant message offers must be answered by a
 * toolResult with the same id, directly after it.
 */
function assertPairing(messages: readonly Message[]): void {
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.role !== "assistant") continue;
    const calls = message.content.filter((part) => part.type === "toolCall");
    if (calls.length === 0) continue;
    const answered = new Set<string>();
    for (let next = index + 1; next < messages.length && messages[next]!.role === "toolResult"; next += 1) {
      const result = messages[next]!;
      if (result.role === "toolResult") answered.add(result.toolCallId);
    }
    for (const call of calls) {
      if (call.type === "toolCall") assert.ok(answered.has(call.id), `tool call ${call.id} lost its result`);
    }
  }
}

// The newest two user turns are protected: their results stay verbatim even when huge.
test("tool results inside the newest two user turns are never folded", async () => {
  const fixture = await openFixture("mem-prune-recent-");
  try {
    const big = 12 * 1024;
    const first = await appendTurn(fixture, 1, big);
    const second = await appendTurn(fixture, 2, big);
    await prepare(fixture, "req-1");
    const view = await fixture.root.context(context);
    for (const id of [first, second]) {
      const contribution = contributionOf(view, id);
      assert.equal(contribution.length, 1);
      assert.equal(textOf(contribution[0]!).length, big, "the newest two turns keep the full output");
    }
    assert.equal(pruneEntries(view).length, 0);
    assert.ok(!fixture.logs.some((event) => event.event === "memory.prune"));
  } finally {
    await dispose(fixture);
  }
});

// Two stale 8Ki results cross the 12Ki batch bound: both fold in one write, their identity is
// preserved, the pairing stays legal, and the fold is logged.
test("stale oversized results fold in one batch and keep the call/result pairing", async () => {
  const fixture = await openFixture("mem-prune-batch-");
  try {
    const stale1 = await appendTurn(fixture, 1, 8_000);
    const stale2 = await appendTurn(fixture, 2, 8_000);
    const recent1 = await appendTurn(fixture, 3, 8_000);
    const recent2 = await appendTurn(fixture, 4, 8_000);
    await prepare(fixture, "req-1");
    const view = await fixture.root.context(context);
    for (const [id, callId] of [[stale1, "call-1"], [stale2, "call-2"]] as const) {
      const contribution = contributionOf(view, id);
      assert.equal(contribution.length, 1);
      const message = contribution[0]!;
      assert.equal(message.role, "toolResult");
      if (message.role !== "toolResult") assert.fail("unreachable");
      assert.equal(message.toolCallId, callId);
      assert.equal(message.toolName, "shell");
      assert.equal(message.isError, false);
      assert.match(textOf(message), /^\[Pruned stale tool output \(shell, 8000 chars\)\./);
    }
    for (const id of [recent1, recent2]) {
      assert.equal(textOf(contributionOf(view, id)[0]!).length, 8_000, "the newest two turns stay verbatim");
    }
    assertPairing(view.messages);
    const prunes = pruneEntries(view);
    assert.equal(prunes.length, 1, "one batched fold write");
    assert.equal(prunes[0]!.model, undefined, "the fold write adds no model content");
    const logged = fixture.logs.filter((event) => event.event === "memory.prune");
    assert.equal(logged.length, 1);
    assert.equal(logged[0]!.prunedCount, 2);
    assert.ok(logged[0]!.savedChars! > 15_000, `savedChars ${logged[0]!.savedChars}`);
    assert.ok(logged[0]!.savedTokensEst! > 3_000, `savedTokensEst ${logged[0]!.savedTokensEst}`);
    // The durable entry keeps the original bytes — folding only changes what the model reads.
    const stored = await fixture.harness.commit(async (tx) => tx.entry(stale1), context);
    assert.ok(stored !== undefined);
    assert.equal(textOf(stored.model?.[0] as Message).length, 8_000, "durable history is untouched");
  } finally {
    await dispose(fixture);
  }
});

// The batch bound gates folding: 8Ki of candidates stays put until a later turn pushes enough
// stale output over the bound, and a result under the size floor never folds.
test("small results stay verbatim and folding waits for the batch bound", async () => {
  const fixture = await openFixture("mem-prune-gate-");
  try {
    const small = await appendTurn(fixture, 1, 3_000);
    const mid1 = await appendTurn(fixture, 2, 8_000);
    const mid2 = await appendTurn(fixture, 3, 8_000);
    const mid3 = await appendTurn(fixture, 4, 8_000);
    await prepare(fixture, "req-1");
    let view = await fixture.root.context(context);
    assert.equal(pruneEntries(view).length, 0, "8Ki of stale candidates is under the 12Ki batch bound");
    assert.equal(textOf(contributionOf(view, mid1)[0]!).length, 8_000);
    // One more turn pushes mid2 into the stale window: 16Ki of candidates fold in one batch.
    const late = await appendTurn(fixture, 5, 8_000);
    await prepare(fixture, "req-2");
    view = await fixture.root.context(context);
    assert.equal(pruneEntries(view).length, 1);
    assert.equal(textOf(contributionOf(view, small)[0]!).length, 3_000, "under the size floor it stays verbatim");
    assert.match(textOf(contributionOf(view, mid1)[0]!), /Pruned stale tool output/);
    assert.match(textOf(contributionOf(view, mid2)[0]!), /Pruned stale tool output/);
    assert.equal(textOf(contributionOf(view, mid3)[0]!).length, 8_000, "now inside the protected window");
    assert.equal(textOf(contributionOf(view, late)[0]!).length, 8_000);
  } finally {
    await dispose(fixture);
  }
});

// Folding measurably shrinks the request: two 8Ki outputs become two ~110-char stubs.
test("folding measurably shrinks the request the model reads", async () => {
  const fixture = await openFixture("mem-prune-tokens-");
  try {
    for (let turn = 1; turn <= 4; turn += 1) await appendTurn(fixture, turn, 8_000);
    const before = measureRequest((await fixture.root.context(context)).messages);
    await prepare(fixture, "req-1");
    const after = measureRequest((await fixture.root.context(context)).messages);
    assert.ok(before - after >= 3_000, `expected a multi-Ki token drop, got ${before} -> ${after}`);
  } finally {
    await dispose(fixture);
  }
});

// Idempotency: a second prepare over the folded view finds only small stubs — no second write,
// no second log line, and the pure plan agrees there is nothing left.
test("a second prepare folds nothing twice", async () => {
  const fixture = await openFixture("mem-prune-idem-");
  try {
    for (let turn = 1; turn <= 4; turn += 1) await appendTurn(fixture, turn, 8_000);
    await prepare(fixture, "req-1");
    await prepare(fixture, "req-2");
    const view = await fixture.root.context(context);
    assert.equal(pruneEntries(view).length, 1, "one fold write total");
    assert.equal(fixture.logs.filter((event) => event.event === "memory.prune").length, 1);
    assert.equal(planToolResultPruning(view), undefined, "the stubs are below the candidate floor");
  } finally {
    await dispose(fixture);
  }
});
