import assert from "node:assert/strict";
import test from "node:test";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { compile, obj, type Schema } from "@earendil-works/pi-schema";
import { createBrowserTools } from "../src/browser/tools.js";
import type { BrowserHandoffService } from "../src/browser/handoff-service.js";
import type { BrowserLease, BrowserSessionManager } from "../src/browser/session-manager.js";
import type { ConnectorService } from "../src/connectors/service.js";
import { createConnectorExtension } from "../src/connectors/tools.js";
import { workingTools } from "../src/memory/working-tools.js";
import { createReminderExtension, type ReminderStore } from "../src/reminders.js";
import { ROUTINE_DEFAULTS } from "../src/routines/protocol.js";
import type { SqliteRoutineStore } from "../src/routines/store.js";
import { createRoutinesExtension } from "../src/routines/tools.js";
import { stringEnum } from "../src/schema-helpers.js";
import type { SecretInjectionVault } from "../src/secrets/injection-vault.js";
import { createSecretTools } from "../src/secrets/tools.js";
import { createSkillsExtension, type SkillIndex } from "../src/skills.js";
import type { SubagentManager } from "../src/subagents/manager.js";
import { createSubagentExtension } from "../src/subagents/tools.js";
import { personalTools } from "../src/tools.js";
import type { WatchersConfig } from "../src/watchers/protocol.js";
import type { WatchRuntimeStore } from "../src/watchers/store.js";
import { createWatchersExtension } from "../src/watchers/tools.js";
import { createWebExtension } from "../src/web-tools.js";

const SCHEMA_NAME_MAPS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
  "dependencies",
]);

type SchemaViolation = {
  readonly path: string;
  readonly reason: string;
};

function auditGeminiSchema(node: unknown, path: string, violations: SchemaViolation[], isNameMap = false): void {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      auditGeminiSchema(node[i], `${path}[${i}]`, violations, false);
    }
    return;
  }
  if (node === null || typeof node !== "object") return;

  const record = node as Record<string, unknown>;
  const keys = Object.keys(record);

  if (!isNameMap) {
    // Google Gemini / Vertex AI rejects any schema node combining anyOf or oneOf with sibling keys.
    if ((keys.includes("anyOf") || keys.includes("oneOf")) && keys.length > 1) {
      violations.push({
        path,
        reason: `combinator alongside sibling keys: [${keys.join(", ")}]`,
      });
    }
    // OpenAPI 3.0.3 / Gemini Schema requires string enums to declare type: "string".
    if (
      Array.isArray(record.enum)
      && record.enum.length > 0
      && record.enum.every((value) => typeof value === "string")
      && record.type !== "string"
    ) {
      violations.push({
        path,
        reason: `string enum is missing type: "string" (got keys: [${keys.join(", ")}])`,
      });
    }
  }

  for (const [key, value] of Object.entries(record)) {
    if (isNameMap) {
      auditGeminiSchema(value, `${path}.${key}`, violations, false);
    } else if (SCHEMA_NAME_MAPS.has(key)) {
      auditGeminiSchema(value, `${path}.${key}`, violations, true);
    } else {
      auditGeminiSchema(value, `${path}.${key}`, violations, false);
    }
  }
}

function collectAllBuiltinTools(): ToolRegistration[] {
  const secretTools = createSecretTools({
    vault: {} as SecretInjectionVault,
  });
  const browserTools = createBrowserTools({
    sessions: {} as BrowserSessionManager,
    handoffs: {} as BrowserHandoffService,
    vault: {} as SecretInjectionVault,
    subagentId: "schema-audit",
    lease: { client: { viewport: { width: 1280, height: 800 } } } as unknown as BrowserLease,
  });
  const subagentManager = {
    maxConcurrent: 2,
    describeToolCapabilities: () => ({
      defaultTools: ["read", "web_search"],
      availableTools: ["read", "web_search", "browser_navigate"],
      onDemandCategories: [],
    }),
  } as unknown as SubagentManager;
  const subagentExt = createSubagentExtension(subagentManager);
  const reminderExt = createReminderExtension({} as ReminderStore, { chatId: "schema-audit" });
  const routineExt = createRoutinesExtension({
    store: {} as SqliteRoutineStore,
    config: { ...ROUTINE_DEFAULTS, enabled: true, paused: false, summaryEnabled: false },
    chatId: "schema-audit",
  });
  const watcherExt = createWatchersExtension({} as WatchRuntimeStore, {
    config: {} as WatchersConfig,
  });
  const webExt = createWebExtension({
    deepseekApiKey: "dummy-deepseek-key",
    exaApiKey: "dummy-exa-key",
  });
  const connectorExt = createConnectorExtension({} as ConnectorService, "schema-audit");
  const skillsExt = createSkillsExtension({} as SkillIndex);

  return [
    ...(personalTools.tools ?? []),
    ...(CodingTools.tools ?? []),
    ...secretTools,
    ...browserTools,
    ...(subagentExt.tools ?? []),
    ...workingTools(),
    ...(reminderExt.tools ?? []),
    ...(routineExt.tools ?? []),
    ...(watcherExt.tools ?? []),
    ...(webExt.tools ?? []),
    ...(connectorExt.tools ?? []),
    ...(skillsExt.tools ?? []),
  ];
}

test("stringEnum emits clean JSON Schema and validates runtime values accurately", () => {
  const withDesc = obj({ x: stringEnum(["a", "b"], { description: "Choice" }) });
  assert.deepEqual(withDesc, {
    type: "object",
    properties: {
      x: {
        type: "string",
        enum: ["a", "b"],
        description: "Choice",
      },
    },
    required: ["x"],
    additionalProperties: false,
  });

  const withoutDesc = obj({ x: stringEnum(["a", "b"]) });
  assert.deepEqual((withoutDesc as { properties: Record<string, unknown> }).properties.x, {
    type: "string",
    enum: ["a", "b"],
  });

  const compiled = compile(withDesc);
  assert.equal(compiled.check({ x: "a" }), true);
  assert.equal(compiled.check({ x: "b" }), true);
  assert.equal(compiled.check({ x: "c" }), false);
  assert.equal(compiled.check({ x: 123 }), false);
  assert.equal(compiled.check({}), false);
});

test("every builtin tool parameter schema satisfies Gemini/Vertex JSON Schema rules", () => {
  const tools = collectAllBuiltinTools();
  const names = new Set(tools.map((tool) => tool.name));

  // Sanity check that every major builtin tool group was instantiated.
  for (const expected of [
    "current_time",
    "request_secret_injection",
    "list_available_secrets",
    "http_request",
    "browser_tabs",
    "browser_request_human_help",
    "spawn_subagent",
    "working_read",
    "working_update",
    "reminder_create",
    "routine_create",
    "watch_create",
    "watch_digest",
    "web_search",
    "web_fetch",
    "exa_search",
    "connector_list",
    "connector_spotify_control_playback",
    "skill_list",
    "skill_load",
  ]) {
    assert.ok(names.has(expected), `expected builtin tool '${expected}' to be audited`);
  }

  const violations: SchemaViolation[] = [];
  for (const tool of tools) {
    auditGeminiSchema(tool.parameters, `${tool.name}.parameters`, violations);
  }
  assert.deepEqual(violations, [], `Gemini-incompatible tool schemas found:\n${JSON.stringify(violations, null, 2)}`);
});

test("request_secret_injection validates usage enum values at runtime", () => {
  const secretTools = createSecretTools({ vault: {} as SecretInjectionVault });
  const requestTool = secretTools.find((tool) => tool.name === "request_secret_injection");
  assert.ok(requestTool !== undefined, "request_secret_injection must exist");

  const validator = compile(requestTool.parameters as Schema<unknown>);
  const baseArgs = {
    purpose: "Sign into example.com",
    targetDomains: ["example.com"],
    fields: [{ key: "password", label: "Password", secret: true }],
  };

  for (const usage of ["browser", "http", "both"] as const) {
    assert.equal(
      validator.check({ ...baseArgs, usage }),
      true,
      `expected usage='${usage}' to be accepted`,
    );
  }
  assert.equal(
    validator.check({ ...baseArgs, usage: "invalid" }),
    false,
    "expected usage='invalid' to be rejected",
  );
  assert.equal(
    validator.check({ ...baseArgs, usage: 42 }),
    false,
    "expected non-string usage to be rejected",
  );
});

test("enum-bearing builtin tools validate allowed and rejected values at runtime", () => {
  const tools = collectAllBuiltinTools();
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  const listSecrets = compile(byName.get("list_available_secrets")!.parameters as Schema<unknown>);
  assert.equal(listSecrets.check({}), true);
  assert.equal(listSecrets.check({ usage: "browser" }), true);
  assert.equal(listSecrets.check({ usage: "http" }), true);
  assert.equal(listSecrets.check({ usage: "both" }), true);
  assert.equal(listSecrets.check({ usage: "ssh" }), false);

  const browserTabs = compile(byName.get("browser_tabs")!.parameters as Schema<unknown>);
  assert.equal(browserTabs.check({ action: "list" }), true);
  assert.equal(browserTabs.check({ action: "close", index: 0 }), true);
  assert.equal(browserTabs.check({ action: "reload" }), false);

  const handoff = compile(byName.get("browser_request_human_help")!.parameters as Schema<unknown>);
  assert.equal(handoff.check({ kind: "qr_scan", title: "Scan QR", message: "Please scan" }), true);
  assert.equal(handoff.check({ kind: "unknown_kind", title: "Scan QR", message: "Please scan" }), false);

  const spawn = compile(byName.get("spawn_subagent")!.parameters as Schema<unknown>);
  assert.equal(spawn.check({ task: "Investigate", mode: "wait", kind: "readonly" }), true);
  assert.equal(spawn.check({ task: "Edit", mode: "background", kind: "write" }), true);
  assert.equal(spawn.check({ task: "Bad mode", mode: "sync" }), false);
  assert.equal(spawn.check({ task: "Bad kind", kind: "admin" }), false);
});
