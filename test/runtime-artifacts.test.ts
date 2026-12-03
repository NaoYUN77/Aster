import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, utimesSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ArtifactError, ArtifactStore } from "../src/runtime/oneshot/artifact-store.js";
import { CheckpointError, CheckpointStore } from "../src/runtime/oneshot/checkpoint.js";
import { enforceExitContract, EXIT_CONTRACT_LIMITS } from "../src/runtime/oneshot/exit-contract.js";

async function withWorkspace(run: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "aster-oneshot-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function codeOf(error: unknown): string | undefined {
  return error instanceof ArtifactError || error instanceof CheckpointError ? error.code : undefined;
}

test("writeArtifact returns a pointer, and readArtifactSlice pages by lines and chars", async () => {
  await withWorkspace(async (dir) => {
    const store = new ArtifactStore(dir);
    const body = Array.from({ length: 50 }, (_, i) => `line-${i}`).join("\n");
    const pointer = store.writeArtifact("run_a1", "report.txt", body, "report");

    assert.equal(pointer.relativePath, "runs/run_a1/artifacts/report.txt");
    assert.equal(pointer.bytes, Buffer.byteLength(body));
    assert.equal(pointer.sha256, createHash("sha256").update(body).digest("hex"));
    assert.equal(await readFile(pointer.path, "utf8"), body);

    const slice = store.readArtifactSlice(pointer.relativePath, { offsetLines: 10, maxLines: 5 });
    assert.equal(slice.text, "line-10\nline-11\nline-12\nline-13\nline-14");
    assert.equal(slice.totalLines, 50);
    assert.equal(slice.returnedLines, 5);
    assert.equal(slice.truncated, true);

    const tail = store.readArtifactSlice(pointer.path, { offsetLines: 45, maxLines: 10 });
    assert.equal(tail.returnedLines, 5);
    assert.equal(tail.truncated, false);

    const charBound = store.readArtifactSlice(pointer.path, { maxChars: 20 });
    assert.equal(charBound.text.length, 20);
    assert.equal(charBound.truncated, true);
  });
});

test("run ids, artifact names and read paths cannot escape the runs root", async () => {
  await withWorkspace(async (dir) => {
    const store = new ArtifactStore(dir);
    assert.throws(() => store.writeArtifact("../escape", "a.txt", "x"), (e) => codeOf(e) === "ARTIFACT_PATH_INVALID");
    assert.throws(() => store.writeArtifact("run_a1", "../evil.txt", "x"), (e) => codeOf(e) === "ARTIFACT_PATH_INVALID");
    assert.throws(() => store.writeArtifact("run_a1", "a/b.txt", "x"), (e) => codeOf(e) === "ARTIFACT_PATH_INVALID");

    await mkdir(join(dir, "runs"), { recursive: true });
    await writeFile(join(dir, "secret.txt"), "nope");
    assert.throws(() => store.readArtifactSlice(join(dir, "secret.txt")), (e) => codeOf(e) === "ARTIFACT_PATH_INVALID");
    assert.throws(() => store.readArtifactSlice("runs/../secret.txt"), (e) => codeOf(e) === "ARTIFACT_PATH_INVALID");
    assert.throws(() => store.readArtifactSlice("runs/nope/file.txt"), (e) => codeOf(e) === "ARTIFACT_NOT_FOUND");
  });
});

test("tool output over 8KB spills to disk and returns a 2KB preview plus pointer", async () => {
  await withWorkspace(async (dir) => {
    const store = new ArtifactStore(dir);
    const raw = "0123456789".repeat(2_000); // 20_000 chars
    const result = store.spillOversizedToolOutput("run_b2", "bash", raw);

    assert.equal(result.spilled, true);
    if (!result.spilled) return;
    assert.equal(result.preview.length, 2_048);
    assert.equal(result.preview, raw.slice(0, 2_048));
    assert.equal(result.totalChars, raw.length);
    assert.equal(result.totalLines, 1);
    assert.equal(result.pointer.kind, "tool_output");
    assert.match(result.pointer.relativePath, /^runs\/run_b2\/artifacts\/tool-output-bash-.+\.txt$/);
    // The artifact holds the complete output — nothing is lost by truncating the reply.
    assert.equal(await readFile(result.pointer.path, "utf8"), raw);
  });
});

test("tool output at or under the inline cap stays inline", async () => {
  await withWorkspace(async (dir) => {
    const store = new ArtifactStore(dir);
    const small = "hello".repeat(100); // 500 chars
    const result = store.spillOversizedToolOutput("run_c3", "read", small);
    assert.equal(result.spilled, false);
    if (result.spilled) return;
    assert.equal(result.text, small);
    assert.equal(existsSync(join(dir, "runs")), false);
  });
});

test("pruneExpiredRuns drops stale runs and caps the total count", async () => {
  await withWorkspace(async (dir) => {
    const store = new ArtifactStore(dir);
    const now = Date.now();
    for (const id of ["run_old", "run_keep1", "run_keep2", "run_extra"]) {
      store.writeArtifact(id, "a.txt", "x");
    }
    // Age run_old beyond the cutoff.
    const oldDir = join(dir, "runs", "run_old");
    const oldTime = new Date(now - 40 * 86_400_000);
    utimesSync(oldDir, oldTime, oldTime);

    const aged = store.pruneExpiredRuns(30, 10, now);
    assert.deepEqual([...aged.pruned].sort(), ["run_old"]);
    assert.equal(existsSync(oldDir), false);

    // Cap the count: 3 runs remain, keep at most 2.
    const capped = store.pruneExpiredRuns(30, 2, now);
    assert.equal(capped.pruned.length, 1);
    assert.equal((await readdir(join(dir, "runs"))).length, 2);
  });
});

test("enforceExitContract clips every field and keeps the serialized envelope under the budget", () => {
  const hugeFacts = Array.from({ length: 40 }, (_, i) => `fact-${i}-` + "x".repeat(500));
  const hugeArtifacts = Array.from({ length: 30 }, (_, i) => ({
    path: `C:\\runs\\r\\artifacts\\f${i}.txt`,
    relativePath: `runs/r/artifacts/f${i}.txt`,
    kind: "report" as const,
    bytes: 10,
    sha256: "abc",
    hint: `h${i}`,
  }));
  const envelope = enforceExitContract({
    runId: "run_x",
    jobId: "job_1",
    status: "succeeded",
    summary: "short",
    keyFacts: hugeFacts,
    artifacts: hugeArtifacts,
    blockers: Array.from({ length: 30 }, () => "b".repeat(400)),
    sideEffects: Array.from({ length: 40 }, (_, i) => ({
      toolName: "write",
      idempotencyKey: `k${i}`,
      status: "completed" as const,
      summary: "s".repeat(300),
    })),
    metrics: { durationMs: 10 },
  });

  assert.ok(envelope.keyFacts.length <= EXIT_CONTRACT_LIMITS.keyFacts);
  assert.ok(envelope.keyFacts.every((fact) => fact.length <= EXIT_CONTRACT_LIMITS.keyFactChars));
  assert.ok(envelope.artifacts.length <= EXIT_CONTRACT_LIMITS.artifacts);
  assert.ok(envelope.blockers.length <= EXIT_CONTRACT_LIMITS.blockers);
  assert.ok(envelope.sideEffects.length <= EXIT_CONTRACT_LIMITS.sideEffects);
  assert.ok(JSON.stringify(envelope).length <= EXIT_CONTRACT_LIMITS.envelopeChars);
});

test("an oversized summary spills to an artifact pointer instead of bloating the envelope", async () => {
  await withWorkspace(async (dir) => {
    const store = new ArtifactStore(dir);
    const summary = "detailed work log ".repeat(500); // ~9000 chars
    const envelope = enforceExitContract(
      {
        runId: "run_y",
        jobId: "job_2",
        status: "succeeded",
        summary,
        metrics: { durationMs: 5 },
      },
      { spill: (name, content, kind, hint) => store.writeArtifact("run_y", name, content, kind, hint) },
    );

    assert.ok(envelope.summary.length <= EXIT_CONTRACT_LIMITS.summaryChars);
    assert.match(envelope.summary, /runs\/run_y\/artifacts\/exit-summary\.txt/);
    const overflow = envelope.artifacts.find((a) => a.kind === "exit_overflow");
    assert.ok(overflow !== undefined);
    assert.equal(await readFile(overflow.path, "utf8"), summary);
    assert.ok(JSON.stringify(envelope).length <= EXIT_CONTRACT_LIMITS.envelopeChars);
  });
});

test("without a spill sink an oversized summary is hard-truncated", () => {
  const envelope = enforceExitContract({
    runId: "run_z",
    jobId: "job_3",
    status: "partial",
    summary: "y".repeat(9_000),
    metrics: { durationMs: 1 },
  });
  assert.ok(envelope.summary.length <= EXIT_CONTRACT_LIMITS.summaryChars);
  assert.ok(envelope.summary.endsWith("…"));
});

test("checkpoints save, load and consume exactly once", async () => {
  await withWorkspace(async (dir) => {
    const store = new CheckpointStore(dir);
    const input = {
      jobId: "job_9",
      approvalId: "apr_1",
      idempotencyKey: "run_d4:write:1",
      pendingAction: { toolName: "write", summary: "write config.yml", argsPreview: "{...}" },
      summary: "needs approval to write config",
      completedSteps: ["gathered inputs", "drafted file"],
      resumeInput: { objective: "update the config", allowedTools: ["read", "write"] },
    };
    const { path, checkpoint } = store.saveApprovalCheckpoint("run_d4", input);
    assert.equal(checkpoint.runId, "run_d4");
    assert.equal(checkpoint.consumedAt, null);
    assert.equal(existsSync(path), true);

    const loaded = store.loadApprovalCheckpoint(path);
    assert.deepEqual(loaded.pendingAction, input.pendingAction);
    assert.deepEqual(loaded.completedSteps, input.completedSteps);
    assert.equal(loaded.resumeInput.objective, "update the config");

    // A second checkpoint in the same run is refused — one pending approval per run.
    assert.throws(() => store.saveApprovalCheckpoint("run_d4", input), (e) => codeOf(e) === "CHECKPOINT_EXISTS");

    const consumed = store.markCheckpointConsumed(path, "approved");
    assert.equal(consumed.consumedDecision, "approved");
    assert.ok(consumed.consumedAt !== null);
    // The consumed flag survives a reload — a replayed approval cannot reuse it.
    assert.equal(store.loadApprovalCheckpoint(path).consumedAt, consumed.consumedAt);
    assert.throws(() => store.markCheckpointConsumed(path, "approved"), (e) => codeOf(e) === "CHECKPOINT_CONSUMED");
  });
});

test("checkpoint paths outside the runs root and corrupt payloads are refused", async () => {
  await withWorkspace(async (dir) => {
    const store = new CheckpointStore(dir);
    const outside = join(dir, "checkpoint.json");
    await writeFile(outside, "{}");
    assert.throws(() => store.loadApprovalCheckpoint(outside), (e) => codeOf(e) === "CHECKPOINT_PATH_INVALID");

    const badDir = join(dir, "runs", "run_bad");
    await mkdir(badDir, { recursive: true });
    const badPath = join(badDir, "checkpoint.json");
    await writeFile(badPath, "{not json");
    assert.throws(() => store.loadApprovalCheckpoint(badPath), (e) => codeOf(e) === "CHECKPOINT_CORRUPT");

    await writeFile(badPath, JSON.stringify({ version: 1, runId: "run_bad" }));
    assert.throws(() => store.loadApprovalCheckpoint(badPath), (e) => codeOf(e) === "CHECKPOINT_CORRUPT");

    assert.throws(() => store.loadApprovalCheckpoint(join(dir, "runs", "run_none", "checkpoint.json")), (e) => codeOf(e) === "CHECKPOINT_NOT_FOUND");
  });
});
