import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTool, Harness, MemoryStorage, type LiveState } from "@earendil-works/pi-durable";
import { SseEventStore } from "../src/http/event-store.js";
import { EventHub } from "../src/http/events.js";
import {
  attachLiveStreamBridge,
  extractLiveStreamSnapshot,
  type LiveStreamSnapshot,
} from "../src/http/live-stream.js";

const context = BACKGROUND_CONTEXT;

test("extractLiveStreamSnapshot projects text/thinking/tools safely without leaking raw tool output", () => {
  const empty = extractLiveStreamSnapshot(undefined);
  assert.deepEqual(empty, {
    running: false,
    text: "",
    thinking: "",
    tools: [],
    compacting: false,
  });

  const live = {
    run: { taskId: 1 as never, inputs: [], turns: 1 },
    generation: {
      attempt: 1,
      message: {
        role: "assistant",
        provider: "faux",
        model: "faux-1",
        content: [
          { type: "thinking", thinking: "Step 1..." },
          { type: "text", text: "Hello " },
          { type: "text", text: "world" },
        ],
      },
    },
    tools: [
      {
        callId: "c1",
        name: "bash",
        status: "running",
        output: "SECRET_TOKEN=should_never_leak",
        details: { raw: "secret" },
      },
      {
        callId: "c2",
        name: "write",
        status: "sleeping",
      },
    ],
    compactions: [{ taskId: 2 as never, trigger: "threshold", blocking: false, attempt: 1 }],
  } as unknown as LiveState;

  const snap = extractLiveStreamSnapshot(live);
  assert.equal(snap.running, true);
  assert.equal(snap.text, "Hello world");
  assert.equal(snap.thinking, "Step 1...");
  assert.equal(snap.model, "faux-1");
  assert.equal(snap.compacting, true);
  assert.deepEqual(snap.tools, [
    { callId: "c1", name: "bash", status: "running" },
    { callId: "c2", name: "write", status: "sleeping" },
  ]);
  assert.equal(JSON.stringify(snap).includes("SECRET_TOKEN"), false);
});

test("attachLiveStreamBridge broadcasts ephemeral live.stream events over EventHub without persisting to SseEventStore", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-live-stream-"));
  const faux = fauxProvider({ provider: "faux" });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("slow_echo", { value: "hi" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Final streamed answer."),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);

  const slowEcho = defineTool({
    name: "slow_echo",
    description: "Echo after a brief pause.",
    parameters: Type.Object({ value: Type.String() }, { additionalProperties: false }),
    execute: async (args) => {
      await delay(60);
      return { output: [{ type: "text", text: `echo:${args.value}` }] };
    },
  });

  const registry = createRegistry();
  registry.install(defineExtension({ name: "test-echo", tools: [slowEcho] }));

  const hub = new EventHub(() => {});
  const sseStore = new SseEventStore(join(dir, "sse.sqlite"));
  hub.attachStore(sseStore);

  const liveEvents: LiveStreamSnapshot[] = [];
  const origBroadcast = hub.broadcast.bind(hub);
  hub.broadcast = (event, data) => {
    if (event === "live.stream") {
      liveEvents.push(data as LiveStreamSnapshot);
    }
    origBroadcast(event, data);
  };

  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  try {
    const root = await harness.root(context, {
      agent: { model: { provider: "faux", modelId: "faux-1" } },
    });
    const bridge = await attachLiveStreamBridge(root, hub, context);
    try {
      assert.equal(bridge.current().running, false);

      harness.resume();
      const submission = await root.submit({
        type: "input",
        content: "Run slow_echo",
        requestId: "req-live-1",
      }, context);
      const settled = await submission.wait(context);
      assert.equal(settled.status, "done");

      // Let the final idle watch frame flush.
      const deadline = Date.now() + 2_000;
      while (bridge.current().running && Date.now() < deadline) {
        await delay(20);
      }

      assert.ok(liveEvents.length >= 2, `expected multiple live.stream updates, got ${liveEvents.length}`);
      assert.ok(liveEvents.some((s) => s.running === true), "must observe running=true");
      assert.ok(
        liveEvents.some((s) => s.tools.some((t) => t.name === "slow_echo")),
        "must observe tool slot progress",
      );
      assert.equal(bridge.current().running, false, "must return to idle at end of run");
      assert.equal(sseStore.latestId(), 0, "live.stream events must remain ephemeral (never persisted to SseEventStore)");
    } finally {
      await bridge.stop();
    }
  } finally {
    await harness.close(context);
    hub.close();
    sseStore.close();
    await rm(dir, { recursive: true, force: true });
  }
});
