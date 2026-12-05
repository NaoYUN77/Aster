import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { WebConfig } from "../src/config.js";
import { EvalCaptureStore, redactSecrets } from "../src/evals/capture-store.js";
import type { EvalCaptureRecord } from "../src/evals/capture-store.js";
import { EventHub } from "../src/http/events.js";
import { createWebServer } from "../src/http/server.js";
import { WebRequestStore } from "../src/http/store.js";
import { RequestWorker } from "../src/http/worker.js";
import { fakeAgent, fixtureSelection, message } from "./http-testkit.js";

// Secret-shaped fixtures are built at runtime so no real-looking token sits in the diff.
const FAKE_OPENAI_KEY = `sk-${"a1B2c3".repeat(6)}`;
const FAKE_GH_PAT = `ghp_${"Z9".repeat(20)}`;
const FAKE_GOOGLE_KEY = `AIza${ "q1w2e3".repeat(6)}`;
const FAKE_SLACK = `xoxb-${"n8m2".repeat(8)}`;
const FAKE_TG = `123456789:${"t5u6".repeat(10)}`;

// ------------------------------------------------------------ redaction

test("redactSecrets masks key-shaped values but keeps prose intact", () => {
  const messy = [
    `use ${FAKE_OPENAI_KEY} to auth`,
    `github gave ${FAKE_GH_PAT}`,
    `google ${FAKE_GOOGLE_KEY}`,
    `slack ${FAKE_SLACK}`,
    `tg ${FAKE_TG}`,
    `Authorization: Bearer ${"eyJ" + "h8k2".repeat(8)}`,
  ].join("\n");
  const out = redactSecrets(messy);
  for (const secret of [FAKE_OPENAI_KEY, FAKE_GH_PAT, FAKE_GOOGLE_KEY, FAKE_SLACK, FAKE_TG]) {
    assert.ok(!out.includes(secret), `secret leaked: ${secret.slice(0, 8)}…`);
  }
  assert.match(out, /Bearer \[REDACTED\]/);
  // Ordinary prose mentioning the words survives.
  const prose = redactSecrets("the deploy token rotation is tomorrow at noon");
  assert.equal(prose, "the deploy token rotation is tomorrow at noon");
});

test("redactSecrets masks apiKey/secret/password/token JSON and key=value forms", () => {
  const jsonLike = `{"apiKey": "topsecretvalue123", "nested": {"password": "hunter2pw"}}`;
  const out = redactSecrets(jsonLike);
  assert.ok(!out.includes("topsecretvalue123"));
  assert.ok(!out.includes("hunter2pw"));
  assert.match(out, /"apiKey": ?"\[REDACTED\]"/);
  const kv = redactSecrets("connect with api_key=ZZ99cc77dd55 and go");
  assert.ok(!kv.includes("ZZ99cc77dd55"));
});

// ------------------------------------------------------------ store

test("EvalCaptureStore saves, lists with filters, gets and removes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aster-evalcap-"));
  try {
    const store = new EvalCaptureStore(directory);
    const bad = await store.save({
      verdict: "bad",
      tags: ["too_verbose"],
      note: "an essay for a simple question",
      userInput: "what time is it",
      assistantOutput: "lorem ".repeat(500),
      metrics: { latencyMs: 1200, inputTokens: 100, outputTokens: 900 },
    });
    const good = await store.save({ verdict: "good", tags: ["great_answer"], userInput: "hi" });
    const plain = await store.save({ verdict: "bad" });

    assert.match(bad.id, /^cap_[a-f0-9]{32}$/);
    assert.ok(bad.capturedAt.length > 0);

    const all = await store.list();
    assert.equal(all.length, 3);
    assert.deepEqual(await store.list({ verdict: "bad" }), await store.list().then((items) => items.filter((i) => i.verdict === "bad")));
    const tagged = await store.list({ tag: "too_verbose" });
    assert.equal(tagged.length, 1);
    assert.equal(tagged[0]?.id, bad.id);
    const combo = await store.list({ verdict: "good", tag: "too_verbose" });
    assert.equal(combo.length, 0);
    assert.equal(good.verdict, "good");
    assert.equal(plain.tags, undefined);

    assert.equal((await store.get(bad.id))?.note, "an essay for a simple question");
    assert.equal(await store.get("cap_doesnotexist"), undefined);
    assert.equal(await store.get("../escape"), undefined);

    assert.equal(await store.remove(bad.id), true);
    assert.equal(await store.remove(bad.id), false);
    assert.equal((await store.list()).length, 2);
    store.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("EvalCaptureStore redacts secrets across every free-text field", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aster-evalcap-"));
  try {
    const store = new EvalCaptureStore(directory);
    const record = await store.save({
      verdict: "bad",
      note: `it echoed ${FAKE_OPENAI_KEY}`,
      userInput: `my key is ${FAKE_GH_PAT}`,
      assistantOutput: `sure, here: ${FAKE_SLACK}`,
      memorySnapshot: `remember token ${FAKE_TG}`,
      recentMessages: [{ role: "user", text: `Bearer ${"ey" + "q9w8".repeat(9)}` }],
      toolCalls: [{ name: "http_request", args: { headers: { authorization: `Bearer ${FAKE_OPENAI_KEY}` }, url: "https://api.example.com" } }],
    });
    const blob = JSON.stringify(record);
    for (const secret of [FAKE_OPENAI_KEY, FAKE_GH_PAT, FAKE_SLACK, FAKE_TG]) {
      assert.ok(!blob.includes(secret), `redaction missed a secret in ${record.id}`);
    }
    assert.ok(!blob.includes("q9w8"), "bearer token in recentMessages survived");
    const onDisk = await store.get(record.id);
    assert.ok(!JSON.stringify(onDisk).includes(FAKE_OPENAI_KEY), "disk copy is redacted too");
    store.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ HTTP routes

async function startServer(options: { memoryDir?: string } = {}) {
  const fixture = await fixtureSelection();
  const directory = await mkdtemp(join(tmpdir(), "aster-evalcap-http-"));
  const store = new WebRequestStore(join(directory, "web.sqlite"));
  const captures = new EvalCaptureStore(directory);
  const hub = new EventHub(() => {});
  const config: WebConfig = {
    port: 0,
    host: "127.0.0.1",
    allowedOrigins: [],
    staticDir: join(directory, "web-dist"),
    trustProxy: false,
  };
  const historyPage = {
    messages: [
      message({ id: "41", role: "user", text: "archive the downloads folder", createdAt: 1 }),
      message({
        id: "42",
        text: "Done — archived to downloads.tar.",
        createdAt: 2,
        requestId: "req-xyz",
        model: { id: "opencode-go/deepseek-v4.1-flash", label: "m", provider: "magpie" },
      }),
      message({ id: "43", role: "assistant", text: "", createdAt: 3, tool: { name: "bash", status: "done" } }),
    ],
    nextCursor: null,
    hasMore: false,
  };
  const agent = fakeAgent({
    service: fixture.service,
    reply: async () => "ok",
    history: async () => historyPage,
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
    evals: {
      store: captures,
      ...(options.memoryDir === undefined ? {} : { memoryDir: options.memoryDir }),
    },
    log: () => {},
  });
  return {
    app,
    captures,
    async close() {
      await app.close();
      await worker.stop();
      hub.close();
      store.close();
      captures.close();
      await rm(fixture.directory, { recursive: true, force: true });
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("POST /api/v1/evals/captures validates the verdict and tags", async () => {
  const server = await startServer();
  try {
    const missing = await server.app.inject({
      method: "POST", url: "/api/v1/evals/captures", headers: { "x-aster-client": "test" },
      payload: {},
    });
    assert.equal(missing.statusCode, 400);
    const badTag = await server.app.inject({
      method: "POST", url: "/api/v1/evals/captures", headers: { "x-aster-client": "test" },
      payload: { verdict: "bad", tags: ["nonsense_tag"] },
    });
    assert.equal(badTag.statusCode, 400);
    const csrf = await server.app.inject({
      method: "POST", url: "/api/v1/evals/captures",
      payload: { verdict: "bad" },
    });
    assert.equal(csrf.statusCode, 403, "mutating calls need the client marker");
  } finally {
    await server.close();
  }
});

test("capture lifecycle over HTTP: create, enrich, list, filter, delete", async () => {
  const server = await startServer();
  try {
    const created = await server.app.inject({
      method: "POST", url: "/api/v1/evals/captures", headers: { "x-aster-client": "test" },
      payload: { verdict: "bad", tags: ["wrong_tool", "other"], note: "used bash instead of read" },
    });
    assert.equal(created.statusCode, 201);
    const { capture } = created.json<{ capture: EvalCaptureRecord }>();
    assert.match(capture.id, /^cap_/);
    assert.equal(capture.verdict, "bad");
    assert.deepEqual(capture.tags, ["wrong_tool", "other"]);

    const listed = await server.app.inject({ method: "GET", url: "/api/v1/evals/captures" });
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.json<{ items: EvalCaptureRecord[] }>().items.length, 1);

    const filtered = await server.app.inject({ method: "GET", url: "/api/v1/evals/captures?verdict=bad&tag=wrong_tool" });
    assert.equal(filtered.json<{ items: EvalCaptureRecord[] }>().items.length, 1);
    const empty = await server.app.inject({ method: "GET", url: "/api/v1/evals/captures?verdict=good" });
    assert.equal(empty.json<{ items: EvalCaptureRecord[] }>().items.length, 0);
    const badQuery = await server.app.inject({ method: "GET", url: "/api/v1/evals/captures?verdict=meh" });
    assert.equal(badQuery.statusCode, 400);

    const deleted = await server.app.inject({
      method: "DELETE", url: `/api/v1/evals/captures/${capture.id}`, headers: { "x-aster-client": "test" },
    });
    assert.equal(deleted.statusCode, 200);
    assert.deepEqual(deleted.json(), { ok: true });
    const again = await server.app.inject({
      method: "DELETE", url: `/api/v1/evals/captures/${capture.id}`, headers: { "x-aster-client": "test" },
    });
    assert.equal(again.statusCode, 404);
  } finally {
    await server.close();
  }
});

test("POST with a messageId enriches from transcript history and MEMORY.md", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aster-evalcap-mem-"));
  await writeFile(join(directory, "MEMORY.md"), `# Core\n\n- deploy target prod, key ends with ${FAKE_OPENAI_KEY}\n`);
  const server = await startServer({ memoryDir: directory });
  try {
    const created = await server.app.inject({
      method: "POST", url: "/api/v1/evals/captures", headers: { "x-aster-client": "test" },
      payload: { verdict: "bad", tags: ["too_eager"], messageId: "42", note: "did it without asking" },
    });
    assert.equal(created.statusCode, 201);
    const { capture } = created.json<{ capture: EvalCaptureRecord }>();
    assert.equal(capture.userInput, "archive the downloads folder");
    assert.equal(capture.assistantOutput, "Done — archived to downloads.tar.");
    assert.equal(capture.model, "opencode-go/deepseek-v4.1-flash");
    assert.deepEqual(capture.toolCalls, [{ name: "bash", status: "done" }]);
    assert.ok((capture.recentMessages?.length ?? 0) > 0);
    assert.match(capture.memorySnapshot ?? "", /deploy target prod/);
    assert.ok(!(capture.memorySnapshot ?? "").includes(FAKE_OPENAI_KEY), "memory snapshot is redacted");
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("evals routes answer 503 when the capture store is not configured", async () => {
  const fixture = await fixtureSelection();
  const directory = await mkdtemp(join(tmpdir(), "aster-evalcap-off-"));
  const store = new WebRequestStore(join(directory, "web.sqlite"));
  const hub = new EventHub(() => {});
  const agent = fakeAgent({ service: fixture.service, reply: async () => "ok" });
  const worker = new RequestWorker({ store, hub, ownerId: "owner", agent });
  const app = await createWebServer({
    config: { port: 0, host: "127.0.0.1", allowedOrigins: [], staticDir: join(directory, "web-dist"), trustProxy: false },
    ownerId: "owner", version: "test", store, hub, worker,
    agent,
    modelService: fixture.service, modelVersion: () => 0, log: () => {},
  });
  try {
    const post = await app.inject({
      method: "POST", url: "/api/v1/evals/captures", headers: { "x-aster-client": "test" },
      payload: { verdict: "bad" },
    });
    assert.equal(post.statusCode, 503);
    const get = await app.inject({ method: "GET", url: "/api/v1/evals/captures" });
    assert.equal(get.statusCode, 503);
  } finally {
    await app.close();
    await worker.stop();
    hub.close();
    store.close();
    await rm(fixture.directory, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  }
});
