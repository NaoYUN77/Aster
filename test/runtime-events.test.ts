import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { RuntimeError } from "../src/runtime/contracts.js";
import { EventRouter, inQuietHours, routeEvent, type RouteRule } from "../src/runtime/event-router.js";
import { SqliteRuntimeEventStore } from "../src/runtime/events-store.js";

const T0 = 1_800_000_000_000;

function withStore(run: (store: SqliteRuntimeEventStore) => void): void {
  const store = new SqliteRuntimeEventStore(":memory:");
  try {
    run(store);
  } finally {
    store.close();
  }
}

function codeOf(error: unknown): string | undefined {
  return error instanceof RuntimeError ? error.code : undefined;
}

function enqueueInput(overrides: Partial<Parameters<SqliteRuntimeEventStore["enqueue"]>[0]> = {}) {
  return {
    kind: "poll.feed" as const,
    source: "watcher:feed-1",
    dedupeKey: "feed-1:entry-1",
    priority: 2 as const,
    payload: { title: "entry" },
    decision: { action: "worker_direct" as const, ruleId: "r-feed", reason: "feed rule" },
    now: T0,
    ...overrides,
  };
}

test("schema matches the runtime DDL: every column and index", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aster-runtime-"));
  const path = join(directory, "runtime.sqlite");
  try {
    const store = new SqliteRuntimeEventStore(path);
    store.close();
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
        .map((row) => row.name)
        .filter((name) => !name.startsWith("sqlite_"));
      assert.deepEqual(tables, ["runtime_events"]);
      const columns = (db.prepare("PRAGMA table_info(runtime_events)").all() as { name: string }[])
        .map((row) => row.name);
      assert.deepEqual(columns, [
        "event_id", "kind", "source", "dedupe_key", "priority", "payload_json", "route_target",
        "status", "lease_owner", "lease_until", "fencing_token", "attempts", "max_attempts",
        "not_before", "last_error", "created_at", "updated_at",
      ]);
      const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL").all() as { name: string }[])
        .map((row) => row.name)
        .sort();
      assert.deepEqual(indexes, ["runtime_events_claimable", "runtime_events_lease_expiry"]);
    } finally {
      db.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("enqueue dedupes on dedupe_key: a second insert returns the same row untouched", () => {
  withStore((store) => {
    const first = store.enqueue(enqueueInput());
    assert.equal(first.inserted, true);
    assert.equal(first.event.status, "queued");
    assert.equal(first.event.routeTarget, "worker_direct");

    const again = store.enqueue(enqueueInput({ payload: { title: "mutated" } }));
    assert.equal(again.inserted, false);
    assert.equal(again.event.eventId, first.event.eventId);
    assert.deepEqual(again.event.payload, { title: "entry" });
    assert.equal(store.listEvents().length, 1);
  });
});

test("a drop decision persists a dropped row for audit and it is never claimable", () => {
  withStore((store) => {
    const dropped = store.enqueue(enqueueInput({
      decision: { action: "drop", ruleId: "r-noise", reason: "noise" },
    }));
    assert.equal(dropped.event.status, "dropped");
    assert.equal(dropped.event.routeTarget, "drop");
    assert.equal(store.claimNext({ routeTarget: "worker_direct", workerId: "w1", leaseMs: 1_000, now: T0 }), undefined);
    assert.equal(store.stats().dropped, 1);
    // The dedupe key still suppresses an identical re-delivery.
    assert.equal(store.enqueue(enqueueInput({
      decision: { action: "drop", ruleId: "r-noise", reason: "noise" },
    })).inserted, false);
  });
});

test("claimNext honours priority order, not_before and the route target", () => {
  withStore((store) => {
    store.enqueue(enqueueInput({ dedupeKey: "p2", priority: 2 }));
    store.enqueue(enqueueInput({ dedupeKey: "p0", priority: 0 }));
    store.enqueue(enqueueInput({ dedupeKey: "p1", priority: 1 }));
    store.enqueue(enqueueInput({ dedupeKey: "future", priority: 0, notBefore: T0 + 60_000 }));
    store.enqueue(enqueueInput({
      dedupeKey: "other-sink",
      priority: 0,
      decision: { action: "main_inbox", ruleId: null, reason: "inbox" },
    }));

    const claim = (now: number) => store.claimNext({ routeTarget: "worker_direct", workerId: "w", leaseMs: 30_000, now });
    assert.equal(claim(T0)?.dedupeKey, "p0");
    assert.equal(claim(T0)?.dedupeKey, "p1");
    assert.equal(claim(T0)?.dedupeKey, "p2");
    assert.equal(claim(T0), undefined);
    assert.equal(claim(T0 + 60_001)?.dedupeKey, "future");
    // The main_inbox row is untouched and still waiting on its own sink.
    assert.equal(store.claimNext({ routeTarget: "main_inbox", workerId: "w", leaseMs: 30_000, now: T0 + 60_001 })?.dedupeKey, "other-sink");
  });
});

test("an expired lease is taken over by another worker with a bumped fencing token", () => {
  withStore((store) => {
    store.enqueue(enqueueInput());
    const first = store.claimNext({ routeTarget: "worker_direct", workerId: "run-a", leaseMs: 1_000, now: T0 });
    assert.ok(first);
    assert.equal(first.fencingToken, 1);
    assert.equal(first.attempts, 1);
    assert.equal(first.leaseOwner, "run-a");

    // Still leased: nobody else may claim it.
    const blocked = store.claimNext({ routeTarget: "worker_direct", workerId: "run-b", leaseMs: 1_000, now: T0 + 500 });
    assert.equal(blocked, undefined);

    // run-a crashed; its lease lapses and run-b inherits the very same event_id.
    const takeover = store.claimNext({ routeTarget: "worker_direct", workerId: "run-b", leaseMs: 1_000, now: T0 + 1_001 });
    assert.ok(takeover);
    assert.equal(takeover.eventId, first.eventId);
    assert.equal(takeover.leaseOwner, "run-b");
    assert.equal(takeover.fencingToken, 2);
    assert.equal(takeover.attempts, 2);
  });
});

test("fencing token intercepts every write a zombie worker attempts", () => {
  withStore((store) => {
    store.enqueue(enqueueInput());
    const first = store.claimNext({ routeTarget: "worker_direct", workerId: "run-a", leaseMs: 1_000, now: T0 });
    assert.ok(first);
    const second = store.claimNext({ routeTarget: "worker_direct", workerId: "run-b", leaseMs: 5_000, now: T0 + 1_001 });
    assert.ok(second);

    // The zombie run-a's stale token is refused on every lifecycle write.
    assert.throws(() => store.complete(first.eventId, first.fencingToken, T0 + 1_100), (e) => codeOf(e) === "FENCING_TOKEN_STALE");
    assert.throws(() => store.renewLease(first.eventId, "run-a", first.fencingToken, 1_000, T0 + 1_100), (e) => codeOf(e) === "FENCING_TOKEN_STALE");
    assert.throws(() => store.fail(first.eventId, first.fencingToken, "boom", {}, T0 + 1_100), (e) => codeOf(e) === "FENCING_TOKEN_STALE");

    // The live holder renews and completes normally.
    const renewed = store.renewLease(second.eventId, "run-b", second.fencingToken, 9_000, T0 + 1_200);
    assert.equal(renewed.leaseUntil, T0 + 1_200 + 9_000);
    const done = store.complete(second.eventId, second.fencingToken, T0 + 1_300);
    assert.equal(done.status, "completed");
    assert.equal(done.leaseOwner, null);
    // A second complete from the same finished worker is a state conflict, not corruption.
    assert.throws(() => store.complete(second.eventId, second.fencingToken, T0 + 1_400), (e) => codeOf(e) === "EVENT_STATE_CONFLICT");
  });
});

test("fail requeues behind a retry delay and dead-letters once attempts are spent", () => {
  withStore((store) => {
    store.enqueue(enqueueInput({ maxAttempts: 2 }));
    const claim = (now: number) => store.claimNext({ routeTarget: "worker_direct", workerId: "w", leaseMs: 60_000, now });

    const first = claim(T0);
    assert.ok(first);
    const requeued = store.fail(first.eventId, first.fencingToken, "FETCH_FAILED", { retryDelayMs: 5_000 }, T0);
    assert.equal(requeued.status, "queued");
    assert.equal(requeued.notBefore, T0 + 5_000);
    assert.equal(requeued.lastError, "FETCH_FAILED");
    assert.equal(claim(T0 + 4_999), undefined);

    const second = claim(T0 + 5_000);
    assert.ok(second);
    assert.equal(second.attempts, 2);
    // attempts == max_attempts: the next fail sends it to dead_letter outright.
    const dead = store.fail(second.eventId, second.fencingToken, "FETCH_FAILED", {}, T0 + 5_100);
    assert.equal(dead.status, "dead_letter");
    assert.equal(store.stats().dead_letter, 1);
  });
});

test("claimNext dead-letters an orphaned event that already spent all attempts", () => {
  withStore((store) => {
    store.enqueue(enqueueInput({ maxAttempts: 1 }));
    const only = store.claimNext({ routeTarget: "worker_direct", workerId: "run-a", leaseMs: 500, now: T0 });
    assert.ok(only);
    // run-a never came back; the orphan is not claimable again — it goes to dead_letter.
    assert.equal(store.claimNext({ routeTarget: "worker_direct", workerId: "run-b", leaseMs: 500, now: T0 + 501 }), undefined);
    const stored = store.getEvent(only.eventId);
    assert.equal(stored?.status, "dead_letter");
    assert.equal(stored?.lastError, "EVENT_ATTEMPTS_EXHAUSTED");
  });
});

test("fail with deadLetter skips the queue; cancel drops live rows; requeue revives dead letters", () => {
  withStore((store) => {
    store.enqueue(enqueueInput({ dedupeKey: "a" }));
    const a = store.claimNext({ routeTarget: "worker_direct", workerId: "w", leaseMs: 60_000, now: T0 });
    assert.ok(a);
    assert.equal(store.fail(a.eventId, a.fencingToken, "GAVE_UP", { deadLetter: true }, T0).status, "dead_letter");

    store.enqueue(enqueueInput({ dedupeKey: "b" }));
    const cancelled = store.cancel(store.listEvents({ status: "queued" })[0]?.eventId ?? "", T0 + 1);
    assert.equal(cancelled.status, "dropped");
    assert.throws(() => store.cancel(cancelled.eventId, T0 + 2), (e) => codeOf(e) === "EVENT_STATE_CONFLICT");

    const revived = store.requeueDeadLetter(a.eventId, T0 + 3);
    assert.equal(revived.status, "queued");
    assert.equal(revived.attempts, 0);
    const reclaimed = store.claimNext({ routeTarget: "worker_direct", workerId: "w2", leaseMs: 60_000, now: T0 + 4 });
    assert.equal(reclaimed?.eventId, a.eventId);
  });
});

test("listEvents filters for the workbench view", () => {
  withStore((store) => {
    store.enqueue(enqueueInput({ dedupeKey: "keep" }));
    store.enqueue(enqueueInput({
      dedupeKey: "inbox",
      kind: "agent.run_completed",
      priority: 1,
      source: "subagent:run-9",
      decision: { action: "main_inbox", ruleId: null, reason: "receipt" },
    }));
    assert.equal(store.listEvents({ routeTarget: "main_inbox" }).length, 1);
    assert.equal(store.listEvents({ kind: "agent.run_completed" }).length, 1);
    assert.equal(store.listEvents({ source: "watcher:feed-1" }).length, 1);
    assert.equal(store.listEvents({ status: "completed" }).length, 0);
    assert.equal(store.listEvents().length, 2);
  });
});

// ------------------------------------------------------------- router

const QUIET: { startMinute: number; endMinute: number; offsetMinutes: number } = {
  startMinute: 22 * 60,
  endMinute: 7 * 60,
  offsetMinutes: 0,
};
// 2027-01-15T23:00:00Z and 2027-01-15T12:00:00Z
const NIGHT = Date.UTC(2027, 0, 15, 23);
const DAY = Date.UTC(2027, 0, 15, 12);

const RULES: RouteRule[] = [
  { ruleId: "r-morning", kinds: ["time.cron"], source: "cron:morning-brief", action: "worker_direct" },
  { ruleId: "r-ci", kinds: ["push.webhook"], source: "ci:*", action: "worker_direct", urgent: true },
  { ruleId: "r-noise", kindPrefix: "poll.", source: "watcher:spam", action: "drop" },
];

test("routing: explicit rules go worker_direct, P0/P1 fall to main_inbox, noise drops", () => {
  const cron = routeEvent({ kind: "time.cron", source: "cron:morning-brief", priority: 2, now: DAY }, RULES);
  assert.equal(cron.action, "worker_direct");
  assert.equal(cron.ruleId, "r-morning");

  const ci = routeEvent({ kind: "push.webhook", source: "ci:build-42", priority: 2, now: DAY }, RULES);
  assert.equal(ci.action, "worker_direct");

  const noise = routeEvent({ kind: "poll.feed", source: "watcher:spam", priority: 2, now: DAY }, RULES);
  assert.equal(noise.action, "drop");

  const chat = routeEvent({ kind: "agent.chat_spawn", source: "web:http", priority: 0, now: DAY }, RULES);
  assert.equal(chat.action, "main_inbox");
  assert.equal(chat.ruleId, null);

  const receipt = routeEvent({ kind: "agent.run_completed", source: "subagent:run-9", priority: 1, now: DAY }, RULES);
  assert.equal(receipt.action, "main_inbox");

  const ambiguous = routeEvent({ kind: "local.fs_change", source: "fs:docs", priority: 2, now: DAY }, RULES);
  assert.equal(ambiguous.action, "main_inbox");
});

test("routing: quiet hours digest non-urgent deliveries; P0 and urgent rules bypass", () => {
  const cronNight = routeEvent({ kind: "time.cron", source: "cron:morning-brief", priority: 2, now: NIGHT }, RULES, { quietHours: QUIET });
  assert.equal(cronNight.action, "digest");

  const ciNight = routeEvent({ kind: "push.webhook", source: "ci:build-42", priority: 2, now: NIGHT }, RULES, { quietHours: QUIET });
  assert.equal(ciNight.action, "worker_direct");

  const chatNight = routeEvent({ kind: "agent.chat_spawn", source: "web:http", priority: 0, now: NIGHT }, RULES, { quietHours: QUIET });
  assert.equal(chatNight.action, "main_inbox");

  const nightFallback = routeEvent({ kind: "local.fs_change", source: "fs:docs", priority: 2, now: NIGHT }, RULES, { quietHours: QUIET });
  assert.equal(nightFallback.action, "digest");

  assert.equal(inQuietHours(NIGHT, QUIET), true);
  assert.equal(inQuietHours(DAY, QUIET), false);
});

test("routing: a whitelist deployment drops whatever no rule claims", () => {
  const decision = routeEvent({ kind: "poll.threshold", source: "unknown", priority: 2, now: DAY }, RULES, { defaultAction: "drop" });
  assert.equal(decision.action, "drop");
});

test("ingest routes, persists, and dedupes end to end", () => {
  withStore((store) => {
    const router = new EventRouter({ rules: RULES });
    const first = router.ingest(store, {
      kind: "time.cron",
      source: "cron:morning-brief",
      dedupeKey: "cron:2027-01-15",
      now: DAY,
    });
    assert.equal(first.inserted, true);
    assert.equal(first.decision.action, "worker_direct");
    assert.equal(first.event.priority, 2);

    const replay = router.ingest(store, { kind: "time.cron", source: "cron:morning-brief", dedupeKey: "cron:2027-01-15", now: DAY });
    assert.equal(replay.inserted, false);
    assert.equal(replay.event.eventId, first.event.eventId);

    const claimed = store.claimNext({ routeTarget: "worker_direct", workerId: "w", leaseMs: 30_000, now: DAY });
    assert.equal(claimed?.eventId, first.event.eventId);
  });
});
