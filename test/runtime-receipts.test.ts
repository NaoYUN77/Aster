import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { RuntimeError } from "../src/runtime/contracts.js";
import {
  canonicalJson,
  computeIdempotencyKey,
  SqliteToolReceiptStore,
} from "../src/runtime/tool-receipts.js";

const T0 = 1_800_000_000_000;

function withStore(run: (store: SqliteToolReceiptStore) => void): void {
  const store = new SqliteToolReceiptStore(":memory:");
  try {
    run(store);
  } finally {
    store.close();
  }
}

function codeOf(error: unknown): string | undefined {
  return error instanceof RuntimeError ? error.code : undefined;
}

function step(overrides: Partial<Parameters<SqliteToolReceiptStore["beginStep"]>[0]> = {}) {
  return {
    jobId: "job-1",
    runId: "run-a",
    stepKey: "send-mail",
    toolName: "mail.send",
    canonicalArgs: { to: "a@b.c", body: "hi" },
    replaySafe: false,
    now: T0,
    ...overrides,
  };
}

test("schema matches the receipts DDL: every column and index", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aster-receipts-"));
  const path = join(directory, "receipts.sqlite");
  try {
    const store = new SqliteToolReceiptStore(path);
    store.close();
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const columns = (db.prepare("PRAGMA table_info(runtime_tool_receipts)").all() as { name: string }[])
        .map((row) => row.name);
      assert.deepEqual(columns, [
        "idempotency_key", "job_id", "run_id", "tool_name", "replay_safe", "status",
        "result_json", "error_code", "created_at", "updated_at",
      ]);
      const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL").all() as { name: string }[])
        .map((row) => row.name)
        .sort();
      assert.deepEqual(indexes, ["runtime_tool_receipts_job", "runtime_tool_receipts_stale"]);
    } finally {
      db.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("idempotency keys are deterministic and insensitive to argument key order", () => {
  const a = computeIdempotencyKey({
    jobId: "j", stepKey: "s", toolName: "t",
    canonicalArgs: { x: 1, y: { p: [1, 2], q: "z" } },
  });
  const b = computeIdempotencyKey({
    jobId: "j", stepKey: "s", toolName: "t",
    canonicalArgs: { y: { q: "z", p: [1, 2] }, x: 1 },
  });
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{64}$/);

  const different = computeIdempotencyKey({
    jobId: "j", stepKey: "s", toolName: "t",
    canonicalArgs: { x: 2, y: { p: [1, 2], q: "z" } },
  });
  assert.notEqual(different, a);
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
});

test("a succeeded receipt replays its cached result to the replacement run — no second send", () => {
  withStore((store) => {
    const begin = store.beginStep(step());
    assert.equal(begin.decision, "execute");
    if (begin.decision !== "execute") return;
    assert.equal(begin.receipt.status, "in_flight");

    const done = store.markSucceeded(begin.receipt.idempotencyKey, "run-a", { messageId: "m-1" }, T0 + 1);
    assert.equal(done.status, "succeeded");
    assert.deepEqual(done.result, { messageId: "m-1" });

    // run-a died; run-b resumes the same job and the same step hits the cache.
    const replay = store.beginStep(step({ runId: "run-b", now: T0 + 2 }));
    assert.equal(replay.decision, "replay_cached");
    if (replay.decision !== "replay_cached") return;
    assert.deepEqual(replay.result, { messageId: "m-1" });
    assert.equal(replay.receipt.runId, "run-a");
    assert.equal(store.list().length, 1);
  });
});

test("an unsafe in_flight or uncertain receipt demands human confirmation, never a blind retry", () => {
  withStore((store) => {
    const begin = store.beginStep(step());
    assert.equal(begin.decision, "execute");
    if (begin.decision !== "execute") return;
    const key = begin.receipt.idempotencyKey;

    // Replacement run, same step still in flight and not replay-safe.
    const blocked = store.beginStep(step({ runId: "run-b", now: T0 + 1 }));
    assert.equal(blocked.decision, "needs_human_confirmation");

    // The caller asserting replay-safe does not override a stored unsafe record.
    const stillBlocked = store.beginStep(step({ runId: "run-b", replaySafe: true, now: T0 + 2 }));
    assert.equal(stillBlocked.decision, "needs_human_confirmation");

    // Or the owner reported the outcome as unknown.
    store.markUncertain(key, "run-a", "MAIL_TIMEOUT", T0 + 3);
    const uncertain = store.beginStep(step({ runId: "run-b", now: T0 + 4 }));
    assert.equal(uncertain.decision, "needs_human_confirmation");

    // A human confirms the mail did go out; the next worker replays the confirmed result.
    const resolved = store.resolveReceipt(key, { status: "succeeded", result: { messageId: "m-2" } }, T0 + 5);
    assert.equal(resolved.status, "succeeded");
    const replay = store.beginStep(step({ runId: "run-b", now: T0 + 6 }));
    assert.equal(replay.decision, "replay_cached");
    if (replay.decision === "replay_cached") assert.deepEqual(replay.result, { messageId: "m-2" });
  });
});

test("replay-safe steps re-execute over in_flight and uncertain receipts", () => {
  withStore((store) => {
    const input = step({ toolName: "kv.get", canonicalArgs: { k: "v" }, replaySafe: true });
    const begin = store.beginStep(input);
    assert.equal(begin.decision, "execute");
    if (begin.decision !== "execute") return;
    const key = begin.receipt.idempotencyKey;

    const retry = store.beginStep(step({ runId: "run-b", toolName: "kv.get", canonicalArgs: { k: "v" }, replaySafe: true, now: T0 + 1 }));
    assert.equal(retry.decision, "execute");
    if (retry.decision !== "execute") return;
    assert.equal(retry.receipt.runId, "run-b");

    store.markUncertain(key, "run-b", null, T0 + 2);
    const again = store.beginStep(step({ runId: "run-c", toolName: "kv.get", canonicalArgs: { k: "v" }, replaySafe: true, now: T0 + 3 }));
    assert.equal(again.decision, "execute");
  });
});

test("a clean failure lets the next run retry; a zombie run cannot settle another's receipt", () => {
  withStore((store) => {
    const begin = store.beginStep(step());
    assert.equal(begin.decision, "execute");
    if (begin.decision !== "execute") return;
    const key = begin.receipt.idempotencyKey;

    store.markFailed(key, "run-a", "MAIL_4XX", T0 + 1);
    const retried = store.beginStep(step({ runId: "run-b", now: T0 + 2 }));
    assert.equal(retried.decision, "execute");
    if (retried.decision !== "execute") return;
    assert.equal(retried.receipt.runId, "run-b");
    assert.equal(retried.receipt.status, "in_flight");

    // run-a is the zombie now: it cannot report on run-b's attempt.
    assert.throws(
      () => store.markSucceeded(key, "run-a", { messageId: "m-x" }, T0 + 3),
      (e) => codeOf(e) === "RECEIPT_STATE_CONFLICT",
    );
    assert.throws(
      () => store.markFailed(key, "run-a", "MAIL_4XX", T0 + 3),
      (e) => codeOf(e) === "RECEIPT_STATE_CONFLICT",
    );

    // The live owner settles normally.
    assert.equal(store.markSucceeded(key, "run-b", { messageId: "m-3" }, T0 + 4).status, "succeeded");
    // Once settled, the same owner cannot rewrite history either.
    assert.throws(
      () => store.markFailed(key, "run-b", "LATE", T0 + 5),
      (e) => codeOf(e) === "RECEIPT_STATE_CONFLICT",
    );
  });
});

test("stale in-flight rows become uncertain on the crash sweep", () => {
  withStore((store) => {
    const a = store.beginStep(step({ stepKey: "s-1", runId: "run-a", now: T0 }));
    const b = store.beginStep(step({ stepKey: "s-2", runId: "run-b", now: T0 + 60_000 }));
    const c = store.beginStep(step({ stepKey: "s-3", runId: "run-c", now: T0 + 60_000 }));
    assert.equal(a.decision, "execute");
    assert.equal(b.decision, "execute");
    assert.equal(c.decision, "execute");
    if (a.decision !== "execute" || b.decision !== "execute" || c.decision !== "execute") return;
    store.markSucceeded(c.receipt.idempotencyKey, "run-c", { ok: true }, T0 + 60_001);

    // Sweep with a 30s TTL at T0+61s: only s-1 is stale.
    assert.equal(store.markStaleInFlightAsUncertain(T0 + 61_000 - 30_000, T0 + 61_000), 1);
    assert.equal(store.get(a.receipt.idempotencyKey)?.status, "uncertain");
    assert.equal(store.get(b.receipt.idempotencyKey)?.status, "in_flight");
    assert.equal(store.get(c.receipt.idempotencyKey)?.status, "succeeded");
  });
});

test("receipts persist across reopen on the same file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aster-receipts-live-"));
  const path = join(directory, "receipts.sqlite");
  try {
    const first = new SqliteToolReceiptStore(path);
    const begin = first.beginStep(step());
    assert.equal(begin.decision, "execute");
    if (begin.decision !== "execute") return;
    first.markSucceeded(begin.receipt.idempotencyKey, "run-a", { messageId: "m-1" }, T0 + 1);
    first.close();

    const second = new SqliteToolReceiptStore(path);
    const replay = second.beginStep(step({ runId: "run-b", now: T0 + 2 }));
    assert.equal(replay.decision, "replay_cached");
    second.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
