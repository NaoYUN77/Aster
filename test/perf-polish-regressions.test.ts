import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { extractShellWriteTargets, isSafeReadOnlyShellCommand } from "../src/approvals/policy.js";
import { EvalCaptureStore, redactCapture } from "../src/evals/capture-store.js";
import { WebRequestStore } from "../src/http/store.js";
import { SseEventStore } from "../src/http/event-store.js";
import { SqliteTriggerRuleStore } from "../src/runtime/oneshot/trigger-rules.js";
import { UsageLedger } from "../src/usage/ledger.js";
import { loadCapturesFromDir } from "../evals/import-captures.js";

// Regression coverage for the perf/polish pass: __proto__ key handling in JSON-object
// rebuilds, idempotent enqueue/claim semantics after the single-statement rewrite, and
// resolution filtering on SSE replay. Stores run on :memory: — no temp files to clean up.

test("redactCapture keeps __proto__ as an own property instead of mutating the prototype", () => {
  const args = JSON.parse('{"__proto__":{"polluted":true},"safe":"v","api_key":"k"}');
  const out = redactCapture({ verdict: "bad", toolCalls: [{ name: "x", args }] });
  const redacted = out.toolCalls![0]!.args as Record<string, unknown>;
  assert.equal(Object.prototype.hasOwnProperty.call(redacted, "__proto__"), true);
  assert.equal(({} as Record<string, unknown>).polluted, undefined, "prototype must stay clean");
  assert.equal((redacted["__proto__"] as Record<string, unknown>).polluted, true);
  assert.equal(redacted.api_key, "[REDACTED]");
  assert.equal(redacted.safe, "v");
});

test("trigger rule filters keep __proto__ as data and matchRules resolves source", () => {
  const store = new SqliteTriggerRuleStore(":memory:");
  try {
    // A "__proto__" key must survive as an ordinary own property — not a prototype write that
    // silently drops the constraint (which would widen the rule's match).
    const poisoned = JSON.parse('{"__proto__":"pwn","source":"github"}');
    const poisonedRule = store.createRule({
      name: "gh events",
      eventKind: "webhook",
      sourceFilter: poisoned,
      objectiveTemplate: "handle it",
    });
    const loaded = store.getRule(poisonedRule.ruleId)!;
    assert.equal(Object.prototype.hasOwnProperty.call(loaded.sourceFilter, "__proto__"), true);
    assert.equal(loaded.sourceFilter.source, "github");
    // The kept constraint is unmatchable through the event's prototype, so the rule stays silent.
    assert.equal(store.matchRules({ kind: "webhook", source: "github" }).length, 0);

    const rule = store.createRule({
      name: "plain",
      eventKind: "webhook",
      sourceFilter: { source: "github" },
      objectiveTemplate: "handle it",
    });
    const matched = store.matchRules({ kind: "webhook", source: "github" });
    assert.deepEqual(matched.map((r) => r.ruleId), [rule.ruleId]);
    assert.equal(store.matchRules({ kind: "webhook", source: "gitlab" }).length, 0);
    assert.equal(store.matchRules({ kind: "other" }).length, 0);

    // The in-memory index invalidates on writes: disabling removes the rule from matches.
    store.setEnabled(rule.ruleId, false);
    assert.equal(store.matchRules({ kind: "webhook", source: "github" }).length, 0);
    store.setEnabled(rule.ruleId, true);
    assert.equal(store.matchRules({ kind: "webhook", source: "github" }).length, 1);
    store.deleteRule(rule.ruleId);
    assert.equal(store.matchRules({ kind: "webhook", source: "github" }).length, 0);
  } finally {
    store.close();
  }
});

test("WebRequestStore enqueue dedupes on client_message_id and claimNext keeps FIFO order", () => {
  const store = new WebRequestStore(":memory:");
  try {
    const first = store.enqueue("client-1", "one");
    assert.equal(first.created, true);
    const dup = store.enqueue("client-1", "different text");
    assert.equal(dup.created, false);
    assert.equal(dup.row.request_id, first.row.request_id);
    assert.equal(dup.row.text, "one", "dedupe returns the original row untouched");

    const second = store.enqueue("client-2", "two");
    const third = store.enqueue("client-3", "three");

    const claimed1 = store.claimNext();
    assert.equal(claimed1?.request_id, first.row.request_id);
    assert.equal(claimed1?.status, "running");
    assert.equal(store.active()?.request_id, first.row.request_id);

    assert.equal(
      store.markDone(first.row.request_id, "done", {
        requested: { id: "m", label: "m", kind: "primary" },
        actual: { id: "m", label: "m" },
        kind: "primary",
        degraded: false,
      }),
      true,
    );
    const claimed2 = store.claimNext();
    assert.equal(claimed2?.request_id, second.row.request_id);

    // startSpecific jumps the queue without disturbing FIFO for the rest.
    const extra = store.enqueue("client-4", "four");
    const started = store.startSpecific(third.row.request_id);
    assert.equal(started?.request_id, third.row.request_id);
    assert.equal(started?.status, "running");
    assert.equal(extra.created, true);
  } finally {
    store.close();
  }
});

test("SseEventStore.after filters resolved approvals and credentials on replay", () => {
  const store = new SseEventStore(":memory:");
  try {
    const first = store.append("approval.requested", { approvalId: "ap_1", prompt: "ok?" });
    store.append("host.message", { text: "hello" });
    store.append("approval.resolved", { approvalId: "ap_1", decision: "approved" });
    store.append("credential.request", { requestId: "cr_9" });
    store.append("credential.resolved", { requestId: "cr_9", outcome: "submitted" });

    const events = store.after(0);
    // The resolved approval and credential requests must not re-notify.
    assert.deepEqual(
      events.map((event) => event.eventType),
      ["host.message", "approval.resolved", "credential.resolved"],
    );
    assert.equal(events[0]!.id > first, true);

    // A cursor before the resolution still filters the request — the table scan is whole.
    const fromFirst = store.after(first - 1);
    assert.equal(
      fromFirst.some((event) => event.eventType === "approval.requested"),
      false,
    );
  } finally {
    store.close();
  }
});

// ------------------------------------------------------------ pass-3 regressions

test("shell analysis cache hands out copies, survives eviction, and keeps identical verdicts", () => {
  const first = extractShellWriteTargets("echo x >/tmp/cached-target");
  first.push("POLLUTED");
  assert.deepEqual(
    extractShellWriteTargets("echo x >/tmp/cached-target"),
    ["/tmp/cached-target"],
    "mutating a returned array must not poison the cached analysis",
  );
  // Push the command past the 512-entry FIFO bound, then re-check both verdicts.
  for (let i = 0; i < 600; i++) {
    assert.equal(isSafeReadOnlyShellCommand(`echo unique_marker_${i}`), true);
  }
  assert.equal(isSafeReadOnlyShellCommand("echo x >/tmp/cached-target"), false);
  assert.deepEqual(extractShellWriteTargets("echo x >/tmp/cached-target"), ["/tmp/cached-target"]);
});

test("UsageLedger caches default-now summaries and invalidates them on every write", () => {
  const ledger = new UsageLedger({ dbPath: ":memory:", timezone: "UTC" });
  const input = {
    provider: "p",
    modelId: "m",
    inputTokens: 100,
    outputTokens: 10,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  } as const;
  try {
    ledger.record({ ...input, source: "main", totalTokens: 110 });
    const first = ledger.querySummary("7d");
    assert.equal(first.totals.calls, 1);
    assert.equal(ledger.querySummary("7d"), first, "the same key serves the cached response");

    ledger.record({ ...input, source: "subagent", totalTokens: 15 });
    const second = ledger.querySummary("7d");
    assert.equal(second.totals.calls, 2, "record() invalidates the cached summary");

    ledger.setDailyTokenBudget(1_000);
    assert.equal(ledger.querySummary("7d").budget.dailyTokenBudget, 1_000, "budget writes invalidate");

    ledger.resetMainContext();
    assert.equal(ledger.querySummary("7d").contextOccupancy.usedTokens, 0, "context reset invalidates");

    // An explicit `now` bypasses the cache and always sees the raw state.
    assert.equal(ledger.querySummary("7d", { now: Date.now() }).totals.calls, 2);
    ledger.record({ ...input, source: "main", totalTokens: 5 });
    assert.equal(ledger.querySummary("7d", { now: Date.now() }).totals.calls, 3);
  } finally {
    ledger.close();
  }
});

test("EvalCaptureStore writes captures.sqlite and one-shot imports the legacy .json layout", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-evalcap-sqlite-"));
  try {
    const capDir = join(dir, "eval-captures");
    await mkdir(capDir, { recursive: true });
    // One capture written by the old per-file layout, plus a corrupt stray that must be skipped.
    await writeFile(
      join(capDir, "cap_legacy01.json"),
      `${JSON.stringify({ id: "cap_legacy01", verdict: "bad", capturedAt: "2026-01-01T00:00:00.000Z", note: "from the json era" })}\n`,
    );
    await writeFile(join(capDir, "corrupt.json"), "{not json");

    const store = new EvalCaptureStore(dir);
    const fresh = await store.save({ verdict: "good", note: "fresh" });
    assert.ok(existsSync(join(capDir, "captures.sqlite")), "captures land in the sqlite file");
    assert.deepEqual(
      (await store.list()).map((r) => r.id),
      [fresh.id, "cap_legacy01"],
      "newest first, legacy capture imported once",
    );
    assert.equal((await store.get("cap_legacy01"))?.note, "from the json era");
    store.close();

    const reopened = new EvalCaptureStore(dir);
    assert.equal((await reopened.list()).length, 2, "sqlite rows persist across reopen");
    assert.equal(await reopened.remove("cap_legacy01"), true);
    assert.equal((await reopened.list()).length, 1);
    reopened.close();

    // The --from-dir importer sees sqlite rows and the loose legacy file, deduped by id.
    const imported = await loadCapturesFromDir(capDir);
    assert.deepEqual(
      imported.map((r) => r.id).sort(),
      [fresh.id, "cap_legacy01"].sort(),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the trace seam never loads OTel/Langfuse statically and no-ops until a runtime registers", async () => {
  const hookSrc = await readFile(new URL("../src/trace-hook.ts", import.meta.url), "utf8");
  assert.equal(
    /^import\s+(?!type\b).*from\s+["']@(opentelemetry|langfuse)/m.test(hookSrc),
    false,
    "trace-hook.ts must not statically import the OTel/Langfuse SDK",
  );
  for (const file of ["agent.ts", "tools.ts", "loop-guard.ts"]) {
    const src = await readFile(new URL(`../src/${file}`, import.meta.url), "utf8");
    assert.equal(/from\s+["']\.\/trace\.js["']/.test(src), false, `${file} must use ./trace-hook.js`);
  }
  const mainSrc = await readFile(new URL("../src/main.ts", import.meta.url), "utf8");
  assert.equal(/import\s*\{[^}]*startTrace/.test(mainSrc), false, "main.ts must not statically import startTrace");
  assert.ok(mainSrc.includes('await import("./trace.js")'), "main.ts lazy-loads trace.js only when enabled");

  const runWebSrc = await readFile(new URL("../src/http/run-web.ts", import.meta.url), "utf8");
  assert.equal(
    /^import\s+(?!type\b)[^;]*from\s+["']\.\.\/connectors\//m.test(runWebSrc),
    false,
    "run-web.ts must not statically import the connector stack",
  );
  assert.ok(
    runWebSrc.includes('await import("../connectors/index.js")'),
    "run-web.ts lazy-loads connectors only when enabled",
  );

  const hook = await import("../src/trace-hook.js");
  assert.equal(hook.beginRequest({ conversationId: 4242 }), undefined, "no runtime -> no-op");
  const calls: string[] = [];
  hook.setActiveTraceRuntime({
    beginRequest: () => {
      calls.push("begin");
      return undefined;
    },
    requestFor: () => undefined,
    recordGeneration: () => calls.push("gen"),
    beginToolExecution: () => undefined,
    recordLoopGuard: () => calls.push("guard"),
    close: async () => {},
  });
  hook.beginRequest({ conversationId: 4242 });
  assert.deepEqual(calls, ["begin"], "an installed runtime receives the dispatch");
  hook.setActiveTraceRuntime(undefined);
  assert.equal(hook.beginRequest({ conversationId: 4242 }), undefined, "uninstalled -> no-op again");
});
