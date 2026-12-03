import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { defineExtension, defineTool, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import type { WebConfig } from "../src/config.js";

import { EventHub } from "../src/http/events.js";
import { createWebServer } from "../src/http/server.js";
import { WebRequestStore } from "../src/http/store.js";
import { RequestWorker } from "../src/http/worker.js";
import { openRuntimeHost } from "../src/runtime/index.js";
import {
  ApprovalRequired,
  ArtifactStore,
  type OneShotWorker,
} from "../src/runtime/oneshot/index.js";
import { applyToolOutputSpill, createToolRegistry, type ToolOutputSpill } from "../src/tools.js";
import { fakeAgent, fixtureSelection, waitFor } from "./http-testkit.js";

const AUTH = { "x-aster-client": "test" };

/** Server + a real runtime host on a temp data dir; the worker is a test stub, never a model. */
async function startServer(options: { worker?: OneShotWorker; withRuntime?: boolean } = {}) {
  const fixture = await fixtureSelection();
  const directory = await mkdtemp(join(tmpdir(), "aster-runtime-http-"));
  const dataDir = join(directory, "data");
  const workspaceDir = join(directory, "workspace");
  const store = new WebRequestStore(join(dataDir, "web.sqlite"));
  const hub = new EventHub(() => {});
  const config: WebConfig = {
    port: 0,
    host: "127.0.0.1",
    allowedOrigins: [],
    staticDir: join(directory, "web-dist"),
    trustProxy: false,
  };
  const agent = fakeAgent({
    service: fixture.service,
    reply: async (request) => `reply:${request.text}`,
  });
  const worker = new RequestWorker({ store, hub, ownerId: "owner", agent });
  const host = openRuntimeHost({
    dataDir,
    workspaceDir,
    // Deterministic tests: no background reaper timer, no clock mocking needed elsewhere.
    reaperIntervalMs: 0,
    worker: () => options.worker ?? (async () => ({ status: "succeeded" as const, summary: "done" })),
    log: () => {},
  });
  const app = await createWebServer({
    config,
    ownerId: "owner",
    version: "test",
    store,
    hub,
    worker,
    agent,
    modelService: fixture.service,
    modelVersion: () => 0,
    ...(options.withRuntime === false ? {} : { runtime: host }),
    log: () => {},
  });
  const url = await app.listen({ port: 0, host: "127.0.0.1" });
  worker.start();
  return {
    app,
    url,
    host,
    directory,
    async close() {
      await app.close();
      await worker.stop();
      await host.close();
      hub.close();
      store.close();
      await rm(fixture.directory, { recursive: true, force: true });
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("runtime overview, trigger CRUD, event routing and run-now dispatch", async () => {
  const objectives: string[] = [];
  const worker: OneShotWorker = async (ctx) => {
    objectives.push(ctx.input.objective);
    ctx.writeArtifact("out.txt", "line1\nline2\nline3\nline4", "report");
    return { status: "succeeded", summary: "worker finished" };
  };
  const server = await startServer({ worker });
  try {
    // Overview on an empty runtime answers the full workbench shape.
    const overview = await server.app.inject({ method: "GET", url: "/api/v1/runtime/overview" });
    assert.equal(overview.statusCode, 200);
    const first = overview.json();
    assert.deepEqual(first.activeRuns, []);
    assert.deepEqual(first.pendingApprovals, []);
    assert.deepEqual(first.triggers, []);
    assert.equal(first.stats.queued, 0);

    // Trigger rule CRUD.
    const created = await server.app.inject({
      method: "POST",
      url: "/api/v1/runtime/triggers",
      headers: AUTH,
      payload: {
        name: "cron watcher",
        eventKind: "time.cron",
        objectiveTemplate: "summarize {{topic}}",
        sourceFilter: { topic: "release" },
      },
    });
    assert.equal(created.statusCode, 201);
    const rule = created.json().rule;
    assert.ok(rule.ruleId.startsWith("tr_"));
    assert.equal(rule.enabled, true);

    const listed = await server.app.inject({ method: "GET", url: "/api/v1/runtime/triggers" });
    assert.equal(listed.json().rules.length, 1);

    const patched = await server.app.inject({
      method: "PATCH",
      url: `/api/v1/runtime/triggers/${rule.ruleId}`,
      headers: AUTH,
      payload: { enabled: false, name: "renamed" },
    });
    assert.equal(patched.statusCode, 200);
    assert.equal(patched.json().rule.enabled, false);

    // Disabled rule cannot claim the event: the router fallback routes it to the main inbox.
    const fallback = await server.app.inject({
      method: "POST",
      url: "/api/v1/runtime/events",
      headers: AUTH,
      payload: { kind: "time.cron", source: "test", dedupeKey: "ev-1", payload: { topic: "release" } },
    });
    assert.equal(fallback.statusCode, 200);
    assert.equal(fallback.json().decision.action, "main_inbox");
    assert.equal(fallback.json().dispatched.length, 0);

    // Enabled again, the same kind+attribute pair routes straight to a worker with zero tokens.
    await server.app.inject({
      method: "PATCH",
      url: `/api/v1/runtime/triggers/${rule.ruleId}`,
      headers: AUTH,
      payload: { enabled: true },
    });
    const direct = await server.app.inject({
      method: "POST",
      url: "/api/v1/runtime/events",
      headers: AUTH,
      payload: { kind: "time.cron", source: "test", dedupeKey: "ev-2", payload: { topic: "release" } },
    });
    assert.equal(direct.json().decision.action, "worker_direct");
    assert.equal(direct.json().dispatched.length, 1);
    await waitFor(() => objectives.length === 1);
    assert.equal(objectives[0], "summarize release");
    // The claimed event completed inside the dispatch transaction.
    assert.equal(server.host.events.getEvent(direct.json().event.eventId)?.status, "completed");

    // Idempotency: the same dedupe key re-ingests nothing.
    const dupe = await server.app.inject({
      method: "POST",
      url: "/api/v1/runtime/events",
      headers: AUTH,
      payload: { kind: "time.cron", source: "test", dedupeKey: "ev-2", payload: { topic: "release" } },
    });
    assert.equal(dupe.json().inserted, false);
    assert.equal(dupe.json().event.eventId, direct.json().event.eventId);

    // run-now waits for the envelope and the run's artifact is sliced through the API.
    const runNow = await server.app.inject({
      method: "POST",
      url: `/api/v1/runtime/triggers/${rule.ruleId}/run-now?waitMs=5000`,
      headers: AUTH,
    });
    assert.equal(runNow.statusCode, 200);
    assert.equal(runNow.json().envelope.status, "succeeded");
    const runId = runNow.json().runId;

    const runs = await server.app.inject({ method: "GET", url: "/api/v1/runtime/runs" });
    assert.equal(runs.statusCode, 200);
    assert.ok(runs.json().runs.some((entry: { runId: string }) => entry.runId === runId));

    const slice = await server.app.inject({
      method: "GET",
      url: `/api/v1/runtime/runs/${runId}/artifacts/out.txt?offsetLines=1&maxLines=2`,
    });
    assert.equal(slice.statusCode, 200);
    assert.equal(slice.json().returnedLines, 2);
    assert.equal(slice.json().text, "line2\nline3");
    assert.equal(slice.json().truncated, true);

    const missingSlice = await server.app.inject({
      method: "GET",
      url: `/api/v1/runtime/runs/${runId}/artifacts/nope.txt`,
    });
    assert.equal(missingSlice.statusCode, 404);

    const deleted = await server.app.inject({
      method: "DELETE",
      url: `/api/v1/runtime/triggers/${rule.ruleId}`,
      headers: AUTH,
    });
    assert.equal(deleted.statusCode, 200);
    assert.equal((await server.app.inject({ method: "GET", url: "/api/v1/runtime/triggers" })).json().rules.length, 0);
  } finally {
    await server.close();
  }
});

test("cancel kills a live run; dead letters requeue; approvals exit and resume", async () => {
  const blocking: OneShotWorker = async (ctx) => {
    await new Promise<void>((resolve) => {
      if (ctx.signal.aborted) resolve();
      else ctx.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    return { status: "succeeded", summary: "unreachable" };
  };
  const server = await startServer({ worker: blocking });
  try {
    const rule = server.host.createTriggerRule({
      name: "blocker",
      eventKind: "time.cron",
      objectiveTemplate: "block",
    });
    const started = await server.app.inject({
      method: "POST",
      url: `/api/v1/runtime/triggers/${rule.ruleId}/run-now`,
      headers: AUTH,
    });
    const runId = started.json().runId;
    assert.ok((await server.app.inject({ method: "GET", url: "/api/v1/runtime/overview" }))
      .json().activeRuns.some((run: { runId: string }) => run.runId === runId));

    const cancelled = await server.app.inject({
      method: "POST",
      url: `/api/v1/runtime/runs/${runId}/cancel`,
      headers: AUTH,
    });
    assert.equal(cancelled.statusCode, 200);
    assert.equal(cancelled.json().envelope.status, "cancelled");

    const cancelUnknown = await server.app.inject({
      method: "POST",
      url: "/api/v1/runtime/runs/run_nope/cancel",
      headers: AUTH,
    });
    assert.equal(cancelUnknown.statusCode, 404);

    // Dead-letter a failed event through the store, then requeue it through the API.
    const dead = server.host.ingestEvent({ kind: "local.health_alert", source: "test", maxAttempts: 1 });
    const claimed = server.host.events.claimNext({
      routeTarget: "main_inbox", workerId: "test", leaseMs: 1_000, now: Date.now(),
    });
    assert.equal(claimed?.eventId, dead.event.eventId);
    server.host.events.fail(dead.event.eventId, claimed!.fencingToken, "boom", {}, Date.now());
    assert.equal(server.host.events.getEvent(dead.event.eventId)?.status, "dead_letter");

    const requeued = await server.app.inject({
      method: "POST",
      url: `/api/v1/runtime/events/${dead.event.eventId}/requeue`,
      headers: AUTH,
    });
    assert.equal(requeued.statusCode, 200);
    assert.equal(requeued.json().event.status, "queued");
    assert.equal(requeued.json().event.attempts, 0);
  } finally {
    await server.close();
  }
});

test("approval exit persists a checkpoint and approve resumes on a fresh worker", async () => {
  const seen: string[] = [];
  const worker: OneShotWorker = async (ctx) => {
    if (ctx.checkpoint === undefined) {
      throw new ApprovalRequired({ toolName: "bash", summary: "wants to deploy" });
    }
    seen.push(`resumed:${ctx.checkpoint.approvalId}`);
    return { status: "succeeded", summary: "approved write landed" };
  };
  const server = await startServer({ worker });
  try {
    const rule = server.host.createTriggerRule({
      name: "deployer",
      eventKind: "time.cron",
      objectiveTemplate: "deploy",
    });
    const runNow = await server.app.inject({
      method: "POST",
      url: `/api/v1/runtime/triggers/${rule.ruleId}/run-now?waitMs=5000`,
      headers: AUTH,
    });
    assert.equal(runNow.json().envelope.status, "needs_approval");
    const approvalId = runNow.json().envelope.pendingApproval.approvalId;

    const pending = (await server.app.inject({ method: "GET", url: "/api/v1/runtime/overview" }))
      .json().pendingApprovals;
    assert.equal(pending.length, 1);
    assert.equal(pending[0].approvalId, approvalId);

    const badDecision = await server.app.inject({
      method: "POST",
      url: `/api/v1/runtime/approvals/${approvalId}/resolve`,
      headers: AUTH,
      payload: { decision: "maybe" },
    });
    assert.equal(badDecision.statusCode, 400);

    const approved = await server.app.inject({
      method: "POST",
      url: `/api/v1/runtime/approvals/${approvalId}/resolve`,
      headers: AUTH,
      payload: { decision: "approve" },
    });
    assert.equal(approved.statusCode, 200);
    assert.equal(approved.json().resolved, "approved");
    const resumedRunId = approved.json().runId;
    await waitFor(() => seen.length === 1);
    assert.equal(seen[0], `resumed:${approvalId}`);
    // The checkpoint was consumed before the fresh worker started: no replay is possible.
    const again = await server.app.inject({
      method: "POST",
      url: `/api/v1/runtime/approvals/${approvalId}/resolve`,
      headers: AUTH,
      payload: { decision: "approve" },
    });
    assert.equal(again.statusCode, 409);
    assert.equal((await server.app.inject({ method: "GET", url: "/api/v1/runtime/overview" }))
      .json().pendingApprovals.length, 0);
    assert.ok(resumedRunId !== runNow.json().runId);

    // A second approval cycle ending in reject consumes the checkpoint without a worker.
    const second = await server.app.inject({
      method: "POST",
      url: `/api/v1/runtime/triggers/${rule.ruleId}/run-now?waitMs=5000`,
      headers: AUTH,
    });
    const secondApproval = second.json().envelope.pendingApproval.approvalId;
    const denied = await server.app.inject({
      method: "POST",
      url: `/api/v1/runtime/approvals/${secondApproval}/resolve`,
      headers: AUTH,
      payload: { decision: "reject" },
    });
    assert.equal(denied.statusCode, 200);
    assert.equal(denied.json().resolved, "denied");
    assert.equal(seen.length, 1, "denied approval must not spawn a worker");
  } finally {
    await server.close();
  }
});

test("leases orphaned by a crashed process are reaped when the next host boots", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aster-runtime-reap-"));
  try {
    const dataDir = join(directory, "data");
    const workspaceDir = join(directory, "workspace");
    const first = openRuntimeHost({ dataDir, workspaceDir, reaperIntervalMs: 0, log: () => {} });
    const acquired = first.leases.acquire("browser:tab-1", "run-dead", 60_000, null, Date.now());
    assert.equal(acquired.ok, true);
    assert.equal(first.leases.list().length, 1);
    // A simulated crash: SQLite closes, the lease row survives, nobody released it.
    first.events.close();
    first.leases.close();
    first.receipts.close();
    first.triggerRules.close();

    const second = openRuntimeHost({ dataDir, workspaceDir, reaperIntervalMs: 0, log: () => {} });
    assert.equal(second.leases.list().length, 0, "boot sweep must clear the orphan lease");
    await second.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("tool output over the spill threshold persists to an artifact and returns a preview", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aster-spill-"));
  try {
    const store = new ArtifactStore(join(directory, "workspace"));
    const spill: ToolOutputSpill = {
      runId: "main",
      maxInlineChars: 8_192,
      previewChars: 2_048,
      store,
      exempt: (tool, args) => tool === "read"
        && args !== null && typeof args === "object"
        && typeof (args as { path?: unknown }).path === "string"
        && store.isInsideRuns(resolve(directory, "workspace", (args as { path: string }).path)),
    };

    const small: ToolExecutionResult = { output: [{ type: "text", text: "tiny" }] };
    assert.equal(applyToolOutputSpill(spill, "web_fetch", {}, small), small);

    const big = "x".repeat(40 * 1024);
    const spilled = applyToolOutputSpill(spill, "web_fetch", {}, {
      output: [{ type: "text", text: big }],
    });
    assert.notEqual(spilled, undefined);
    const text = (spilled as ToolExecutionResult).output?.[0];
    assert.equal(text?.type, "text");
    if (text?.type === "text") {
      assert.ok(text.text.includes("runs/main/artifacts/"));
      assert.ok(text.text.length < 3_000, `preview must stay bounded, got ${text.text.length}`);
    }
    const diagnostics = (spilled as ToolExecutionResult).diagnostics ?? [];
    assert.ok(diagnostics.some((d) => d.code === "TOOL_OUTPUT_SPILLED"));
    // The full body landed on disk untouched.
    const artifactDir = join(directory, "workspace", "runs", "main", "artifacts");
    const names = (await import("node:fs")).readdirSync(artifactDir);
    assert.equal(names.length, 1);
    assert.equal(readFileSync(join(artifactDir, names[0]!), "utf8"), big);

    // Errors and exempt read calls pass through identically.
    const errorResult: ToolExecutionResult = { isError: true, output: [{ type: "text", text: big }] };
    assert.equal(applyToolOutputSpill(spill, "web_fetch", {}, errorResult), errorResult);
    const artifactPath = join(artifactDir, names[0]!);
    const readResult: ToolExecutionResult = { output: [{ type: "text", text: big }] };
    assert.equal(
      applyToolOutputSpill(spill, "read", { path: artifactPath }, readResult),
      readResult,
    );

    // The governed registry applies the same mapping around a real tool execution.
    const extension = defineExtension({
      name: "big-tools",
      tools: [defineTool({
        name: "big_output",
        description: "returns a huge string",
        parameters: obj({}),
        execute: async () => ({ output: [{ type: "text", text: big }] }),
      })],
    });
    const registry = createToolRegistry([extension], { spill, log: () => {} });
    const tool = registry.snapshot().tools().map((entry) => entry.tool).find((t) => t.name === "big_output")!;
    const api = {
      conversationId: "conv",
      taskId: "task",
      callId: "call-1",
      executeTool: async () => { throw new Error("unused"); },
      agent: async () => { throw new Error("unused"); },
    } as unknown as ToolExecutionApi;
    const context = {} as unknown as Parameters<typeof tool.execute>[2];
    const result = await tool.execute({}, api, context);
    assert.ok((result as ToolExecutionResult).output?.[0]?.type === "text");
    const first = (result as ToolExecutionResult).output![0]!;
    assert.ok("text" in first && first.text.includes("runs/main/artifacts/"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("runtime routes answer 503 when the host is not wired", async () => {
  const server = await startServer({ withRuntime: false });
  try {
    const overview = await server.app.inject({ method: "GET", url: "/api/v1/runtime/overview" });
    assert.equal(overview.statusCode, 503);
    assert.equal(overview.json().error.code, "RUNTIME_NOT_CONFIGURED");
    const triggers = await server.app.inject({ method: "GET", url: "/api/v1/runtime/triggers" });
    assert.equal(triggers.statusCode, 503);
  } finally {
    await server.close();
  }
});
