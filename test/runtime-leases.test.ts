import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RuntimeError, type ResourceLease } from "../src/runtime/contracts.js";
import { SqliteResourceLeaseStore } from "../src/runtime/resource-leases.js";

const T0 = 1_800_000_000_000;

function withStore(run: (store: SqliteResourceLeaseStore) => void): void {
  const store = new SqliteResourceLeaseStore(":memory:");
  try {
    run(store);
  } finally {
    store.close();
  }
}

function codeOf(error: unknown): string | undefined {
  return error instanceof RuntimeError ? error.code : undefined;
}

/** Collects the leases each prefix-bound teardown hook was invoked for. */
function teardownLog(store: SqliteResourceLeaseStore): ResourceLease[] {
  const seen: ResourceLease[] = [];
  store.registerTeardown("browser:", (lease) => seen.push(lease));
  store.registerTeardown("lock:", (lease) => seen.push(lease));
  return seen;
}

test("acquire grants a free key and refuses one held by a live lease", () => {
  withStore((store) => {
    const got = store.acquire("browser:profile-1", "run-a", 30_000, { profile: "p1" }, T0);
    assert.equal(got.ok, true);
    if (got.ok) {
      assert.equal(got.lease.fencingToken, 1);
      assert.equal(got.lease.ownerRunId, "run-a");
      assert.equal(got.lease.expiresAt, T0 + 30_000);
      assert.deepEqual(got.lease.metadata, { profile: "p1" });
    }

    const denied = store.acquire("browser:profile-1", "run-b", 30_000, null, T0 + 1);
    assert.equal(denied.ok, false);
    if (!denied.ok) {
      assert.equal(denied.holderRunId, "run-a");
      assert.equal(denied.expiresAt, T0 + 30_000);
    }

    // A different key is independent.
    assert.equal(store.acquire("browser:profile-2", "run-b", 30_000, null, T0 + 1).ok, true);
  });
});

test("an expired lease is taken over with a bumped token and the displaced holder is torn down", () => {
  withStore((store) => {
    const seen = teardownLog(store);
    const first = store.acquire("browser:profile-1", "run-a", 1_000, null, T0);
    assert.ok(first.ok);

    // While the lease is alive there is nothing to take.
    assert.equal(store.acquire("browser:profile-1", "run-b", 1_000, null, T0 + 999).ok, false);

    const taken = store.acquire("browser:profile-1", "run-b", 5_000, null, T0 + 1_001);
    assert.equal(taken.ok, true);
    if (taken.ok) {
      assert.equal(taken.lease.ownerRunId, "run-b");
      assert.equal(taken.lease.fencingToken, 2);
    }
    // The orphaned browser profile was reclaimed before the key changed hands.
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.resourceKey, "browser:profile-1");
    assert.equal(seen[0]?.ownerRunId, "run-a");
  });
});

test("re-acquiring your own live lease is an idempotent renewal", () => {
  withStore((store) => {
    const seen = teardownLog(store);
    const first = store.acquire("lock:workspace", "run-a", 1_000, null, T0);
    assert.ok(first.ok);
    const again = store.acquire("lock:workspace", "run-a", 9_000, null, T0 + 500);
    assert.equal(again.ok, true);
    if (again.ok) {
      assert.equal(again.lease.fencingToken, 1);
      assert.equal(again.lease.expiresAt, T0 + 500 + 9_000);
    }
    assert.equal(seen.length, 0);
  });
});

test("renew and assertFencingToken reject zombies with FENCING_TOKEN_STALE", () => {
  withStore((store) => {
    const first = store.acquire("lock:workspace", "run-a", 1_000, null, T0);
    assert.ok(first.ok);
    if (!first.ok) return;

    const second = store.acquire("lock:workspace", "run-b", 5_000, null, T0 + 1_001);
    assert.ok(second.ok);
    if (!second.ok) return;

    // Zombie run-a with its old token: every guarded operation fails.
    assert.throws(() => store.renew("lock:workspace", "run-a", first.lease.fencingToken, 1_000, T0 + 1_100), (e) => codeOf(e) === "FENCING_TOKEN_STALE");
    assert.throws(() => store.assertFencingToken("lock:workspace", first.lease.fencingToken, T0 + 1_100), (e) => codeOf(e) === "FENCING_TOKEN_STALE");

    // The live token passes.
    const live = store.assertFencingToken("lock:workspace", second.lease.fencingToken, T0 + 1_100);
    assert.equal(live.ownerRunId, "run-b");
    const renewed = store.renew("lock:workspace", "run-b", second.lease.fencingToken, 9_000, T0 + 1_200);
    assert.equal(renewed.expiresAt, T0 + 1_200 + 9_000);

    // An expired-but-not-yet-taken token is stale for external writes.
    assert.throws(() => store.assertFencingToken("lock:workspace", renewed.fencingToken, T0 + 1_200 + 9_001), (e) => codeOf(e) === "FENCING_TOKEN_STALE");
    // And a resource that was never leased cannot produce a valid token.
    assert.throws(() => store.assertFencingToken("browser:nope", 1, T0), (e) => codeOf(e) === "LEASE_NOT_HELD");
  });
});

test("release frees the key and still runs bound teardowns", () => {
  withStore((store) => {
    const seen = teardownLog(store);
    const got = store.acquire("browser:profile-9", "run-a", 60_000, null, T0);
    assert.ok(got.ok);
    if (!got.ok) return;

    assert.equal(store.release("browser:profile-9", "run-b", got.lease.fencingToken), false);
    assert.equal(store.release("browser:profile-9", "run-a", got.lease.fencingToken + 9), false);
    assert.equal(store.release("browser:profile-9", "run-a", got.lease.fencingToken), true);
    assert.equal(seen.length, 1);
    assert.equal(store.get("browser:profile-9"), undefined);
    assert.equal(store.acquire("browser:profile-9", "run-c", 60_000, null, T0 + 1).ok, true);
  });
});

test("revokeByRun tears down and frees every lease a dead run held", () => {
  withStore((store) => {
    const seen = teardownLog(store);
    store.acquire("browser:p1", "run-a", 60_000, null, T0);
    store.acquire("lock:ws", "run-a", 60_000, null, T0);
    store.acquire("browser:p2", "run-b", 60_000, null, T0);

    const report = store.revokeByRun("run-a");
    assert.deepEqual(report.errors, []);
    assert.deepEqual(report.reaped.map((l) => l.resourceKey).sort(), ["browser:p1", "lock:ws"]);
    assert.deepEqual(seen.map((l) => l.resourceKey).sort(), ["browser:p1", "lock:ws"]);
    assert.equal(store.list().length, 1);
    assert.equal(store.list()[0]?.ownerRunId, "run-b");
  });
});

test("reapExpired collects only elapsed leases; reapAllOnBoot clears crash residue", () => {
  withStore((store) => {
    const seen = teardownLog(store);
    store.acquire("browser:p1", "run-a", 1_000, null, T0);
    store.acquire("browser:p2", "run-b", 60_000, null, T0);

    const report = store.reapExpired(T0 + 1_001);
    assert.deepEqual(report.errors, []);
    assert.deepEqual(report.reaped.map((l) => l.resourceKey), ["browser:p1"]);
    assert.equal(store.list().length, 1);

    // Reboot after a crash: every surviving row is orphaned, regardless of expiry.
    const boot = store.reapAllOnBoot();
    assert.deepEqual(boot.reaped.map((l) => l.resourceKey), ["browser:p2"]);
    assert.equal(store.list().length, 0);
    assert.equal(seen.length, 2);
  });
});

test("a failing teardown hook is reported but never blocks the reaper", () => {
  withStore((store) => {
    store.registerTeardown("browser:", () => {
      throw new Error("profile busy");
    });
    store.acquire("browser:p1", "run-a", 1_000, null, T0);
    store.acquire("lock:ws", "run-a", 1_000, null, T0);

    const report = store.reapExpired(T0 + 1_001);
    assert.equal(report.reaped.length, 2);
    assert.deepEqual(report.errors, [{ resourceKey: "browser:p1", code: "EXECUTION_ERROR" }]);
    assert.equal(store.list().length, 0);
  });
});

test("leases persist across reopen on the same file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aster-leases-"));
  const path = join(directory, "leases.sqlite");
  try {
    const first = new SqliteResourceLeaseStore(path);
    assert.equal(first.acquire("lock:ws", "run-a", 60_000, null, T0).ok, true);
    first.close();

    const second = new SqliteResourceLeaseStore(path);
    const denied = second.acquire("lock:ws", "run-b", 60_000, null, T0 + 1);
    assert.equal(denied.ok, false);
    const boot = second.reapAllOnBoot();
    assert.equal(boot.reaped.length, 1);
    second.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
