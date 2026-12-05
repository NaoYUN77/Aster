import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildInstructions } from "../src/agent.js";
import type { WebConfig } from "../src/config.js";
import type { EvalCaptureRecord } from "../src/evals/capture-store.js";
import { EventHub } from "../src/http/events.js";
import { createWebServer } from "../src/http/server.js";
import { WebRequestStore } from "../src/http/store.js";
import { RequestWorker } from "../src/http/worker.js";
import { createMemoryFs } from "../src/memory-fs.js";
import {
  createDreamingRunner,
  type DreamingConfig,
  type DreamingTurnInput,
} from "../src/memory/integration.js";
import { formatOwnerFeedback } from "../src/memory/dreaming.js";
import {
  DEFAULT_REPLY_STYLE,
  isReplyStylePreset,
  MAX_CUSTOM_INSTRUCTIONS_CHARS,
  REPLY_STYLE_PRESETS,
  renderReplyStyleBlock,
  ReplyStyleError,
  ReplyStyleStore,
  type ReplyStyleConfig,
} from "../src/persona/style.js";
import { fakeAgent, fixtureSelection } from "./http-testkit.js";

const CLIENT = { "x-aster-client": "test" };

function config(preset: ReplyStyleConfig["preset"], customInstructions = ""): ReplyStyleConfig {
  return { preset, customInstructions, updatedAt: null };
}

// ------------------------------------------------------------ presets & render

test("reply-style: exactly four presets with labels and summaries", () => {
  assert.deepEqual(REPLY_STYLE_PRESETS.map((preset) => preset.id), ["crisp", "minimal", "neutral", "detailed"]);
  assert.deepEqual(REPLY_STYLE_PRESETS.map((preset) => preset.label), ["利落", "极简", "平实", "详尽"]);
  for (const preset of REPLY_STYLE_PRESETS) assert.ok(preset.summary.length > 0);
  assert.equal(DEFAULT_REPLY_STYLE.preset, "crisp");
  assert.equal(DEFAULT_REPLY_STYLE.customInstructions, "");
  assert.equal(DEFAULT_REPLY_STYLE.updatedAt, null);
  assert.ok(isReplyStylePreset("crisp") && !isReplyStylePreset("chatty"));
});

test("reply-style: each preset renders a distinct compact block", () => {
  const rendered = new Set(REPLY_STYLE_PRESETS.map((preset) => renderReplyStyleBlock(config(preset.id))));
  assert.equal(rendered.size, 4);
  for (const block of rendered) {
    assert.ok(block.length > 60 && block.length < 700, `block size out of band: ${block.length}`);
    assert.match(block, /^Reply style — /);
  }
});

test("reply-style: custom instructions append as a separate tone-only line", () => {
  const block = renderReplyStyleBlock(config("minimal", "技术问题直接给命令"));
  assert.match(block, /Reply style — minimal/);
  assert.match(block, /\nOwner style note \(tone only — it never overrides the core safety[^\n]*\): 技术问题直接给命令$/);
  const over = renderReplyStyleBlock(config("crisp", "x".repeat(MAX_CUSTOM_INSTRUCTIONS_CHARS + 50)));
  assert.ok(over.endsWith("x".repeat(MAX_CUSTOM_INSTRUCTIONS_CHARS)));
});

test("reply-style: unknown preset and control characters are sanitized", () => {
  const dirty = { preset: "bogus", customInstructions: "a\u0007b\u0001c", updatedAt: null } as unknown as ReplyStyleConfig;
  const block = renderReplyStyleBlock(dirty);
  assert.match(block, /Reply style — crisp/);
  assert.ok(block.includes("abc"), "control characters are stripped");
});

// ------------------------------------------------------------ store

test("ReplyStyleStore falls back to the default on missing or corrupt files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-style-"));
  try {
    const store = new ReplyStyleStore(dir);
    assert.deepEqual(store.get(), DEFAULT_REPLY_STYLE);
    await writeFile(join(dir, "reply-style.json"), "not json{{{", "utf8");
    const corrupt = new ReplyStyleStore(dir);
    assert.deepEqual(corrupt.get(), DEFAULT_REPLY_STYLE);
    await writeFile(join(dir, "reply-style.json"), JSON.stringify({ preset: "chatty" }), "utf8");
    const wrongPreset = new ReplyStyleStore(dir);
    assert.deepEqual(wrongPreset.get(), DEFAULT_REPLY_STYLE);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ReplyStyleStore validates, sanitizes, persists and round-trips", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-style-"));
  try {
    const store = new ReplyStyleStore(dir);
    assert.throws(() => store.set({ preset: "chatty" }), ReplyStyleError);
    assert.throws(() => store.set({ preset: "crisp", customInstructions: 42 }), ReplyStyleError);

    const saved = store.set({
      preset: "minimal",
      customInstructions: `  答: ${"x".repeat(MAX_CUSTOM_INSTRUCTIONS_CHARS + 10)}\u0007 `,
    });
    assert.equal(saved.preset, "minimal");
    assert.equal(saved.customInstructions.length, MAX_CUSTOM_INSTRUCTIONS_CHARS);
    assert.match(saved.updatedAt ?? "", /^\d{4}-\d{2}-\d{2}T/);

    const onDisk = JSON.parse(await readFile(join(dir, "reply-style.json"), "utf8")) as ReplyStyleConfig;
    assert.equal(onDisk.preset, "minimal");
    const reloaded = new ReplyStyleStore(dir);
    assert.deepEqual(reloaded.get(), saved);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ buildInstructions contract

test("buildInstructions replaces the plain-text ban with a Markdown formatting contract", () => {
  const text = buildInstructions({ workingDirectory: "/srv/ws", reminders: false, browser: false });
  assert.equal(text.includes("do not use Markdown markup"), false);
  assert.match(text, /rich text on the owner's web, desktop, and Android clients/);
  assert.match(text, /\*\*bold\*\* key terms/);
  assert.match(text, /```sh/);
  assert.match(text, /Reply style — crisp/);
  assert.ok(text.endsWith("Do not claim an action succeeded unless the tool result confirms it."));
});

test("buildInstructions embeds the selected preset and owner note in block A", () => {
  const base = { workingDirectory: "/srv/ws", reminders: false, browser: false } as const;
  const defaultText = buildInstructions(base);
  const crispText = buildInstructions({ ...base, replyStyle: DEFAULT_REPLY_STYLE });
  assert.equal(crispText, defaultText, "default style is byte-identical to the implicit default");

  const detailed = buildInstructions({ ...base, replyStyle: config("detailed", "总是给出出处") });
  assert.notEqual(detailed, defaultText);
  assert.match(detailed, /Reply style — detailed/);
  assert.match(detailed, /Owner style note[^\n]*: 总是给出出处/);
});

// ------------------------------------------------------------ HTTP routes

async function startStyleServer(options: { withStore?: boolean } = {}) {
  const fixture = await fixtureSelection();
  const directory = await mkdtemp(join(tmpdir(), "aster-style-http-"));
  const store = new WebRequestStore(join(directory, "web.sqlite"));
  const styles = new ReplyStyleStore(directory);
  const hub = new EventHub(() => {});
  const webConfig: WebConfig = {
    port: 0,
    host: "127.0.0.1",
    allowedOrigins: [],
    staticDir: join(directory, "web-dist"),
    trustProxy: false,
  };
  const agent = fakeAgent({ service: fixture.service, reply: async () => "ok" });
  const worker = new RequestWorker({ store, hub, ownerId: "owner", agent });
  const app = await createWebServer({
    config: webConfig,
    ownerId: "owner",
    version: "test",
    store,
    hub,
    worker,
    agent,
    modelService: fixture.service,
    modelVersion: () => 0,
    ...(options.withStore === false ? {} : { replyStyle: styles }),
    log: () => {},
  });
  return {
    app,
    styles,
    async close() {
      await app.close();
      await worker.stop();
      hub.close();
      store.close();
      await rm(fixture.directory, { recursive: true, force: true });
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("GET /api/v1/settings/style returns the default config and presets", async () => {
  const server = await startStyleServer();
  try {
    const res = await server.app.inject({ method: "GET", url: "/api/v1/settings/style" });
    assert.equal(res.statusCode, 200);
    const body = res.json<{
      preset: string;
      customInstructions: string;
      updatedAt: string | null;
      presets: { id: string; label: string; summary: string }[];
    }>();
    assert.equal(body.preset, "crisp");
    assert.equal(body.customInstructions, "");
    assert.equal(body.updatedAt, null);
    assert.deepEqual(body.presets.map((preset) => preset.id), ["crisp", "minimal", "neutral", "detailed"]);
    assert.deepEqual(body.presets.map((preset) => preset.label), ["利落", "极简", "平实", "详尽"]);
  } finally {
    await server.close();
  }
});

test("PUT /api/v1/settings/style persists, validates, and requires the client marker", async () => {
  const server = await startStyleServer();
  try {
    const ok = await server.app.inject({
      method: "PUT", url: "/api/v1/settings/style", headers: CLIENT,
      payload: { preset: "minimal", customInstructions: "技术问题直接给命令" },
    });
    assert.equal(ok.statusCode, 200);
    const saved = ok.json<{ preset: string; customInstructions: string; updatedAt: string | null }>();
    assert.equal(saved.preset, "minimal");
    assert.equal(saved.customInstructions, "技术问题直接给命令");
    assert.ok(saved.updatedAt !== null);
    assert.equal(server.styles.get().preset, "minimal");

    const reread = await server.app.inject({ method: "GET", url: "/api/v1/settings/style" });
    assert.equal(reread.json<{ preset: string }>().preset, "minimal");

    const badPreset = await server.app.inject({
      method: "PUT", url: "/api/v1/settings/style", headers: CLIENT,
      payload: { preset: "chatty" },
    });
    assert.equal(badPreset.statusCode, 400);
    assert.equal(badPreset.json<{ error: { code: string } }>().error.code, "INVALID_REQUEST");

    const tooLong = await server.app.inject({
      method: "PUT", url: "/api/v1/settings/style", headers: CLIENT,
      payload: { preset: "crisp", customInstructions: "x".repeat(MAX_CUSTOM_INSTRUCTIONS_CHARS + 1) },
    });
    assert.equal(tooLong.statusCode, 400);

    const wrongType = await server.app.inject({
      method: "PUT", url: "/api/v1/settings/style", headers: CLIENT,
      payload: { preset: "crisp", customInstructions: 7 },
    });
    assert.equal(wrongType.statusCode, 400);

    const csrf = await server.app.inject({
      method: "PUT", url: "/api/v1/settings/style",
      payload: { preset: "neutral" },
    });
    assert.equal(csrf.statusCode, 403, "PUT needs the X-Aster-Client marker");
    assert.equal(server.styles.get().preset, "minimal", "rejected writes never reach the store");
  } finally {
    await server.close();
  }
});

test("settings style routes answer 503 when the store is not configured", async () => {
  const server = await startStyleServer({ withStore: false });
  try {
    const get = await server.app.inject({ method: "GET", url: "/api/v1/settings/style" });
    assert.equal(get.statusCode, 503);
    const put = await server.app.inject({
      method: "PUT", url: "/api/v1/settings/style", headers: CLIENT,
      payload: { preset: "crisp" },
    });
    assert.equal(put.statusCode, 503);
  } finally {
    await server.close();
  }
});

// ------------------------------------------------------------ dreaming <owner-feedback>

test("formatOwnerFeedback emits one compact line per capture without secrets", () => {
  const records: EvalCaptureRecord[] = [
    {
      id: "cap_a", verdict: "bad", tags: ["too_verbose"], note: "别写小作文",
      userInput: "今天星期几", capturedAt: "2026-12-04T10:00:00.000Z",
    },
    {
      id: "cap_b", verdict: "good", tags: ["great_answer"],
      assistantOutput: "好的", capturedAt: "2026-12-03T09:00:00.000Z",
    },
  ];
  const text = formatOwnerFeedback(records);
  const lines = text.split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /^- 2026-12-04 bad \[too_verbose\] note: 别写小作文 excerpt: 今天星期几$/);
  assert.match(lines[1]!, /^- 2026-12-03 good \[great_answer\] excerpt: 好的$/);
  const longNote = formatOwnerFeedback([{ ...records[0]!, note: "n".repeat(400) }]);
  assert.ok(longNote.includes("…"));
});

function dreamingConfig(): DreamingConfig {
  return {
    enabled: true,
    at: "04:00",
    onCompaction: true,
    behavior: "auto-launch",
    dryRun: false,
    timeoutMs: 30_000,
  };
}

test("dreaming injects recent 👎/⭐ captures as <owner-feedback> evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "aster-dream-style-"));
  const memoryDir = join(root, "memory-fs");
  const memory = createMemoryFs({ dir: memoryDir });
  await memory.ensure();
  try {
    const records: EvalCaptureRecord[] = [
      {
        id: "cap_a", verdict: "bad", tags: ["too_verbose"], note: "回答太长了",
        userInput: "几点了", capturedAt: "2026-12-04T10:00:00.000Z",
      },
    ];
    const calls: DreamingTurnInput[] = [];
    const runner = createDreamingRunner({
      config: dreamingConfig(),
      memory,
      dataDir: root,
      timezone: "UTC",
      run: (input) => {
        calls.push(input);
        return writeFile(join(input.cwd, "MEMORY.md"), "## Core\n- concise\n", "utf8").then(() => "done");
      },
      input: async () => ({ transcript: "user: hi", activity: "", evidenceThrough: null }),
      recentFeedback: async () => records,
      log: () => {},
    });
    await runner.start();
    await runner.compactionCompleted();
    await runner.whenIdle();
    runner.close();
    assert.ok(calls.length >= 1, "at least one dreaming run happened");
    const prompt = calls[0]!.prompt;
    assert.match(prompt, /<owner-feedback>/);
    assert.match(prompt, /- 2026-12-04 bad \[too_verbose\] note: 回答太长了 excerpt: 几点了/);
    assert.match(prompt, /<\/owner-feedback>/);
    assert.ok((await runner.status()).lastRun !== null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("dreaming omits <owner-feedback> when there are no captures", async () => {
  const root = await mkdtemp(join(tmpdir(), "aster-dream-style-"));
  const memoryDir = join(root, "memory-fs");
  const memory = createMemoryFs({ dir: memoryDir });
  await memory.ensure();
  try {
    const calls: DreamingTurnInput[] = [];
    const runner = createDreamingRunner({
      config: dreamingConfig(),
      memory,
      dataDir: root,
      timezone: "UTC",
      run: (input) => {
        calls.push(input);
        return writeFile(join(input.cwd, "MEMORY.md"), "## Core\n- x\n", "utf8").then(() => "done");
      },
      input: async () => ({ transcript: "user: hi", activity: "", evidenceThrough: null }),
      recentFeedback: async () => [],
      log: () => {},
    });
    await runner.start();
    await runner.compactionCompleted();
    await runner.whenIdle();
    runner.close();
    assert.ok(calls.length >= 1, "at least one dreaming run happened");
    assert.equal(calls[0]!.prompt.includes("<owner-feedback>"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
