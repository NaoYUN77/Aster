import assert from "node:assert/strict";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { McpRefreshLockBusyError } from "@earendil-works/pi-mcp/oauth";
import { openAgent } from "../src/agent.js";
import { EventHub } from "../src/http/events.js";
import { createWebServer } from "../src/http/server.js";
import { WebRequestStore } from "../src/http/store.js";
import { RequestWorker } from "../src/http/worker.js";
import { connectMcp, type McpConnection } from "../src/mcp.js";
import type { McpFileConfig } from "../src/mcp-config.js";
import { McpOAuthService, McpOAuthServiceError } from "../src/mcp-oauth-service.js";
import { FileOAuthStateStore } from "../src/mcp-oauth-store.js";
import { createModelSelectionService } from "../src/model-control.js";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, MemoryStorage } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { readConfig } from "../src/config.js";

test("FileOAuthStateStore.withRefreshLock serializes callers, reclaims stale locks, and throws on busy timeout", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-oauth-lock-"));
  try {
    const statePath = join(dir, "notion.json");
    const store = new FileOAuthStateStore(statePath, { lockTimeoutMs: 120, staleLockMs: 500 });

    // 1. Concurrent in-process callers run strictly serially.
    const events: string[] = [];
    await Promise.all([
      store.withRefreshLock(async () => {
        events.push("start-1");
        await delay(40);
        events.push("end-1");
      }),
      store.withRefreshLock(async () => {
        events.push("start-2");
        events.push("end-2");
      }),
    ]);
    assert.deepEqual(events, ["start-1", "end-1", "start-2", "end-2"]);

    // 2. An active external lock file causes McpRefreshLockBusyError after lockTimeoutMs.
    const lockPath = `${statePath}.lock`;
    await writeFile(lockPath, JSON.stringify({ pid: 999999, at: Date.now() }), "utf8");
    await assert.rejects(
      store.withRefreshLock(async () => "should-not-run"),
      (error: unknown) => error instanceof McpRefreshLockBusyError,
    );

    // 3. A stale lock file older than staleLockMs is reclaimed automatically.
    const past = new Date(Date.now() - 5_000);
    await utimes(lockPath, past, past);
    const result = await store.withRefreshLock(async () => "reclaimed");
    assert.equal(result, "reclaimed");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("McpOAuthService supports two-phase callback & pasted URL completion, state replay protection, and SSE events", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-mcp-oauth-svc-"));
  const hub = new EventHub(() => {});
  const broadcasts: { event: string; data: unknown }[] = [];
  const origBroadcast = hub.broadcast.bind(hub);
  hub.broadcast = (event, data) => {
    broadcasts.push({ event, data });
    origBroadcast(event, data);
  };

  try {
    const config: McpFileConfig = {
      servers: [
        {
          name: "notion",
          transport: "http",
          url: "https://mcp.notion.example/mcp",
          headers: {},
          auth: { type: "oauth", redirectPort: 8765, scope: "read write" },
          timeoutMs: 30_000,
          connectTimeoutMs: 10_000,
        },
        {
          name: "localfs",
          transport: "stdio",
          command: "echo",
          args: [],
          env: {},
          inheritEnv: false,
          timeoutMs: 30_000,
          connectTimeoutMs: 10_000,
        },
      ],
    };

    const completedCalls: { state: string; code: string; redirectUrl: string }[] = [];
    const reconnectedServers: string[] = [];
    let counter = 0;

    const service = new McpOAuthService({
      config,
      dataDir: dir,
      hub,
      onAuthorized: async (serverName) => {
        reconnectedServers.push(serverName);
        return { toolCount: 3 };
      },
      startSignIn: async (opts) => {
        counter += 1;
        return {
          kind: "redirect",
          authorizationUrl: `https://auth.notion.example/authorize?state=st_${counter}`,
          redirectUrl: opts.redirectUrl,
          state: `st_${counter}`,
          scope: "read write",
        };
      },
      completeSignIn: async (opts) => {
        completedCalls.push({
          state: opts.response.state ?? "",
          code: opts.response.code,
          redirectUrl: opts.redirectUrl,
        });
      },
    });

    const list = await service.listServers();
    assert.equal(list.length, 2);
    assert.equal(list[0]!.name, "notion");
    assert.equal(list[0]!.hasOAuth, true);
    assert.equal(list[0]!.authStatus, "auth_required");
    assert.equal(list[1]!.name, "localfs");
    assert.equal(list[1]!.hasOAuth, false);
    assert.equal(list[1]!.authStatus, "none");

    // 1. Web callback flow
    const started1 = await service.startSignIn("notion", {
      redirectUrl: "http://127.0.0.1:8787/api/v1/mcp/oauth/callback",
    });
    assert.equal(started1.kind, "redirect");
    assert.equal(started1.state, "st_1");

    const done1 = await service.completeCallback({ state: "st_1", code: "code-abc" });
    assert.equal(done1.serverName, "notion");
    assert.equal(done1.reconnected, true);
    assert.equal(done1.toolCount, 3);
    assert.deepEqual(completedCalls[0], {
      state: "st_1",
      code: "code-abc",
      redirectUrl: "http://127.0.0.1:8787/api/v1/mcp/oauth/callback",
    });
    assert.deepEqual(reconnectedServers, ["notion"]);
    assert.ok(broadcasts.some((b) => b.event === "mcp.changed"));

    // State replay must be rejected.
    await assert.rejects(
      service.completeCallback({ state: "st_1", code: "code-abc" }),
      (error: unknown) => error instanceof McpOAuthServiceError && error.code === "MCP_OAUTH_STATE_INVALID",
    );

    // 2. Pasted redirect URL flow (SSH/remote fallback)
    const started2 = await service.startSignIn("notion", {
      redirectUrl: "http://127.0.0.1:8765/callback",
    });
    assert.equal(started2.kind, "redirect");
    assert.equal(started2.state, "st_2");

    // Wrong host/state rejected cleanly without consuming valid flow? Note: responseFromRedirectUrl throws before delete.
    await assert.rejects(
      service.completePastedUrl({
        serverName: "notion",
        state: "st_2",
        pastedUrl: "https://evil.example/callback?code=x&state=st_2",
      }),
      (error: unknown) => error instanceof McpOAuthServiceError && error.code === "MCP_OAUTH_REDIRECT_INVALID",
    );

    const done2 = await service.completePastedUrl({
      serverName: "notion",
      state: "st_2",
      pastedUrl: "http://127.0.0.1:8765/callback?code=code-pasted&state=st_2",
    });
    assert.equal(done2.serverName, "notion");
    assert.equal(done2.reconnected, true);
    assert.equal(completedCalls[1]!.code, "code-pasted");
  } finally {
    hub.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("HTTP server exposes /api/v1/mcp/servers and two-phase OAuth start/callback/complete routes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-http-mcp-oauth-"));
  const store = new WebRequestStore(join(dir, "web.sqlite"));
  const hub = new EventHub(() => {});
  const faux = fauxProvider({ provider: "faux" });
  const models = createModels();
  models.setProvider(faux.provider);
  const chain = [models.getModel("faux", "faux-1")!];
  const modelService = createModelSelectionService({ provider: "faux", models, chain });
  const agent = {
    reply: async () => "ok",
    steer: async () => { throw new Error("unused"); },
    abort: async () => {},
    history: async () => ({ messages: [], nextCursor: null, hasMore: false }),
    modelService,
  };
  const worker = new RequestWorker({ store, agent, hub, ownerId: "owner" });

  const mcpOAuth = new McpOAuthService({
    config: {
      servers: [{
        name: "github",
        transport: "http",
        url: "https://mcp.github.example/mcp",
        headers: {},
        auth: { type: "oauth", redirectPort: 8899 },
        timeoutMs: 30_000,
        connectTimeoutMs: 10_000,
      }],
    },
    dataDir: dir,
    hub,
    onAuthorized: async () => ({ toolCount: 2 }),
    startSignIn: async (opts) => ({
      kind: "redirect",
      authorizationUrl: "https://auth.github.example/authorize?state=st_http_1",
      redirectUrl: opts.redirectUrl,
      state: "st_http_1",
    }),
    completeSignIn: async () => {},
  });

  const app = await createWebServer({
    config: {
      host: "127.0.0.1",
      port: 8787,
      allowedOrigins: [],
      trustProxy: false,
      staticDir: join(dir, "missing-static"),
    },
    ownerId: "owner",
    version: "1.0.0",
    store,
    hub,
    worker,
    agent,
    modelService,
    modelVersion: () => 1,
    mcpOAuth,
    log: () => {},
  });

  try {
    const listRes = await app.inject({ method: "GET", url: "/api/v1/mcp/servers" });
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.json().items.length, 1);
    assert.equal(listRes.json().items[0].name, "github");

    const startRes = await app.inject({
      method: "POST",
      url: "/api/v1/mcp/servers/github/oauth/start",
      headers: { "x-aster-client": "test", host: "127.0.0.1:8787" },
      payload: { mode: "web" },
    });
    assert.equal(startRes.statusCode, 200);
    assert.equal(startRes.json().kind, "redirect");
    assert.equal(startRes.json().redirectUrl, "http://127.0.0.1:8787/api/v1/mcp/oauth/callback");

    const cbRes = await app.inject({
      method: "GET",
      url: "/api/v1/mcp/oauth/callback?state=st_http_1&code=valid-code",
    });
    assert.equal(cbRes.statusCode, 200);
    assert.match(cbRes.body, /MCP 授权成功/);
    assert.match(cbRes.body, /github/);

    // Complete via pasted URL flow
    const startLoopback = await app.inject({
      method: "POST",
      url: "/api/v1/mcp/servers/github/oauth/start",
      headers: { "x-aster-client": "test" },
      payload: { mode: "loopback" },
    });
    assert.equal(startLoopback.statusCode, 200);
    assert.equal(startLoopback.json().redirectUrl, "http://127.0.0.1:8899/callback");

    const pasteRes = await app.inject({
      method: "POST",
      url: "/api/v1/mcp/servers/github/oauth/complete",
      headers: { "x-aster-client": "test" },
      payload: {
        state: "st_http_1",
        redirectUrl: "http://127.0.0.1:8899/callback?code=pasted-code&state=st_http_1",
      },
    });
    assert.equal(pasteRes.statusCode, 200);
    assert.equal(pasteRes.json().reconnected, true);
    assert.equal(pasteRes.json().toolCount, 2);
  } finally {
    await app.close();
    hub.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("connectMcp.reconnectServer dynamically connects a previously unavailable server and updates availability", async () => {
  let attempt = 0;
  const host = await connectMcp({
    servers: [{
      name: "docs",
      transport: "http",
      url: "https://mcp.docs.example/mcp",
      headers: {},
      auth: { type: "oauth", redirectPort: 8765 },
      timeoutMs: 10_000,
      connectTimeoutMs: 5_000,
    }],
  }, {
    dataDir: tmpdir(),
    reserved: new Set<string>(),
    log: () => {},
    connect: async (server): Promise<McpConnection> => {
      attempt += 1;
      if (attempt === 1) throw new Error("unauthorized");
      return {
        serverName: server.name,
        listTools: async () => [{ name: "search", description: "Search docs", inputSchema: { type: "object", properties: {} } }],
        callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
        close: async () => {},
        subscribeAvailability: (listener) => {
          listener("available");
          return () => {};
        },
      };
    },
  });

  try {
    assert.equal(host.servers?.()[0]?.available, false);
    assert.equal(host.servers?.()[0]?.toolCount, 0);

    const seenStates: string[] = [];
    const unsub = host.subscribeAvailability((server, state) => seenStates.push(`${server}:${state}`));

    const reconnected = await host.reconnectServer!("docs");
    assert.equal(reconnected.serverName, "docs");
    assert.equal(reconnected.toolCount, 1);
    assert.equal(reconnected.extension.name, "mcp-server-docs");
    assert.ok(reconnected.toolSearchExtension !== undefined);
    assert.equal(host.servers?.()[0]?.available, true);
    assert.equal(host.servers?.()[0]?.toolCount, 1);
    assert.ok(seenStates.includes("docs:available"));
    unsub();
  } finally {
    await host.close();
  }
});

test("routine conversations configure per-conversation compaction (enabled=true, backgroundTokens=0)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aster-routine-compaction-"));
  const faux = fauxProvider({ provider: "faux" });
  faux.setResponses([fauxAssistantMessage("Routine done.")]);
  const models = createModels();
  models.setProvider(faux.provider);
  const storage = new MemoryStorage();

  const config = {
    provider: "faux",
    model: "faux-1",
    dataDir: dir,
    mcpConfigPath: join(dir, "mcp.json"),
    mcpConfigExplicit: false,
    channel: { kind: "web" as const, ownerId: "owner" },
    memory: {
      enabled: false,
      timezone: "UTC",
      reserveTokens: 4_000,
      budget: { working: 1_000, summary: 2_000, recent: 4_000 },
    },
    dreaming: { enabled: false },
  } as unknown as ReturnType<typeof readConfig>;

  const agent = await openAgent(config, models, storage);
  try {
    const result = await agent.routineRun({
      routineId: 7,
      conversationId: undefined,
      requestId: "routine-7-run-1",
      title: "Morning check",
      brief: "Check status",
      timezone: "UTC",
      delivery: "always",
      text: "Run now",
      timeoutMs: 30_000,
      signal: new AbortController().signal,
    });
    assert.equal(result.text, "Routine done.");

    const record = await storage.findDocument(
      { scope: { kind: "conversation", conversationId: result.conversationId as never }, kind: "pi.agent" },
      "current",
      BACKGROUND_CONTEXT,
    );
    assert.ok(record);
    const stored = await storage.document(record.id, "current", BACKGROUND_CONTEXT);
    const agentState = stored?.value as { compaction?: { enabled?: boolean; backgroundTokens?: number } } | undefined;
    assert.equal(agentState?.compaction?.enabled, true);
    assert.equal(agentState?.compaction?.backgroundTokens, 0);
    void AgentDoc;
  } finally {
    await agent.close();
    await rm(dir, { recursive: true, force: true });
  }
});
