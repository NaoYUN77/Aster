import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { WebConfig } from "../src/config.js";
import { SseEventStore } from "../src/http/event-store.js";
import { EventHub } from "../src/http/events.js";
import { createWebServer } from "../src/http/server.js";
import { WebRequestStore } from "../src/http/store.js";
import { RequestWorker } from "../src/http/worker.js";
import { fakeAgent, fixtureSelection } from "./http-testkit.js";

/**
 * Spec 02 HTTP-level acceptance: real listener, real SSE stream, real cursor replay.
 * Complements the unit-level store/hub tests with the actual wire behavior.
 */
async function startServer(options: { tailscaleAllowedUser?: string } = {}) {
  const fixture = await fixtureSelection();
  const directory = await mkdtemp(join(tmpdir(), "aster-sse-http-"));
  const store = new WebRequestStore(join(directory, "web.sqlite"));
  const sseStore = new SseEventStore(join(directory, "web.sqlite"));
  const hub = new EventHub(() => {});
  hub.attachStore(sseStore);
  const config: WebConfig = {
    port: 0,
    host: "127.0.0.1",
    allowedOrigins: ["tauri://localhost"],
    staticDir: join(directory, "web-dist"),
    trustProxy: false,
    ...(options.tailscaleAllowedUser === undefined
      ? {}
      : { tailscaleAllowedUser: options.tailscaleAllowedUser }),
  };
  const agent = fakeAgent({
    service: fixture.service,
    reply: async (request) => `reply:${request.text}`,
    history: async () => ({ messages: [], nextCursor: null, hasMore: false }),
  });
  const worker = new RequestWorker({ store, hub, ownerId: "owner", agent });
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
    log: () => {},
  });
  const url = await app.listen({ port: 0, host: "127.0.0.1" });
  return {
    app, url, hub, sseStore, store, worker,
    async close() {
      await app.close();
      await worker.stop();
      hub.close();
      sseStore.close();
      store.close();
      await rm(fixture.directory, { recursive: true, force: true });
      await rm(directory, { recursive: true, force: true });
    },
  };
}

/** 读取 SSE 流的前 maxEvents 个事件帧后断开。 */
async function readSseEvents(url: string, init: RequestInit, maxEvents: number, timeoutMs = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const frames: { event: string; data: string; id?: string }[] = [];
    while (frames.length < maxEvents) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx = buffer.indexOf("\n\n");
      while (idx !== -1) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (!block.startsWith(":")) {
          const frame: { event: string; data: string; id?: string } = { event: "message", data: "" };
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) frame.event = line.slice(6).trim();
            else if (line.startsWith("data:")) frame.data += line.slice(5).trim();
            else if (line.startsWith("id:")) frame.id = line.slice(3).trim();
          }
          frames.push(frame);
        }
        idx = buffer.indexOf("\n\n");
      }
    }
    return frames;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

test("spec02 acceptance: SSE replay after cursor returns pending events and skips resolved approvals", async () => {
  const server = await startServer();
  try {
    //  baseline：事件 1 在断开前已送达
    server.hub.broadcast("host.message", { message: { id: "m1", text: "before disconnect" }, source: "routine" });
    const baseline = server.sseStore.latestId();

    // 断线期间：1 条 host.message + 1 条挂起审批 + 1 条已解决审批
    server.hub.broadcast("host.message", { message: { id: "m2", text: "during outage" }, source: "watch" });
    server.hub.broadcast("approval.requested", { id: "ap-pending", toolName: "bash" });
    server.hub.broadcast("approval.requested", { id: "ap-resolved", toolName: "write" });
    server.hub.broadcast("approval.resolved", { id: "ap-resolved", decision: "deny" });

    // 重连带 Last-Event-ID —— 快照第一帧
    const frames = await readSseEvents(`${server.url}/api/v1/events`, {
      headers: { "Last-Event-ID": String(baseline), Accept: "text/event-stream" },
    }, 4);

    const snapshot = frames.find((f) => f.event === "snapshot")!;
    assert.ok(snapshot, "snapshot frame must arrive first");
    const snapData = JSON.parse(snapshot.data);
    assert.equal(snapData.latestEventId, server.sseStore.latestId());

    const replayed = frames.filter((f) => f.event !== "snapshot" && f.data !== "");
    const types = replayed.map((f) => {
      const parsed = JSON.parse(f.data);
      return `${f.event}:${parsed.id ?? parsed.message?.id}`;
    });
    //  pending 审批与 host.message 必须补推
    assert.ok(types.some((t) => t.includes("ap-pending")), JSON.stringify(types));
    assert.ok(types.some((t) => t.includes("m2")), JSON.stringify(types));
    //  已解决审批的 request 帧绝不重推
    assert.ok(!types.some((t) => t.includes("ap-resolved") && !t.startsWith("approval.resolved")), JSON.stringify(types));
    //  补推帧带 id 与 replayed 标记
    for (const frame of replayed) {
      assert.ok(frame.id, `frame ${frame.event} must carry cursor id`);
      assert.equal(JSON.parse(frame.data).replayed, true);
    }
    assert.ok(replayed.length >= 3, `expected at least 3 replay frames, got ${replayed.length}: ${JSON.stringify(frames.map((f) => f.event))}`);
  } finally {
    await server.close();
  }
});

test("spec02 acceptance: /events/poll returns same filtered stream shape", async () => {
  const server = await startServer();
  try {
    server.hub.broadcast("host.message", { message: { id: "m1", text: "hello" }, source: "reminder" });
    const baseline = server.sseStore.latestId();
    server.hub.broadcast("approval.requested", { id: "ap-x", toolName: "write" });
    server.hub.broadcast("approval.resolved", { id: "ap-x", decision: "deny" });
    server.hub.broadcast("credential.request", { requestId: "cr-1", slug: "github" });

    const response = await fetch(`${server.url}/api/v1/events/poll?after=${baseline}`);
    assert.equal(response.status, 200);
    const body = await response.json() as { latestEventId: number; events: { event: string; data: string }[] };
    assert.equal(body.latestEventId, server.sseStore.latestId());
    const events = body.events.map((e) => `${e.event}`);
    assert.ok(!events.includes("approval.requested"), "resolved approval must be filtered");
    assert.ok(events.includes("approval.resolved"));
    assert.ok(events.includes("credential.request"));

    const bad = await fetch(`${server.url}/api/v1/events/poll`);
    assert.equal(bad.status, 400);
  } finally {
    await server.close();
  }
});

test("spec02 acceptance: tailscale identity pin rejects mismatched login with 403", async () => {
  const server = await startServer({ tailscaleAllowedUser: "owner@example.com" });
  try {
    const noHeader = await fetch(`${server.url}/api/v1/messages`);
    assert.equal(noHeader.status, 403);
    const wrong = await fetch(`${server.url}/api/v1/messages`, {
      headers: { "tailscale-user-login": "intruder@example.com" },
    });
    assert.equal(wrong.status, 403);
    const right = await fetch(`${server.url}/api/v1/messages`, {
      headers: { "tailscale-user-login": "owner@example.com" },
    });
    assert.equal(right.status, 200);
    // health 不受门禁影响（tailscale serve/监控探测用）
    const health = await fetch(`${server.url}/api/v1/health`);
    assert.equal(health.status, 200);
    const healthBody = await health.json() as { ok: boolean; serverTime: string; latestEventId: number };
    assert.equal(healthBody.ok, true);
    assert.equal(typeof healthBody.serverTime, "string");
    assert.equal(typeof healthBody.latestEventId, "number");
  } finally {
    await server.close();
  }
});
