import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { EntryId } from "@earendil-works/pi-durable";
import { buildInstructions, openAgent } from "../src/agent.js";
import { readConfig } from "../src/config.js";
import { SUMMARY_SYSTEM_PROMPT } from "../src/memory/compaction.js";
import { coreMemoryWrite } from "../src/memory/context.js";

test("coreMemoryWrite preserves prompt prefix cache with append-only system-reminder tail", () => {
  const first = coreMemoryWrite({ text: "## Core\nTarget: staging\n", hash: "h1" }, []);
  assert.equal("edits" in first.draft, false);
  assert.match(first.text, /<memory-files>/);
  assert.equal(first.text.startsWith("<system-reminder>"), false);

  const second = coreMemoryWrite({ text: "## Core\nTarget: prod\n", hash: "h2" }, [1 as EntryId]);
  assert.equal("edits" in second.draft, false, "must not emit mid-history omit edits");
  assert.equal(second.draft.data.supersedes, 1);
  assert.match(second.text, /<system-reminder>[\s\S]*Target: prod[\s\S]*<\/system-reminder>/);
});

test("SUMMARY_SYSTEM_PROMPT enforces structured handover sections for constraints, failed attempts, files, and next steps", () => {
  assert.match(SUMMARY_SYSTEM_PROMPT, /## Hard Constraints \(DO NOT VIOLATE\)/);
  assert.match(SUMMARY_SYSTEM_PROMPT, /## Failed Attempts \(DO NOT RETRY\)/);
  assert.match(SUMMARY_SYSTEM_PROMPT, /## Active File Paths & Edits/);
  assert.match(SUMMARY_SYSTEM_PROMPT, /## Exact Next Steps/);
  assert.match(SUMMARY_SYSTEM_PROMPT, /never invent or complete a missing year, month, or day/);
});

test("buildInstructions always includes blind-secret, approval-gate, and artifact-spill contracts", () => {
  const withoutBrowser = buildInstructions({ workingDirectory: "/tmp/ws", reminders: false, browser: false });
  assert.match(withoutBrowser, /request_secret_injection/);
  assert.match(withoutBrowser, /\{\{secret:\.\.\.\}\}/);
  assert.match(withoutBrowser, /approval gate/i);
  assert.match(withoutBrowser, /artifact file/i);
});

test("openAgent recovers with a single continuation nudge when a tool-calling turn ends with empty text", { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "piko-empty-recover-"));
  const faux = fauxProvider({ provider: "openai" });
  const models = createModels();
  models.setProvider(faux.provider);

  let app: Awaited<ReturnType<typeof openAgent>> | undefined;
  try {
    app = await openAgent(
      readConfig({
        WEB_OWNER_ID: "1",
        MODEL_PROVIDER: "openai",
        MODEL_ID: "faux-1",
        OPENAI_API_KEY: "offline-test",
        DATA_DIR: dir,
      }),
      models,
    );

    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("current_time", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage(""),
      fauxAssistantMessage("Recovered summary after current_time."),
    ]);

    const controller = new AbortController();
    const reply = await app.reply(
      { conversationId: "web:1", requestId: "web:1:recover-test", senderId: "1", text: "What time is it?" },
      controller.signal,
    );
    assert.equal(reply, "Recovered summary after current_time.");
  } finally {
    try { await app?.close(); } finally { await rm(dir, { recursive: true, force: true }); }
  }
});
