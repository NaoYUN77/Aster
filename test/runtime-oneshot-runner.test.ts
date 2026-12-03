import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { CheckpointError } from "../src/runtime/oneshot/checkpoint.js";
import {
  ApprovalRequired,
  OneShotRunner,
  type NeedsApprovalEvent,
  type OneShotWorker,
} from "../src/runtime/oneshot/oneshot-runner.js";
import { SqliteTriggerRuleStore, TriggerRuleError } from "../src/runtime/oneshot/trigger-rules.js";

async function withWorkspace(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "aster-oneshot-runner-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function codeOf(error: unknown): string | undefined {
  return error instanceof CheckpointError || error instanceof TriggerRuleError ? error.code : undefined;
}

test("a finished worker yields a succeeded envelope with merged facts and metrics", async () => {
  await withWorkspace(async (dir) => {
    const finished: string[] = [];
    const runner = new OneShotRunner({
      workspaceDir: dir,
      onFinished: (envelope) => finished.push(envelope.status),
    });
    const worker: OneShotWorker = async (ctx) => {
      ctx.addKeyFact("disk had 3 stale configs");
      ctx.recordSideEffect({ toolName: "read", idempotencyKey: "k1", status: "completed", summary: "read config" });
      return { summary: "all done", keyFacts: ["cleaned 2"], metrics: { inputTokens: 10, modelId: "faux-1" } };
    };
    const { runId, done } = runner.startRun({ jobId: "job1", objective: "clean configs" }, worker);
    const envelope = await done;

    assert.equal(envelope.status, "succeeded");
    assert.equal(envelope.summary, "all done");
    assert.deepEqual(envelope.keyFacts, ["disk had 3 stale configs", "cleaned 2"]);
    assert.equal(envelope.sideEffects.length, 1);
    assert.equal(envelope.metrics.inputTokens, 10);
    assert.ok(envelope.metrics.durationMs >= 0);
    assert.deepEqual(finished, ["succeeded"]);
    assert.equal(runner.activeRuns().length, 0);
    assert.equal(envelope.runId, runId);
  });
});

test("a thrown ApprovalRequired checkpoints, emits the event, tears down and exits", async () => {
  await withWorkspace(async (dir) => {
    const events: NeedsApprovalEvent[] = [];
    const order: string[] = [];
    const runner = new OneShotRunner({
      workspaceDir: dir,
      onNeedsApproval: (event) => {
        events.push(event);
        order.push("needs-approval-event");
      },
    });
    const worker: OneShotWorker = async (ctx) => {
      ctx.onTeardown(() => {
        order.push("teardown-lock");
      });
      ctx.onTeardown(() => {
        order.push("teardown-browser");
      });
      ctx.markStep("drafted the file");
      ctx.writeArtifact("draft.txt", "draft body", "report");
      throw new ApprovalRequired({ toolName: "write", summary: "write /etc/config", argsPreview: "{ path: ... }" });
    };
    const { runId, done } = runner.startRun({ jobId: "job2", objective: "update config" }, worker);
    const envelope = await done;

    assert.equal(envelope.status, "needs_approval");
    assert.ok(envelope.pendingApproval !== undefined);
    const pending = envelope.pendingApproval!;
    assert.match(pending.approvalId, /^apr_/);
    assert.equal(pending.toolName, "write");
    assert.equal(pending.idempotencyKey, `${runId}:write:pending`);

    // Order is contractual: checkpoint -> event -> teardown (LIFO) -> worker exits.
    assert.equal(events.length, 1);
    assert.equal(events[0]!.checkpointPath, pending.checkpointPath);
    assert.deepEqual(order, ["needs-approval-event", "teardown-browser", "teardown-lock"]);

    const checkpoint = runner.checkpointStore.loadApprovalCheckpoint(pending.checkpointPath);
    assert.equal(checkpoint.jobId, "job2");
    assert.equal(checkpoint.resumeInput.objective, "update config");
    assert.deepEqual(checkpoint.completedSteps, ["drafted the file"]);
    assert.equal(checkpoint.artifactPointers.length, 1);
    assert.equal(runner.activeRuns().length, 0);
  });
});

test("a returned { approval } result takes the same exit path", async () => {
  await withWorkspace(async (dir) => {
    const runner = new OneShotRunner({ workspaceDir: dir });
    const worker: OneShotWorker = async () => ({
      approval: { toolName: "bash", summary: "rm -rf build/", approvalId: "apr_fixed", idempotencyKey: "job3:bash:1" },
    });
    const { done } = runner.startRun({ jobId: "job3", objective: "rebuild" }, worker);
    const envelope = await done;
    assert.equal(envelope.status, "needs_approval");
    assert.equal(envelope.pendingApproval?.approvalId, "apr_fixed");
    assert.equal(envelope.pendingApproval?.idempotencyKey, "job3:bash:1");
  });
});

test("resumeAfterApproval cold-starts a fresh worker with the grant and consumes the checkpoint once", async () => {
  await withWorkspace(async (dir) => {
    const runner = new OneShotRunner({ workspaceDir: dir });
    const first: OneShotWorker = async (ctx) => {
      ctx.markStep("step A complete");
      throw new ApprovalRequired({ toolName: "deploy", summary: "deploy v7" });
    };
    const firstRun = runner.startRun({ jobId: "job4", objective: "ship v7", resourceKeys: ["deploy-lock"] }, first);
    const firstEnvelope = await firstRun.done;
    const checkpointPath = firstEnvelope.pendingApproval!.checkpointPath;

    let sawGrant = "";
    let sawCheckpointRun = "";
    let sawObjective = "";
    const second: OneShotWorker = async (ctx) => {
      sawGrant = ctx.input.approvalGrant?.decision ?? "";
      sawCheckpointRun = ctx.checkpoint?.runId ?? "";
      sawObjective = ctx.input.objective;
      return { summary: "deployed after approval" };
    };
    const { run, checkpoint } = await runner.resumeAfterApproval(
      checkpointPath,
      { approvalId: firstEnvelope.pendingApproval!.approvalId, decision: "approved" },
      second,
    );
    const secondEnvelope = await run.done;

    assert.notEqual(run.runId, firstRun.runId);
    assert.equal(secondEnvelope.status, "succeeded");
    assert.equal(sawGrant, "approved");
    assert.equal(sawCheckpointRun, firstRun.runId);
    assert.equal(sawObjective, "ship v7");
    assert.equal(checkpoint.consumedDecision, "approved");

    // A replayed resume — e.g. a duplicate approval click — is refused.
    await assert.rejects(
      () => runner.resumeAfterApproval(checkpointPath, { approvalId: "apr_x", decision: "approved" }, second),
      (e) => codeOf(e) === "CHECKPOINT_CONSUMED",
    );
  });
});

test("cancelRun aborts, revokes the lease and waits for teardown before resolving", async () => {
  await withWorkspace(async (dir) => {
    const revoked: string[] = [];
    const order: string[] = [];
    const runner = new OneShotRunner({
      workspaceDir: dir,
      revokeLease: (runId) => {
        revoked.push(runId);
        order.push("revoke");
      },
    });
    const worker: OneShotWorker = async (ctx) => {
      ctx.onTeardown(async () => {
        await delay(10);
        order.push("teardown");
      });
      await new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => resolve()));
      order.push("worker-returned");
    };
    const { runId, done } = runner.startRun({ jobId: "job5", objective: "long task" }, worker);
    assert.equal(runner.activeRuns().length, 1);
    assert.equal(runner.activeRuns()[0]!.phase, "running");

    const cancelled = await runner.cancelRun(runId, "user interrupt");
    assert.equal(cancelled!.status, "cancelled");
    assert.match(cancelled!.summary, /user interrupt/);
    // The done promise is the same settle path — teardown already ran by the time it resolved.
    assert.equal((await done).status, "cancelled");
    assert.deepEqual(order, ["worker-returned", "revoke", "teardown"]);
    assert.deepEqual(revoked, [runId]);
    assert.equal(runner.activeRuns().length, 0);

    // Cancelling a settled or unknown run is a no-op that resolves, not a crash.
    assert.equal(await runner.cancelRun("run_missing"), undefined);
  });
});

test("cancelAndRespawn releases the old worker's lock before the new worker starts", async () => {
  await withWorkspace(async (dir) => {
    const order: string[] = [];
    const runner = new OneShotRunner({ workspaceDir: dir });
    let lockHeld = false;

    const oldWorker: OneShotWorker = async (ctx) => {
      lockHeld = true;
      ctx.onTeardown(async () => {
        await delay(10);
        lockHeld = false;
        order.push("old-teardown");
      });
      await new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => resolve()));
    };
    const oldRun = runner.startRun({ jobId: "job6", objective: "hold lock" }, oldWorker);
    await delay(1);
    assert.equal(lockHeld, true);

    const newWorker: OneShotWorker = async (ctx) => {
      order.push("new-start");
      assert.equal(lockHeld, false, "new worker started while old worker still held the lock");
      ctx.onTeardown(() => {
        order.push("new-teardown");
      });
      return { summary: "took over" };
    };
    const { cancelled, run } = await runner.cancelAndRespawn(
      oldRun.runId,
      { jobId: "job6", objective: "hold lock (retry)" },
      newWorker,
    );
    assert.equal(cancelled!.status, "cancelled");
    const envelope = await run.done;
    assert.equal(envelope.status, "succeeded");
    assert.deepEqual(order, ["old-teardown", "new-start", "new-teardown"]);
  });
});

test("a worker failure produces a failed envelope and still tears down", async () => {
  await withWorkspace(async (dir) => {
    const torn: string[] = [];
    const runner = new OneShotRunner({ workspaceDir: dir });
    const worker: OneShotWorker = async (ctx) => {
      ctx.onTeardown(() => {
        torn.push("down");
      });
      ctx.spillToolOutput("bash", "z".repeat(20_000));
      throw new Error("model exploded");
    };
    const { done } = runner.startRun({ jobId: "job7", objective: "explode" }, worker);
    const envelope = await done;

    assert.equal(envelope.status, "failed");
    assert.match(envelope.summary, /model exploded/);
    assert.deepEqual(torn, ["down"]);
    // The spilled tool output is attached as a pointer, never inlined.
    assert.equal(envelope.artifacts.length, 1);
    assert.equal(envelope.artifacts[0]!.kind, "tool_output");
    assert.equal(envelope.artifacts[0]!.bytes, 20_000);
  });
});

test("activeRuns snapshots show phase, elapsed time and held resources", async () => {
  await withWorkspace(async (dir) => {
    const runner = new OneShotRunner({ workspaceDir: dir, now: () => 1_000_000 });
    const worker: OneShotWorker = async (ctx) => {
      await new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => resolve()));
    };
    const { runId } = runner.startRun(
      { jobId: "job8", objective: "watch the paint dry", resourceKeys: ["browser", "fs-lock"] },
      worker,
    );
    const [snapshot] = runner.activeRuns(1_000_000 + 2_500);
    assert.equal(snapshot!.runId, runId);
    assert.equal(snapshot!.phase, "running");
    assert.equal(snapshot!.elapsedMs, 2_500);
    assert.deepEqual(snapshot!.resourceKeys, ["browser", "fs-lock"]);
    await runner.cancelRun(runId, "done watching");
  });
});

test("trigger rules round-trip through SQLite and match deterministically", async () => {
  await withWorkspace(async (dir) => {
    const store = new SqliteTriggerRuleStore(join(dir, "rules.sqlite"));
    try {
      const rule = store.createRule({
        name: "CI failure",
        eventKind: "github_run",
        sourceFilter: { repo: "acme/api", conclusion: "failure" },
        objectiveTemplate: "Investigate failed run on {{repo}}",
        allowedTools: ["read", "bash"],
        deliveryMode: "notify",
        requireApprovalForWrites: false,
        modelHint: "cheap",
      });
      assert.match(rule.ruleId, /^tr_/);
      assert.equal(rule.enabled, true);
      assert.equal(rule.deliveryMode, "notify");

      store.createRule({ name: "other kind", eventKind: "feed", objectiveTemplate: "summarize" });
      const disabled = store.createRule({ name: "muted", eventKind: "github_run", objectiveTemplate: "x", enabled: false });

      const hits = store.matchRules({
        kind: "github_run",
        attributes: { repo: "acme/api", conclusion: "failure", branch: "main" },
      });
      assert.deepEqual(hits.map((r) => r.ruleId), [rule.ruleId]);

      // Kind mismatch and filter mismatch both reject; disabled rules never fire.
      assert.equal(store.matchRules({ kind: "feed", attributes: { repo: "acme/api", conclusion: "failure" } }).length, 1);
      assert.equal(store.matchRules({ kind: "github_run", attributes: { repo: "acme/api", conclusion: "success" } }).length, 0);
      assert.equal(store.matchRules({ kind: "github_run", attributes: { repo: "acme/web", conclusion: "failure" } }).length, 0);

      // Top-level source participates in matching under the "source" key.
      const sourced = store.createRule({
        name: "relay events",
        eventKind: "relay",
        sourceFilter: { source: "easytier" },
        objectiveTemplate: "triage",
      });
      assert.deepEqual(
        store.matchRules({ kind: "relay", source: "easytier" }).map((r) => r.ruleId),
        [sourced.ruleId],
      );
      assert.equal(store.matchRules({ kind: "relay", source: "other" }).length, 0);

      // CRUD surface.
      const updated = store.updateRule(rule.ruleId, { name: "CI failure v2", enabled: false });
      assert.equal(updated.name, "CI failure v2");
      assert.equal(updated.enabled, false);
      assert.equal(store.matchRules({ kind: "github_run", attributes: { repo: "acme/api", conclusion: "failure" } }).length, 0);
      store.setEnabled(rule.ruleId, true);
      assert.equal(store.getRule(rule.ruleId)!.enabled, true);
      assert.equal(store.deleteRule(disabled.ruleId), true);
      assert.equal(store.deleteRule(disabled.ruleId), false);
      assert.throws(() => store.updateRule("tr_none", { name: "x" }), (e) => codeOf(e) === "TRIGGER_RULE_NOT_FOUND");
      assert.throws(
        () => store.createRule({ name: "", eventKind: "k", objectiveTemplate: "o" }),
        (e) => codeOf(e) === "TRIGGER_RULE_INVALID",
      );
      assert.equal(store.listRules().length, 3);
    } finally {
      store.close();
    }
  });
});
