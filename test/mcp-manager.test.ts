import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { McpConfigError, type McpFileConfig, type McpServerConfig } from "../src/mcp-config.js";
import type { McpHost } from "../src/mcp.js";
import { McpManager, McpManagerError } from "../src/mcp-manager.js";
import type { McpServerSummary } from "../src/mcp-oauth-service.js";
import { describeServerEntry, normalizeImportedEntry, parseMcpImport, readRawMcpFile } from "../src/mcp-store.js";

const EXTRA_SERVER: McpServerConfig = {
  name: "conn_local",
  transport: "stdio",
  command: "bridge",
  args: [],
  cwd: "/",
  env: {},
  inheritEnv: false,
  timeoutMs: 60_000,
  connectTimeoutMs: 10_000,
};

function harness(options: { applyFails?: boolean } = {}) {
  const applied: McpFileConfig[] = [];
  let live: McpFileConfig = { servers: [] };
  const host: McpHost = {
    extensions: [],
    subscribeAvailability: () => () => {},
    async applyConfig(next) {
      applied.push(next);
      if (options.applyFails === true) {
        throw Object.assign(new Error("reload boom"), { code: "MCP_CONNECT_FAILED" });
      }
      live = next;
      return { installed: [], removedExtensions: [] };
    },
    async close() {},
  };
  const oauth = {
    async listServers(): Promise<McpServerSummary[]> {
      return live.servers.map((server) => ({
        name: server.name,
        transport: server.transport,
        ...(server.transport === "http" ? { url: server.url } : {}),
        hasOAuth: server.transport === "http" && "auth" in server && server.auth !== undefined,
        authStatus: "none" as const,
        available: true,
        toolCount: 1,
      }));
    },
    updateConfig(next: McpFileConfig) {
      live = next;
    },
  };
  const broadcasts: { event: string; data: unknown }[] = [];
  return { applied, broadcasts, host, oauth };
}

async function setup(options: {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  extraServers?: readonly McpServerConfig[];
  applyFails?: boolean;
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), "aster-mcp-manager-"));
  const configPath = join(directory, "mcp.json");
  const { applied, broadcasts, host, oauth } = harness(options);
  const manager = new McpManager({
    configPath,
    explicit: false,
    host,
    oauth,
    ...(options.extraServers === undefined ? {} : { extraServers: options.extraServers }),
    broadcast: (event, data) => broadcasts.push({ event, data }),
    env: options.env ?? process.env,
    ...(options.fetchImpl === undefined ? {} : { fetch: options.fetchImpl }),
    log: () => {},
  });
  const readFileJson = async () => JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
  return {
    configPath,
    manager,
    applied,
    broadcasts,
    readFileJson,
    async close() {
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("create writes the raw file, hot-reloads, broadcasts and echoes a masked view", async () => {
  const it = await setup({ env: { ...process.env, MCP_TOKEN: "resolved-value" } });
  try {
    const result = await it.manager.create({
      name: "wiki",
      transport: "http",
      url: "https://mcp.example/sse",
      headers: { Authorization: "Bearer ${MCP_TOKEN}" },
    });
    assert.equal(result.server.name, "wiki");
    assert.equal(result.server.managed, true);
    assert.deepEqual(result.server.headers, { Authorization: "***" });
    assert.equal(result.items.length, 1);

    // The file keeps the ${ENV} reference verbatim; only the echoed view masks it.
    const raw = await it.readFileJson();
    const entry = (raw.servers as Record<string, unknown>[])[0];
    assert.equal(entry?.name, "wiki");
    assert.equal((entry?.headers as Record<string, unknown>).Authorization, "Bearer ${MCP_TOKEN}");

    assert.equal(it.applied.length, 1);
    assert.equal(it.applied[0]?.servers[0]?.name, "wiki");
    assert.deepEqual(it.broadcasts, [{ event: "mcp.changed", data: { changed: ["wiki"] } }]);
  } finally {
    await it.close();
  }
});

test("create echoes stdio command, args and env key names", async () => {
  const it = await setup({ env: { ...process.env, INNER_VALUE: "v" } });
  try {
    const result = await it.manager.create({
      name: "local",
      transport: "stdio",
      command: "node",
      args: ["srv.js", "--flag"],
      env: { INNER_VALUE: "${INNER_VALUE}" },
    });
    assert.equal(result.server.command, "node");
    assert.deepEqual(result.server.args, ["srv.js", "--flag"]);
    assert.deepEqual(result.server.envKeys, ["INNER_VALUE"]);
    const raw = await it.readFileJson();
    const entry = (raw.servers as Record<string, unknown>[])[0];
    assert.equal((entry?.env as Record<string, unknown>).INNER_VALUE, "${INNER_VALUE}");
  } finally {
    await it.close();
  }
});

test("update patches fields, refuses rename and reports unknown names", async () => {
  const it = await setup();
  try {
    await it.manager.create({ name: "wiki", transport: "http", url: "https://mcp.example/a", headers: { A: "b" } });
    const patched = await it.manager.update("wiki", { url: "https://mcp.example/b", headers: null });
    assert.equal(patched.server.managed, true);
    const raw = await it.readFileJson();
    const entry = (raw.servers as Record<string, unknown>[])[0];
    assert.equal(entry?.url, "https://mcp.example/b");
    assert.equal(entry?.headers, undefined);

    await assert.rejects(
      it.manager.update("wiki", { name: "renamed" }),
      (error) => error instanceof McpManagerError && error.code === "MCP_CONFIG_INVALID" && error.status === 400,
    );
    await assert.rejects(
      it.manager.update("ghost", { url: "https://mcp.example/c" }),
      (error) => error instanceof McpManagerError && error.code === "MCP_SERVER_NOT_FOUND" && error.status === 404,
    );
    await assert.rejects(
      it.manager.create({ name: "wiki", transport: "http", url: "https://mcp.example/dup" }),
      (error) => error instanceof McpManagerError && error.code === "MCP_SERVER_EXISTS" && error.status === 409,
    );
  } finally {
    await it.close();
  }
});

test("oauth: null on update clears the stored auth block", async () => {
  const it = await setup();
  try {
    await it.manager.create({ name: "remote", transport: "http", url: "https://mcp.example/oauth", oauth: {} });
    let raw = await it.readFileJson();
    assert.deepEqual((raw.servers as Record<string, unknown>[])[0]?.auth, { type: "oauth" });
    await it.manager.update("remote", { oauth: null });
    raw = await it.readFileJson();
    const entry = (raw.servers as Record<string, unknown>[])[0];
    assert.equal(entry?.auth, undefined);
    assert.equal(entry?.oauth, undefined);
  } finally {
    await it.close();
  }
});

test("remove deletes the entry and host-managed names are protected", async () => {
  const it = await setup({ extraServers: [EXTRA_SERVER] });
  try {
    await it.manager.create({ name: "wiki", transport: "http", url: "https://mcp.example/a" });
    const removed = await it.manager.remove("wiki");
    assert.equal(removed.deleted, true);
    assert.equal(removed.name, "wiki");
    assert.equal(((await it.readFileJson()).servers as unknown[]).length, 0);

    await assert.rejects(
      it.manager.remove("conn_local"),
      (error) => error instanceof McpManagerError && error.code === "MCP_SERVER_EXTERNAL" && error.status === 409,
    );
    await assert.rejects(
      it.manager.create({ name: "conn_local", transport: "http", url: "https://mcp.example/x" }),
      (error) => error instanceof McpManagerError && error.code === "MCP_SERVER_EXTERNAL",
    );
    // The extra server rides along in the applied merge.
    assert.equal(it.applied.at(-1)?.servers.some((server) => server.name === "conn_local"), true);
  } finally {
    await it.close();
  }
});

test("list marks file entries managed and host entries unmanaged", async () => {
  const it = await setup({ extraServers: [EXTRA_SERVER] });
  try {
    await it.manager.create({ name: "wiki", transport: "http", url: "https://mcp.example/a" });
    const { items } = await it.manager.list();
    const wiki = items.find((item) => item.name === "wiki");
    const conn = items.find((item) => item.name === "conn_local");
    assert.equal(wiki?.managed, true);
    assert.equal(conn?.managed, false);
    assert.equal(conn?.command, undefined);
  } finally {
    await it.close();
  }
});

test("import normalizes alias shapes, merges and hot-reloads", async () => {
  const it = await setup();
  try {
    await it.manager.create({ name: "keep", transport: "http", url: "https://mcp.example/keep" });
    const result = await it.manager.importServers(JSON.stringify({
      mcpServers: {
        gh: { type: "sse", url: "https://mcp.example/gh", headers: { A: "b" } },
        runner: { command: "node", args: ["r.js"] },
        authd: { url: "https://mcp.example/authd", oauth: {} },
      },
    }));
    assert.deepEqual(new Set(result.imported), new Set(["gh", "runner", "authd"]));

    const raw = await it.readFileJson();
    const entries = raw.servers as Record<string, unknown>[];
    const gh = entries.find((entry) => entry.name === "gh");
    const runner = entries.find((entry) => entry.name === "runner");
    const authd = entries.find((entry) => entry.name === "authd");
    assert.equal(gh?.transport, "http"); // `sse` folds into `http`
    assert.equal(runner?.transport, "stdio"); // inferred from `command`
    assert.deepEqual(authd?.auth, { type: "oauth" }); // `oauth` becomes a tagged `auth`
    assert.equal(authd?.oauth, undefined);
    assert.equal(entries.some((entry) => entry.name === "keep"), true);
    assert.equal(result.items.length, 4);
  } finally {
    await it.close();
  }
});

test("import overwrites a same-named entry and rejects garbage", async () => {
  const it = await setup();
  try {
    await it.manager.create({ name: "gh", transport: "http", url: "https://mcp.example/old" });
    const result = await it.manager.importServers(JSON.stringify({ servers: { gh: { url: "https://mcp.example/new" } } }));
    assert.deepEqual(result.imported, ["gh"]);
    const raw = await it.readFileJson();
    const entries = raw.servers as Record<string, unknown>[];
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.url, "https://mcp.example/new");

    await assert.rejects(it.manager.importServers("{ not json"),
      (error) => error instanceof McpManagerError && error.code === "MCP_CONFIG_INVALID");
    await assert.rejects(it.manager.importServers("{}"),
      (error) => error instanceof McpManagerError && error.code === "MCP_CONFIG_INVALID");
    await assert.rejects(it.manager.importServers(""),
      (error) => error instanceof McpManagerError && error.code === "MCP_CONFIG_INVALID");
  } finally {
    await it.close();
  }
});

test("test probes http endpoints and resolves stdio commands without writing", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aster-mcp-probe-"));
  const probe = join(directory, "probe-tool");
  await writeFile(probe, "#!/bin/sh\n");
  const it = await setup({
    env: { PATH: "" },
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://up.example/mcp") return new Response("", { status: 200 });
      throw new Error("connection refused");
    }) as typeof fetch,
  });
  try {
    const up = await it.manager.test({ name: "up", transport: "http", url: "https://up.example/mcp" });
    assert.equal(up.ok, true);
    assert.equal(up.message, "HTTP 200");

    const down = await it.manager.test({ name: "down", transport: "http", url: "https://down.example/mcp" });
    assert.equal(down.ok, false);
    assert.match(down.message ?? "", /unreachable/);

    const stdio = await it.manager.test({ name: "s", transport: "stdio", command: probe });
    assert.equal(stdio.ok, true);
    const missing = await it.manager.test({ name: "s", transport: "stdio", command: join(directory, "nope") });
    assert.equal(missing.ok, false);

    const invalid = await it.manager.test({ name: "bad", transport: "http" });
    assert.equal(invalid.ok, false);

    // Nothing was persisted.
    const raw = await readRawMcpFile(it.configPath);
    assert.equal(raw.servers.length, 0);
  } finally {
    await it.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("validation failure rejects before the file is written", async () => {
  const it = await setup();
  try {
    await assert.rejects(
      it.manager.create({ name: "bad", transport: "http" }),
      (error) => error instanceof McpManagerError && error.code === "MCP_CONFIG_INVALID" && error.status === 400,
    );
    const raw = await readRawMcpFile(it.configPath);
    assert.equal(raw.servers.length, 0);
    assert.equal(it.applied.length, 0);
    assert.equal(it.broadcasts.length, 0);
  } finally {
    await it.close();
  }
});

test("a failed hot-reload reports MCP_RELOAD_FAILED but keeps the file", async () => {
  const it = await setup({ applyFails: true });
  try {
    await assert.rejects(
      it.manager.create({ name: "wiki", transport: "http", url: "https://mcp.example/a" }),
      (error) => error instanceof McpManagerError && error.code === "MCP_RELOAD_FAILED" && error.status === 500,
    );
    const raw = await it.readFileJson();
    assert.equal((raw.servers as unknown[]).length, 1);
  } finally {
    await it.close();
  }
});

test("mcp-store: raw read, import shapes and masked echo", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aster-mcp-store-"));
  try {
    // A missing file is an empty document.
    assert.deepEqual(await readRawMcpFile(join(directory, "absent.json")), { servers: [] });

    const bad = join(directory, "bad.json");
    await writeFile(bad, "{ nope");
    await assert.rejects(readRawMcpFile(bad), McpConfigError);

    // All four accepted import shapes produce canonical entries.
    const fromMap = parseMcpImport(JSON.stringify({ mcpServers: { a: { url: "https://x.example" } } }));
    assert.equal(fromMap[0]?.transport, "http");
    const fromServersMap = parseMcpImport(JSON.stringify({ servers: { a: { command: "node" } } }));
    assert.equal(fromServersMap[0]?.transport, "stdio");
    const fromArray = parseMcpImport(JSON.stringify({ servers: [{ name: "a", transport: "http", url: "https://x.example" }] }));
    assert.equal(fromArray[0]?.name, "a");
    const bareMap = parseMcpImport(JSON.stringify({ a: { command: "node" } }));
    assert.equal(bareMap[0]?.name, "a");

    const normalized = normalizeImportedEntry("svc", { type: "sse", url: "https://x.example", oauth: { scope: "s" } });
    assert.equal(normalized.transport, "http");
    assert.deepEqual(normalized.auth, { type: "oauth", scope: "s" });
    assert.equal(normalized.oauth, undefined);
    assert.equal(normalized.type, undefined);

    const echo = describeServerEntry({
      command: "node",
      args: ["a.js"],
      headers: { A: "plain-value", B: "other" },
      env: { ONE: "1", TWO: "2" },
    });
    assert.deepEqual(echo.headers, { A: "***", B: "***" });
    assert.deepEqual(echo.envKeys, ["ONE", "TWO"]);
    assert.deepEqual(echo.args, ["a.js"]);
    assert.equal(echo.command, "node");
    assert.deepEqual(describeServerEntry(undefined), {});
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
