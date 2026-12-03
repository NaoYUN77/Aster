import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { openAgent } from "../src/agent.js";
import { readConfig } from "../src/config.js";
import { withMemoryOff } from "./support/memory-off.js";

function config(dataDir: string) {
  return withMemoryOff(readConfig({
    WEB_OWNER_ID: "1",
    MODEL_PROVIDER: "openai",
    MODEL_ID: "faux-1",
    OPENAI_API_KEY: "offline-test",
    DATA_DIR: dataDir,
  }));
}

function webConfig(dataDir: string) {
  return withMemoryOff(readConfig({
    WEB_OWNER_ID: "owner",
    MODEL_PROVIDER: "openai",
    MODEL_ID: "faux-1",
    MODEL_FALLBACKS: "openai:faux-2",
    OPENAI_API_KEY: "offline-test",
    DATA_DIR: dataDir,
  }));
}

test("history reads the durable transcript, projects messages and pages by entry cursor", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aster-history-"));
  const faux = fauxProvider({ provider: "openai" });
  const models = createModels();
  models.setProvider(faux.provider);
  let app: Awaited<ReturnType<typeof openAgent>> | undefined;
  const signal = new AbortController().signal;
  try {
    faux.setResponses([
      fauxAssistantMessage("first answer"),
      fauxAssistantMessage("second answer"),
      fauxAssistantMessage("third answer"),
    ]);
    app = await openAgent(config(directory), models);
    const ask = (id: string, text: string) => app!.reply({
      requestId: `web:test:${id}`,
      conversationId: "owner",
      senderId: "1",
      text,
    }, signal);
    assert.equal(await ask("1", "first question"), "first answer");
    // The same request id replays the settled turn instead of appending a second user entry.
    assert.equal(await ask("1", "first question"), "first answer");
    const replayHistory = await app.history({ limit: 10 });
    assert.equal(replayHistory.messages.filter(
      (message) => message.role === "user" && message.text === "first question",
    ).length, 1);
    assert.equal(await ask("2", "second question"), "second answer");
    assert.equal(await ask("3", "third question"), "third answer");

    const latest = await app.history({ limit: 10 });
    assert.equal(latest.hasMore, false);
    assert.equal(latest.nextCursor, null);
    assert.deepEqual(latest.messages.map((message) => [message.role, message.text]), [
      ["user", "first question"],
      ["assistant", "first answer"],
      ["user", "second question"],
      ["assistant", "second answer"],
      ["user", "third question"],
      ["assistant", "third answer"],
    ]);
    for (const message of latest.messages) {
      assert.ok(message.createdAt > 0, "every projected message has a timestamp");
      assert.ok(/^\d+$/.test(message.id), "the durable entry id is the message id");
      assert.equal(message.clientMessageId, null, "the agent does not know web request rows");
    }
    assert.deepEqual(latest.messages.map((message) => message.requestId), [
      "web:test:1",
      "web:test:1",
      "web:test:2",
      "web:test:2",
      "web:test:3",
      "web:test:3",
    ], "both the input and its answer carry the request id from durable submissions");
    const assistant = latest.messages.find((message) => message.role === "assistant")!;
    assert.equal(assistant.model?.provider, "openai");
    assert.equal(assistant.model?.id, "faux-1");
    assert.equal(assistant.status, "complete");
    assert.equal(assistant.errorCode, null);

    // Two newest messages, with an older page behind a stable cursor.
    const firstPage = await app.history({ limit: 2 });
    assert.equal(firstPage.messages.length, 2);
    assert.equal(firstPage.hasMore, true);
    assert.ok(firstPage.nextCursor !== null);
    assert.deepEqual(firstPage.messages.map((message) => message.text), ["third question", "third answer"]);

    const seen = [...firstPage.messages];
    let cursor: string | null = firstPage.nextCursor;
    while (cursor !== null) {
      const page = await app.history({ limit: 2, before: cursor });
      assert.ok(page.messages.length > 0);
      seen.unshift(...page.messages);
      cursor = page.nextCursor;
    }
    assert.deepEqual(seen.map((message) => [message.role, message.text]), latest.messages
      .map((message) => [message.role, message.text]));
    assert.equal(new Set(seen.map((message) => message.id)).size, seen.length, "pages do not repeat entries");

    await assert.rejects(app.history({ before: "not-a-cursor" }), (error: unknown) =>
      (error as { code?: string }).code === "INVALID_REQUEST");
  } finally {
    await app?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("host messages are durable, key-idempotent and survive a restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aster-history-host-"));
  let app: Awaited<ReturnType<typeof openAgent>> | undefined;
  try {
    const firstFaux = fauxProvider({ provider: "openai", models: [{ id: "faux-1" }, { id: "faux-2" }] });
    const firstModels = createModels();
    firstModels.setProvider(firstFaux.provider);
    app = await openAgent(webConfig(directory), firstModels);
    const first = await app.hostMessage({ text: "提醒：喝水", source: "reminder", key: "reminder:1" });
    const replay = await app.hostMessage({ text: "提醒：喝水", source: "reminder", key: "reminder:1" });
    assert.equal(replay.id, first.id, "the same key returns the stored row");
    assert.equal(first.role, "system");
    assert.equal(first.model, null);
    assert.equal(first.requestId, null);
    const history = await app.history({ limit: 10 });
    assert.deepEqual(history.messages.map((message) => [message.role, message.text]), [
      ["system", "提醒：喝水"],
    ]);
    assert.equal(firstFaux.state.callCount, 0, "a host message does not call a model");
    await app.close();
    app = undefined;

    // A restart rebuilds the key index from the transcript: replaying the same notification must
    // not append a second row.
    const secondFaux = fauxProvider({ provider: "openai", models: [{ id: "faux-1" }, { id: "faux-2" }] });
    const secondModels = createModels();
    secondModels.setProvider(secondFaux.provider);
    app = await openAgent(webConfig(directory), secondModels);
    const afterRestart = await app.hostMessage({ text: "提醒：喝水", source: "reminder", key: "reminder:1" });
    assert.equal(afterRestart.id, first.id);
    const second = await app.hostMessage({ text: "提醒：散步", source: "reminder", key: "reminder:2" });
    assert.notEqual(second.id, first.id);
    const reopened = await app.history({ limit: 10 });
    assert.deepEqual(reopened.messages.map((message) => message.text), ["提醒：喝水", "提醒：散步"]);
    assert.equal(secondFaux.state.callCount, 0);
  } finally {
    await app?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("history maps request ids incrementally: each call resumes the index, not a rescan", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aster-history-incremental-"));
  const faux = fauxProvider({ provider: "openai" });
  const models = createModels();
  models.setProvider(faux.provider);
  let app: Awaited<ReturnType<typeof openAgent>> | undefined;
  const signal = new AbortController().signal;
  try {
    faux.setResponses([
      fauxAssistantMessage("a1"),
      fauxAssistantMessage("a2"),
      fauxAssistantMessage("a3"),
    ]);
    app = await openAgent(config(directory), models);
    const ask = (id: string) => app!.reply({
      requestId: `web:inc:${id}`,
      conversationId: "owner",
      senderId: "1",
      text: `q${id}`,
    }, signal);

    // Read history between every request: each call must return the full correct mapping even
    // though the request index resumes at the newest submission id rather than rescanning.
    const requestIdsByCall: (string | null)[][] = [];
    assert.equal(await ask("1"), "a1");
    requestIdsByCall.push((await app.history({ limit: 20 })).messages.map((m) => m.requestId));
    assert.equal(await ask("2"), "a2");
    requestIdsByCall.push((await app.history({ limit: 20 })).messages.map((m) => m.requestId));
    assert.equal(await ask("3"), "a3");
    requestIdsByCall.push((await app.history({ limit: 20 })).messages.map((m) => m.requestId));

    assert.deepEqual(requestIdsByCall[0], ["web:inc:1", "web:inc:1"]);
    assert.deepEqual(requestIdsByCall[1], ["web:inc:1", "web:inc:1", "web:inc:2", "web:inc:2"]);
    assert.deepEqual(requestIdsByCall[2], [
      "web:inc:1", "web:inc:1", "web:inc:2", "web:inc:2", "web:inc:3", "web:inc:3",
    ]);

    // A final read with nothing new to index returns the same page.
    const again = await app.history({ limit: 20 });
    assert.deepEqual(again.messages.map((m) => m.requestId), requestIdsByCall[2]);
  } finally {
    await app?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("$model stays host-side: no model call and no durable user row", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aster-history-model-"));
  const faux = fauxProvider({
    provider: "openai",
    models: [{ id: "faux-1" }, { id: "faux-2" }],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  let app: Awaited<ReturnType<typeof openAgent>> | undefined;
  try {
    app = await openAgent(webConfig(directory), models);
    const reply = await app.reply({
      requestId: "web:test:model",
      conversationId: "owner",
      senderId: "owner",
      text: "$model",
    }, new AbortController().signal);
    assert.ok(typeof reply === "string", "the owner's host command is answered");
    assert.match(reply, /faux-1/);
    assert.equal(faux.state.callCount, 0, "a host command does not call a model");
    const history = await app.history({ limit: 10 });
    assert.deepEqual(history.messages, [], "a host command appends no durable user row");
  } finally {
    await app?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
