import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { WebConfig } from "../src/config.js";
import { EventHub } from "../src/http/events.js";
import { createWebServer } from "../src/http/server.js";
import { WebRequestStore } from "../src/http/store.js";
import { RequestWorker } from "../src/http/worker.js";
import type { ConnectorService } from "../src/connectors/service.js";
import type { McpFileConfig } from "../src/mcp-config.js";
import type { McpHost } from "../src/mcp.js";
import { McpManager } from "../src/mcp-manager.js";
import type { McpServerSummary } from "../src/mcp-oauth-service.js";
import { SkillIndex } from "../src/skills.js";
import { fakeAgent, fixtureSelection } from "./http-testkit.js";

const HEADERS = { "x-aster-client": "test" };

async function writeSkill(root: string, name: string, description: string) {
  const directory = join(root, name);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\nBody of ${name}.\n`);
}

async function startAdminServer() {
  const fixture = await fixtureSelection();
  const directory = await mkdtemp(join(tmpdir(), "aster-admin-routes-"));
  const skillsRoot = join(directory, "skills");
  await mkdir(skillsRoot, { recursive: true });
  const store = new WebRequestStore(join(directory, "web.sqlite"));
  const hub = new EventHub(() => {});
  const config: WebConfig = {
    port: 0,
    host: "127.0.0.1",
    allowedOrigins: ["http://localhost:5173"],
    staticDir: join(directory, "web-dist"),
    trustProxy: false,
  };
  const agent = fakeAgent({ service: fixture.service, reply: async () => "ok" });
  const worker = new RequestWorker({ store, hub, ownerId: "owner", agent });

  // Real McpManager over a temp mcp.json with a stub host that records applied configs.
  const applied: McpFileConfig[] = [];
  let live: McpFileConfig = { servers: [] };
  const host: McpHost = {
    extensions: [],
    subscribeAvailability: () => () => {},
    async applyConfig(next) {
      applied.push(next);
      live = next;
      return { installed: [], removedExtensions: [] };
    },
    async close() {},
  };
  const broadcasts: { event: string; data: unknown }[] = [];
  const mcpManager = new McpManager({
    configPath: join(directory, "mcp.json"),
    explicit: false,
    host,
    oauth: {
      async listServers(): Promise<McpServerSummary[]> {
        return live.servers.map((server) => ({
          name: server.name, transport: server.transport,
          ...(server.transport === "http" ? { url: server.url } : {}),
          hasOAuth: false, authStatus: "none" as const, available: true, toolCount: 0,
        }));
      },
      updateConfig(next: McpFileConfig) { live = next; },
    },
    broadcast: (event, data) => broadcasts.push({ event, data }),
    env: { PATH: "" },
    fetch: (async () => new Response("", { status: 200 })) as typeof fetch,
    log: () => {},
  });

  const oauthCalls: string[] = [];
  const connectors = {
    async oauthConfig(provider: string) {
      oauthCalls.push(`get:${provider}`);
      return {
        provider, configured: false, source: "none" as const, clientId: null,
        hasClientSecret: false, callbackUrl: "http://127.0.0.1:8787/api/v1/connectors/oauth/callback",
      };
    },
    async setOAuthConfig(provider: string, body: { clientId?: string }) {
      oauthCalls.push(`put:${provider}:${String(body.clientId)}`);
      return {
        provider, configured: true, source: "stored" as const, clientId: body.clientId ?? null,
        hasClientSecret: false, callbackUrl: "http://127.0.0.1:8787/api/v1/connectors/oauth/callback",
      };
    },
    async completeOAuthUrl(provider: string, body: { code?: string; state?: string }) {
      oauthCalls.push(`complete:${provider}:${String(body.code)}:${String(body.state)}`);
      return { id: "c1", provider, slug: "sl", status: "connected" };
    },
  } as unknown as ConnectorService;

  const skillIndex = await SkillIndex.scan(skillsRoot);
  const app = await createWebServer({
    config, ownerId: "owner", version: "test", store, hub, worker, agent,
    modelService: fixture.service, modelVersion: () => 0,
    mcpManager, connectors,
    skills: { index: skillIndex, enabled: true },
    log: () => {},
  });
  return {
    app,
    skillsRoot,
    mcpJsonPath: join(directory, "mcp.json"),
    applied,
    broadcasts,
    oauthCalls,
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

test("MCP CRUD routes: create, list, patch, delete, import and test", async () => {
  const server = await startAdminServer();
  try {
    const created = await server.app.inject({
      method: "POST", url: "/api/v1/mcp/servers", headers: HEADERS,
      payload: { name: "wiki", transport: "http", url: "https://mcp.example/sse", headers: { A: "b" } },
    });
    assert.equal(created.statusCode, 201);
    const createdBody = created.json<{ server: { name: string; managed: boolean; headers: Record<string, string> }; items: unknown[] }>();
    assert.equal(createdBody.server.name, "wiki");
    assert.equal(createdBody.server.managed, true);
    assert.deepEqual(createdBody.server.headers, { A: "***" });

    const listed = await server.app.inject({ method: "GET", url: "/api/v1/mcp/servers", headers: HEADERS });
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.json<{ items: { name: string }[] }>().items[0]?.name, "wiki");

    const patched = await server.app.inject({
      method: "PATCH", url: "/api/v1/mcp/servers/wiki", headers: HEADERS,
      payload: { url: "https://mcp.example/v2" },
    });
    assert.equal(patched.statusCode, 200);
    const raw = JSON.parse(await readFile(server.mcpJsonPath, "utf8")) as { servers: { url: string }[] };
    assert.equal(raw.servers[0]?.url, "https://mcp.example/v2");

    const ghost = await server.app.inject({
      method: "PATCH", url: "/api/v1/mcp/servers/ghost", headers: HEADERS, payload: { url: "https://x.example" },
    });
    assert.equal(ghost.statusCode, 404);
    assert.equal(ghost.json<{ error: { code: string } }>().error.code, "MCP_SERVER_NOT_FOUND");

    const invalid = await server.app.inject({
      method: "POST", url: "/api/v1/mcp/servers", headers: HEADERS, payload: { name: "bad" },
    });
    assert.equal(invalid.statusCode, 400);
    assert.equal(invalid.json<{ error: { code: string } }>().error.code, "MCP_CONFIG_INVALID");

    const imported = await server.app.inject({
      method: "POST", url: "/api/v1/mcp/servers/import", headers: HEADERS,
      payload: { rawJson: JSON.stringify({ mcpServers: { gh: { url: "https://mcp.example/gh" } } }) },
    });
    assert.equal(imported.statusCode, 200);
    assert.deepEqual(imported.json<{ imported: string[] }>().imported, ["gh"]);

    const probed = await server.app.inject({
      method: "POST", url: "/api/v1/mcp/servers/test", headers: HEADERS,
      payload: { name: "p", transport: "http", url: "https://probe.example/mcp" },
    });
    assert.equal(probed.statusCode, 200);
    assert.equal(probed.json<{ ok: boolean }>().ok, true);

    const deleted = await server.app.inject({ method: "DELETE", url: "/api/v1/mcp/servers/wiki", headers: HEADERS });
    assert.equal(deleted.statusCode, 200);
    assert.equal(deleted.json<{ deleted: boolean; name: string }>().name, "wiki");

    assert.ok(server.broadcasts.some((entry) => entry.event === "mcp.changed"));
    assert.ok(server.applied.length >= 3); // create + patch + import + delete
  } finally {
    await server.close();
  }
});

test("skills routes: list, get, reload and delete", async () => {
  const server = await startAdminServer();
  try {
    await writeSkill(server.skillsRoot, "demo-skill", "Demo procedure");

    const reloaded = await server.app.inject({ method: "POST", url: "/api/v1/skills/reload", headers: HEADERS });
    assert.equal(reloaded.statusCode, 200);
    const reloadedBody = reloaded.json<{ enabled: boolean; items: { name: string; files: string[] }[] }>();
    assert.equal(reloadedBody.enabled, true);
    assert.equal(reloadedBody.items[0]?.name, "demo-skill");

    const listed = await server.app.inject({ method: "GET", url: "/api/v1/skills", headers: HEADERS });
    assert.equal(listed.statusCode, 200);
    const listBody = listed.json<{ dir: string; items: { name: string; updatedAt: string | null }[] }>();
    assert.equal(listBody.dir, server.skillsRoot);
    assert.ok(listBody.items[0]?.updatedAt !== null);

    const detail = await server.app.inject({ method: "GET", url: "/api/v1/skills/demo-skill", headers: HEADERS });
    assert.equal(detail.statusCode, 200);
    assert.match(detail.json<{ body: string }>().body, /Body of demo-skill/);

    const removed = await server.app.inject({ method: "DELETE", url: "/api/v1/skills/demo-skill", headers: HEADERS });
    assert.equal(removed.statusCode, 200);
    assert.equal(removed.json<{ deleted: boolean }>().deleted, true);

    const after = await server.app.inject({ method: "GET", url: "/api/v1/skills/demo-skill", headers: HEADERS });
    assert.equal(after.statusCode, 404);
    assert.equal(after.json<{ error: { code: string } }>().error.code, "SKILL_NOT_FOUND");

    const escaped = await server.app.inject({ method: "DELETE", url: "/api/v1/skills/..%2Fescape", headers: HEADERS });
    assert.equal(escaped.statusCode, 404);
  } finally {
    await server.close();
  }
});

test("connector oauth-config routes proxy the service surface", async () => {
  const server = await startAdminServer();
  try {
    const got = await server.app.inject({ method: "GET", url: "/api/v1/connectors/slack/oauth-config", headers: HEADERS });
    assert.equal(got.statusCode, 200);
    const view = got.json<{ provider: string; configured: boolean; source: string; callbackUrl: string }>();
    assert.equal(view.provider, "slack");
    assert.equal(view.source, "none");
    assert.match(view.callbackUrl, /\/api\/v1\/connectors\/oauth\/callback$/);

    const put = await server.app.inject({
      method: "PUT", url: "/api/v1/connectors/slack/oauth-config", headers: HEADERS,
      payload: { clientId: "app-id", clientSecret: "app-secret" },
    });
    assert.equal(put.statusCode, 200);
    assert.equal(put.json<{ source: string }>().source, "stored");
    assert.equal("clientSecret" in put.json<Record<string, unknown>>(), false);

    const completed = await server.app.inject({
      method: "POST", url: "/api/v1/connectors/slack/oauth/complete", headers: HEADERS,
      payload: { code: "code-1", state: "state-1" },
    });
    assert.equal(completed.statusCode, 200);
    assert.equal(completed.json<{ connection: { slug: string } }>().connection.slug, "sl");

    assert.deepEqual(server.oauthCalls, ["get:slack", "put:slack:app-id", "complete:slack:code-1:state-1"]);
  } finally {
    await server.close();
  }
});
