import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openAgent } from "../src/agent.js";
import { ApprovalService } from "../src/approvals/index.js";
import { readConfig } from "../src/config.js";
import { withMemoryOff } from "./support/memory-off.js";

function testConfig(dataDir: string) {
  return withMemoryOff(readConfig({
    WEB_OWNER_ID: "owner",
    MODEL_PROVIDER: "openai",
    MODEL_ID: "faux-1",
    OPENAI_API_KEY: "offline-test",
    DATA_DIR: dataDir,
  }));
}

function runRequest(routineId: number, signal: AbortSignal) {
  return {
    routineId,
    title: "daily brief",
    brief: "write the report",
    timezone: "Asia/Shanghai",
    delivery: "always" as const,
    conversationId: undefined,
    text: "run now",
    requestId: `routine:${routineId}:run:test`,
    signal,
    timeoutMs: 60_000,
  };
}

test("routine conversations write freely inside their own directory, even by absolute path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-routine-boundary-"));
  const approvals = new ApprovalService({ dbPath: ":memory:", log: () => {} });
  let app: Awaited<ReturnType<typeof openAgent>> | undefined;
  try {
    const faux = fauxProvider({ provider: "openai" });
    const models = createModels();
    models.setProvider(faux.provider);
    app = await openAgent(testConfig(dir), models, undefined, { approvals });
    const routineDir = join(dir, "workspace", "routines", "1");
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("write", { path: join(routineDir, "report.md"), content: "daily report" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("write", { path: "relative-note.md", content: "relative write" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    const result = await app.routineRun(runRequest(1, new AbortController().signal));
    assert.equal(result.text, "done");
    assert.equal(await readFile(join(routineDir, "report.md"), "utf8"), "daily report");
    assert.equal(await readFile(join(routineDir, "relative-note.md"), "utf8"), "relative write");
    assert.equal(approvals.listPending().length, 0, "in-boundary writes must not queue approvals");
  } finally {
    await app?.close();
    approvals.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("routine conversations are fail-fast denied for writes outside their own directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-routine-boundary-deny-"));
  const approvals = new ApprovalService({ dbPath: ":memory:", log: () => {} });
  let app: Awaited<ReturnType<typeof openAgent>> | undefined;
  try {
    const faux = fauxProvider({ provider: "openai" });
    const models = createModels();
    models.setProvider(faux.provider);
    app = await openAgent(testConfig(dir), models, undefined, { approvals });
    let deniedMessage = "";
    faux.setResponses([
      // Absolute escape into the shared workspace root.
      fauxAssistantMessage([fauxToolCall("write", { path: join(dir, "workspace", "escape.md"), content: "x" })], { stopReason: "toolUse" }),
      // Relative escape that resolves outside the routine directory.
      fauxAssistantMessage([fauxToolCall("write", { path: "../escape-relative.md", content: "x" })], { stopReason: "toolUse" }),
      (transcript) => {
        deniedMessage = JSON.stringify(transcript.messages);
        return fauxAssistantMessage("both writes were refused");
      },
    ]);
    const result = await app.routineRun(runRequest(2, new AbortController().signal));
    assert.equal(result.text, "both writes were refused");
    assert.match(deniedMessage, /Unattended background routine cannot wait for interactive owner approval/);
    assert.equal(approvals.listPending().length, 0, "unattended denial must never queue an approval");
    // The relative-path escape must be caught too: evaluation resolves against the
    // conversation's own cwd, not the shared workspace root. Neither file may exist.
    const exists = async (path: string) => await readFile(path, "utf8").then(() => true, () => false);
    assert.equal(await exists(join(dir, "workspace", "escape.md")), false);
    assert.equal(await exists(join(dir, "workspace", "routines", "escape-relative.md")), false);
    assert.equal(await exists(join(dir, "workspace", "routines", "..", "escape-relative.md")), false);
  } finally {
    await app?.close();
    approvals.close();
    await rm(dir, { recursive: true, force: true });
  }
});
