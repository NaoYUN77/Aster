import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Message, TranscriptContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { openAgent } from "../src/agent.js";
import { buildAgentOptions } from "../src/agent-options.js";
import { readConfig } from "../src/config.js";
import { ensureMemoryFs } from "../src/memory-fs.js";
import { waitFor } from "./http-testkit.js";

function webConfig(dataDir: string, memoryDir: string) {
  return readConfig({
    CHANNEL: "web",
    WEB_OWNER_ID: "owner",
    MODEL_PROVIDER: "openai",
    MODEL_ID: "faux-1",
    OPENAI_API_KEY: "offline-test",
    DATA_DIR: dataDir,
    MEMORY_FS_ENABLED: "1",
    MEMORY_FS_DIR: memoryDir,
    // Startup is past this time, so the web composition catches up one nightly trigger.
    DREAMING_AT: "00:00",
  });
}

test("the web entry's memory initialization is off when the feature is off", async () => {
  const memoryFs = await ensureMemoryFs({ enabled: false, dir: "unused" });
  assert.equal(memoryFs, undefined);
});

test("the web composition carries core memory into the prompt and arms dreaming", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aster-web-memory-"));
  const memoryDir = join(directory, "memory-fs");
  const faux = fauxProvider({ provider: "openai" });
  const models = createModels();
  models.setProvider(faux.provider);
  let contextAtAnswer: readonly Message[] = [];
  let app: Awaited<ReturnType<typeof openAgent>> | undefined;
  try {
    const config = webConfig(directory, memoryDir);
    // Exactly the web entry's order: ensure the repository, then build the options it hands over.
    const memoryFs = await ensureMemoryFs(config.memoryFs);
    assert.ok(memoryFs !== undefined, "MEMORY_FS_ENABLED=1 creates the repository");
    await writeFile(join(memoryDir, "MEMORY.md"), "# Owner\n\nDeploy checklist: blue first.\n");
    let dreamTurns = 0;
    const router = (context: TranscriptContext): ReturnType<typeof fauxAssistantMessage> => {
      const system = JSON.stringify(context.messages.filter((message) => message.role === "system"));
      if (system.includes("Aster's dreaming pass")) {
        dreamTurns += 1;
        return fauxAssistantMessage("No memory changes.");
      }
      contextAtAnswer = context.messages;
      return fauxAssistantMessage("noted");
    };
    faux.setResponses(Array.from({ length: 4 }, () => router));
    app = await openAgent(config, models, undefined,
      buildAgentOptions(config, { memoryFs }, { signal: new AbortController().signal }));

    const answer = await app.reply({
      requestId: "web:memory:1",
      conversationId: "owner",
      senderId: "owner",
      text: "what is the deploy checklist?",
    }, new AbortController().signal);
    assert.equal(answer, "noted");

    // The durable prompt puts the instructions in a named section, not in `content`. The prompt
    // names the memory directory only; the rendered index is carried at the context tail so the
    // prefix stays byte-stable when MEMORY.md changes.
    const system = contextAtAnswer
      .filter((message) => message.role === "system")
      .map((message) => JSON.stringify(message.sections ?? message.content))
      .join("\n");
    assert.match(system, /Durable memory is the directory/, "the memory pointer is in the web agent's prompt");
    assert.doesNotMatch(system, /Deploy checklist: blue first\./, "MEMORY.md body is not in the prompt");
    const tail = contextAtAnswer
      .filter((message) => message.role === "user")
      .map((message) => JSON.stringify(message.content))
      .join("\n");
    assert.match(tail, /<memory-files>/, "the rendered index is projected at the context tail");
    assert.match(tail, /Deploy checklist: blue first\./, "the model sees MEMORY.md without a tool call");

    // Dreaming is gated on the same option: the web composition armed the nightly timer and a
    // process started after DREAMING_AT caught up the night through the real runner.
    await waitFor(() => dreamTurns >= 1, 10_000);
    await app.dreamingIdle();
    const state = JSON.parse(await readFile(join(memoryDir, ".aster", "dreaming.json"), "utf8")) as {
      lastNightlyDate?: string | null;
      lastRun?: { status?: string; reason?: string | null } | null;
    };
    assert.match(state.lastNightlyDate ?? "", /^\d{4}-\d{2}-\d{2}$/u, "the web agent's runner claimed the night");
    assert.equal(state.lastRun?.status, "discarded");
    assert.equal(state.lastRun?.reason, "no-change", "the web agent's dream turn reached the real runner");
  } finally {
    await app?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a MEMORY.md rewrite updates the context tail while the prompt stays byte-identical", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aster-web-memory-prefix-"));
  const memoryDir = join(directory, "memory-fs");
  const faux = fauxProvider({ provider: "openai" });
  const models = createModels();
  models.setProvider(faux.provider);
  const seen: { system: string; full: string }[] = [];
  let app: Awaited<ReturnType<typeof openAgent>> | undefined;
  try {
    const config = webConfig(directory, memoryDir);
    const memoryFs = await ensureMemoryFs(config.memoryFs);
    assert.ok(memoryFs !== undefined);
    await writeFile(join(memoryDir, "MEMORY.md"), "# Owner\n\nDeploy checklist: blue first.\n");
    const router = (context: TranscriptContext): ReturnType<typeof fauxAssistantMessage> => {
      const messages = context.messages;
      const system = messages
        .filter((message) => message.role === "system")
        .map((message) => JSON.stringify(message.sections ?? message.content))
        .join("\n");
      if (system.includes("Aster's dreaming pass")) return fauxAssistantMessage("No memory changes.");
      seen.push({ system, full: JSON.stringify(messages.map((message) => [message.role, message.content])) });
      return fauxAssistantMessage("noted");
    };
    faux.setResponses(Array.from({ length: 6 }, () => router));
    app = await openAgent(config, models, undefined,
      buildAgentOptions(config, { memoryFs }, { signal: new AbortController().signal }));

    const reply = (requestId: string) => app!.reply(
      { requestId, conversationId: "owner", senderId: "owner", text: "checklist?" },
      new AbortController().signal,
    );
    assert.equal(await reply("web:memory:a"), "noted");
    assert.equal(seen.length, 1);
    const systemV1 = seen[0]!.system;
    const callCountV1 = seen.length;

    // Rewrite the index between turns: the very next request must see it, with no prompt change.
    await writeFile(join(memoryDir, "MEMORY.md"), "# Owner\n\nDeploy checklist: red first.\n");
    assert.equal(await reply("web:memory:b"), "noted");
    assert.equal(seen[callCountV1]!.system, systemV1, "block A must stay byte-identical across a memory edit");
    assert.match(seen[callCountV1]!.full, /<system-reminder>/, "mid-session memory rewrite appends a system-reminder tail");
    assert.match(seen[callCountV1]!.full, /red first/, "the new request sees the rewritten index");
    assert.match(seen[callCountV1]!.full, /blue first/, "the earlier prefix entry stays frozen to preserve KV prefix cache");

    // An unchanged index projects nothing new: the same tail entry serves the next request.
    assert.equal(await reply("web:memory:c"), "noted");
    assert.equal(seen.at(-1)!.system, systemV1);
  } finally {
    await app?.close();
    await rm(directory, { recursive: true, force: true });
  }
});
