import assert from "node:assert/strict";
import test from "node:test";
import { redactCapture } from "../src/evals/capture-store.js";
import { WebRequestStore } from "../src/http/store.js";
import { SseEventStore } from "../src/http/event-store.js";
import { SqliteTriggerRuleStore } from "../src/runtime/oneshot/trigger-rules.js";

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
