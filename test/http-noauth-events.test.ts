import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readWebConfig } from "../src/config.js";
import { SseEventStore } from "../src/http/event-store.js";
import { EventHub } from "../src/http/events.js";

test("spec02: SSE cursor store persists notification events and filters resolved approvals", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-ssestore-"));
  try {
    const store = new SseEventStore(join(dir, "web.sqlite"));
    const first = store.append("host.message", { text: "routine done", source: "routine" });
    const second = store.append("approval.requested", { id: "ap-1", toolName: "bash" });
    const third = store.append("approval.requested", { id: "ap-2", toolName: "write" });
    store.append("approval.resolved", { id: "ap-2", decision: "deny" });
    const fifth = store.append("credential.request", { requestId: "cr-1", slug: "github" });
    assert.equal(store.latestId(), fifth);

    // Replaying after `first` returns the pending approval and the credential request but
    // skips ap-2, which already has a resolution — a resolved approval must never re-notify.
    const replayed = store.after(first);
    const types = replayed.map((row) => `${row.eventType}:${(row.payload as { id?: string; requestId?: string }).id ?? (row.payload as { requestId?: string }).requestId}`);
    assert.ok(types.includes("approval.requested:ap-1"), JSON.stringify(types));
    assert.ok(!types.includes("approval.requested:ap-2"), JSON.stringify(types));
    assert.ok(types.includes("credential.request:cr-1"), JSON.stringify(types));
    // The resolution rows themselves still replay so late clients can clear their UI state.
    assert.ok(replayed.some((row) => row.eventType === "approval.resolved"));
    assert.ok(replayed.every((row) => row.id > first));

    store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("spec02: hub attaches cursor ids to persisted events and replayAfter marks them replayed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-ssehub-"));
  try {
    const store = new SseEventStore(join(dir, "web.sqlite"));
    const hub = new EventHub(() => {});
    hub.attachStore(store);
    const frames: string[] = [];
    const res = {
      write(chunk: string) { frames.push(chunk); return true; },
      on() {},
      end() {},
      writableEnded: false,
      destroyed: false,
    };
    hub.add(res as never);
    hub.broadcast("host.message", { text: "hello", source: "reminder" });
    hub.broadcast("queue.changed", { items: [] });
    const hostFrame = frames.find((f) => f.includes("host.message"))!;
    assert.match(hostFrame, /^id: \d+\nevent: host\.message/m);
    const queueFrame = frames.find((f) => f.includes("queue.changed"))!;
    assert.ok(!queueFrame.startsWith("id:"), "non-notification events carry no cursor id");

    // Replay marks payloads with replayed: true.
    const replayFrames: string[] = [];
    const res2 = {
      write(chunk: string) { replayFrames.push(chunk); return true; },
      on() {},
      end() {},
      writableEnded: false,
      destroyed: false,
    };
    const count = hub.replayAfter(res2 as never, 0);
    assert.equal(count, 1);
    assert.match(replayFrames.join(""), /"replayed":true/);
    hub.close();
    store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("spec02: web config defaults to loopback and refuses unsafe binds without opt-in", () => {
  const defaults = readWebConfig({});
  assert.equal(defaults.host, "127.0.0.1");
  assert.equal(defaults.tailscaleAllowedUser, undefined);
  assert.throws(
    () => readWebConfig({ WEB_HOST: "0.0.0.0" }),
    /ASTER_ALLOW_UNSAFE_BIND/,
  );
  const explicit = readWebConfig({ WEB_HOST: "0.0.0.0", ASTER_ALLOW_UNSAFE_BIND: "1" });
  assert.equal(explicit.host, "0.0.0.0");
  const pinned = readWebConfig({ ASTER_TAILSCALE_ALLOWED_USER: "owner@example.com" });
  assert.equal(pinned.tailscaleAllowedUser, "owner@example.com");
});
