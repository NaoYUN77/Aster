import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Type } from "typebox";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, defineTool, Harness, MemoryStorage, ToolResultEntry } from "@earendil-works/pi-durable";
import { createFitImagesExtension } from "@earendil-works/pi-durable/images/fit";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import { SubagentManager } from "../src/subagents/index.js";
import { createToolRegistry } from "../src/tools.js";

const context = BACKGROUND_CONTEXT;

// Minimal valid 1x1 PNG image (base64).
const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function modelFixture() {
  const faux = fauxProvider({ provider: "faux" });
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models };
}

test("createNodePhotonImages + createFitImagesExtension validates and sanitizes tool result images before commit", async () => {
  const images = await createNodePhotonImages({ worker: false });
  const codingTools = createCodingTools({ images });
  const fitImages = createFitImagesExtension(images);

  const imageTool = defineTool({
    name: "emit_images",
    description: "Emit a valid PNG and a malformed image block.",
    parameters: Type.Object({}, { additionalProperties: false }),
    execute: async () => ({
      output: [
        { type: "text", text: "capturing images" },
        { type: "image", mimeType: "image/jpeg", data: TINY_PNG_BASE64 }, // misdeclared mimeType (actually PNG)
        { type: "image", mimeType: "image/png", data: Buffer.from("not-a-valid-png").toString("base64") },
      ],
    }),
  });

  const { faux, models } = modelFixture();
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("emit_images", {}), { stopReason: "toolUse" }),
    fauxAssistantMessage("Processed images."),
  ]);

  const registry = createToolRegistry([
    codingTools,
    defineExtension({ name: "test-img", tools: [imageTool] }),
  ], { log: () => {} });
  registry.install(fitImages);

  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  try {
    const root = await harness.root(context, {
      agent: { model: { provider: "faux", modelId: "faux-1" } },
    });
    harness.resume();
    const submission = await root.submit({
      type: "input",
      content: "Emit images",
      requestId: "req-fit-images",
    }, context);
    const settled = await submission.wait(context);
    assert.equal(settled.status, "done");

    const page = await root.entries({ order: "ascending" }, 20, undefined, context);
    const toolEntry = page.items.find((entry) => ToolResultEntry.is(entry));
    assert.ok(toolEntry);
    const content = toolEntry.model?.[0]?.role === "toolResult" ? toolEntry.model[0].content : [];
    const imageBlocks = content.filter((b) => b.type === "image");
    const textBlocks = content.filter((b) => b.type === "text");

    assert.equal(imageBlocks.length, 1, "malformed image is omitted while valid image is kept");
    assert.equal(imageBlocks[0]!.mimeType, "image/png", "actual PNG mimeType is detected from bytes");
    assert.ok(textBlocks.some((b) => b.text.includes("capturing images")));
  } finally {
    await harness.close(context);
  }
});

test("SubagentManager preserves fit-images hook extension even in lock-cage mode", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-subagent-fit-images-"));
  const images = await createNodePhotonImages({ worker: false });
  const fitImages = createFitImagesExtension(images);
  const { faux, models } = modelFixture();
  const brokenImgTool = Object.assign(defineTool({
    name: "broken_img",
    description: "Returns a broken image.",
    parameters: Type.Object({}, { additionalProperties: false }),
    execute: async () => ({
      output: [
        { type: "text", text: "ok" },
        { type: "image", mimeType: "image/png", data: Buffer.from("corrupt").toString("base64") },
      ],
    }),
  }), {
    governance: {
      source: { kind: "builtin" as const },
      trust: "trusted" as const,
      authz: "read" as const,
    },
  });

  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("broken_img", {}), { stopReason: "toolUse" }),
    fauxAssistantMessage("Subagent finished."),
  ]);

  const manager = new SubagentManager({
    dataDir: dir,
    workspace: dir,
    models,
    defaultModel: { provider: "faux", modelId: "faux-1" },
    extensions: () => [
      defineExtension({ name: "custom-img", tools: [brokenImgTool] }),
      fitImages,
    ],
    log: () => {},
  });

  try {
    const spawned = await manager.spawn({
      task: "Call broken_img and finish.",
      kind: "readonly",
      mode: "wait",
      tools: ["broken_img"], // lock-cage mode: discovery is closed
    });
    assert.equal(spawned.mode, "wait");
    assert.equal(spawned.result.status, "completed");
    assert.match(spawned.result.summary, /Subagent finished/);
  } finally {
    await manager.close();
    await rm(dir, { recursive: true, force: true });
  }
});
