import { access } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import type { SseEventName } from "./http/events.js";
import type { McpFileConfig, McpServerConfig } from "./mcp-config.js";
import { McpConfigError, validateMcpConfig } from "./mcp-config.js";
import type { McpApplyResult, McpHost } from "./mcp.js";
import type { McpOAuthService, McpServerSummary } from "./mcp-oauth-service.js";
import {
  describeServerEntry,
  normalizeImportedEntry,
  parseMcpImport,
  readRawMcpFile,
  writeMcpFile,
  type McpServerEntry,
} from "./mcp-store.js";

const MAX_SERVERS = 8;
const TEST_TIMEOUT_MS = 5_000;
const WARNING_INDEX = /^servers\[(\d+)\]:/;

export class McpManagerError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "McpManagerError";
  }
}

/** List shape: the runtime summary plus safe config echo (never resolved secrets). */
export type McpServerView = McpServerSummary & {
  /** `false` for host-managed servers (local connector processes) that do not live in mcp.json. */
  readonly managed: boolean;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly headers?: Readonly<Record<string, string>>;
  readonly envKeys?: readonly string[];
};

export type McpTestResult = {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly toolCount?: number;
  readonly message?: string;
};

export type McpManagerOptions = {
  readonly configPath: string;
  readonly explicit: boolean;
  readonly host: McpHost;
  /** Summary provider whose server list tracks the applied config. */
  readonly oauth: Pick<McpOAuthService, "listServers" | "updateConfig">;
  /** Host-injected servers (stdio connectors); they are never editable through this API. */
  readonly extraServers?: readonly McpServerConfig[];
  /** Applies the returned extension delta to the tool registry and sub-agent list. */
  readonly applyExtensions?: (result: McpApplyResult) => void;
  readonly broadcast?: (event: SseEventName, data: unknown) => void;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
  readonly log?: (line: string) => void;
  readonly now?: () => number;
};

/**
 * Runtime CRUD for `mcp.json`: every mutation validates the merged document, writes the file
 * atomically, hot-reloads connections through `McpHost.applyConfig`, mirrors the new server list
 * into the OAuth service, and reports `mcp.changed` so the Web UI refreshes without a restart.
 */
export class McpManager {
  readonly #configPath: string;
  readonly #host: McpHost;
  readonly #oauth: McpManagerOptions["oauth"];
  readonly #externalNames: ReadonlySet<string>;
  readonly #extraServers: readonly McpServerConfig[];
  readonly #applyExtensions: McpManagerOptions["applyExtensions"];
  readonly #broadcast: McpManagerOptions["broadcast"];
  readonly #env: NodeJS.ProcessEnv;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  #writing = Promise.resolve();

  constructor(options: McpManagerOptions) {
    this.#configPath = options.configPath;
    this.#host = options.host;
    this.#oauth = options.oauth;
    this.#extraServers = options.extraServers ?? [];
    this.#externalNames = new Set(this.#extraServers.map((server) => server.name));
    this.#applyExtensions = options.applyExtensions;
    this.#broadcast = options.broadcast;
    this.#env = options.env ?? process.env;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#now = options.now ?? (() => Date.now());
  }

  async list(): Promise<{ items: McpServerView[] }> {
    const raw = await this.#raw();
    const entries = new Map(raw.servers.map((entry) => [entry.name as string, entry]));
    const summaries = await this.#oauth.listServers();
    return {
      items: summaries.map((summary) => {
        const entry = entries.get(summary.name);
        return { ...summary, managed: entry !== undefined, ...describeServerEntry(entry) };
      }),
    };
  }

  async create(input: unknown): Promise<{ server: McpServerView; items: McpServerView[] }> {
    const entry = this.#entryFromBody(input, undefined);
    const name = entry.name as string;
    this.#assertMutableName(name, true);
    return this.#queue(async () => {
      const raw = await this.#raw();
      if (raw.servers.some((existing) => existing.name === name)) {
        throw new McpManagerError("MCP_SERVER_EXISTS", `MCP server ${name} already exists`, 409);
      }
      const items = await this.#commit([...raw.servers, entry], new Set([name]));
      return { server: this.#find(items, name), items };
    });
  }

  async update(name: string, patch: unknown): Promise<{ server: McpServerView; items: McpServerView[] }> {
    this.#assertMutableName(name, false);
    return this.#queue(async () => {
      const raw = await this.#raw();
      const index = raw.servers.findIndex((entry) => entry.name === name);
      if (index < 0) {
        throw new McpManagerError("MCP_SERVER_NOT_FOUND", `Unknown MCP server: ${name}`, 404);
      }
      const entry = this.#entryFromBody(patch, raw.servers[index]);
      const servers = raw.servers.map((existing, position) => (position === index ? entry : existing));
      const items = await this.#commit(servers, new Set([name]));
      return { server: this.#find(items, name), items };
    });
  }

  async remove(name: string): Promise<{ deleted: true; name: string; items: McpServerView[] }> {
    this.#assertMutableName(name, false);
    return this.#queue(async () => {
      const raw = await this.#raw();
      if (!raw.servers.some((entry) => entry.name === name)) {
        throw new McpManagerError("MCP_SERVER_NOT_FOUND", `Unknown MCP server: ${name}`, 404);
      }
      const items = await this.#commit(raw.servers.filter((entry) => entry.name !== name), new Set([name]));
      return { deleted: true as const, name, items };
    });
  }

  async importServers(rawJson: unknown): Promise<{ imported: string[]; items: McpServerView[] }> {
    if (typeof rawJson !== "string" || rawJson.trim() === "") {
      throw new McpManagerError("MCP_CONFIG_INVALID", "rawJson must be a non-empty JSON string", 400);
    }
    let incoming: McpServerEntry[];
    try {
      incoming = parseMcpImport(rawJson);
    } catch (error) {
      throw wrapInvalid(error);
    }
    for (const entry of incoming) this.#assertMutableName(entry.name as string, true);
    return this.#queue(async () => {
      const raw = await this.#raw();
      const incomingNames = new Set(incoming.map((entry) => entry.name as string));
      const merged = [
        ...raw.servers.filter((entry) => !incomingNames.has(entry.name as string)),
        ...incoming,
      ];
      const items = await this.#commit(merged, incomingNames);
      return { imported: [...incomingNames], items };
    });
  }

  /**
   * Dry-run a candidate entry: validate it, then probe reachability (HTTP fetch or stdio command
   * resolution). Nothing is written and no connection is opened.
   */
  async test(input: unknown): Promise<McpTestResult> {
    const started = this.#now();
    const latency = () => Math.max(0, this.#now() - started);
    let entry: McpServerEntry;
    try {
      entry = this.#entryFromBody(input, undefined);
    } catch (error) {
      return { ok: false, latencyMs: latency(), message: error instanceof Error ? error.message : "invalid server" };
    }
    const validated = validateMcpConfig({ servers: [entry] }, this.#env);
    const problem = validated.error ?? validated.warnings[0];
    const server = validated.config?.servers[0];
    if (problem !== undefined || server === undefined) {
      return { ok: false, latencyMs: latency(), message: problem ?? "invalid server entry" };
    }

    if (server.transport === "http") {
      try {
        const response = await this.#fetch(server.url, {
          method: "GET",
          headers: { ...server.headers },
          signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
        });
        await response.body?.cancel().catch(() => {});
        return {
          ok: true,
          latencyMs: latency(),
          message: `HTTP ${response.status}`,
        };
      } catch {
        return { ok: false, latencyMs: latency(), message: "endpoint is unreachable" };
      }
    }

    const resolved = await this.#commandExists(server.command);
    return resolved
      ? { ok: true, latencyMs: latency(), message: `command ${server.command} resolves` }
      : { ok: false, latencyMs: latency(), message: `command ${server.command} is not executable or not on PATH` };
  }

  async #commandExists(command: string): Promise<boolean> {
    const executable = async (candidate: string): Promise<boolean> => {
      try {
        await access(candidate);
        return true;
      } catch {
        return false;
      }
    };
    if (command.includes("/") || command.includes("\\") || isAbsolute(command)) {
      return executable(command);
    }
    const exts = process.platform === "win32"
      ? (this.#env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
      : [""];
    for (const directory of (this.#env.PATH ?? "").split(delimiter).filter(Boolean)) {
      for (const ext of exts) {
        if (await executable(join(directory, `${command}${ext}`))) return true;
      }
    }
    return false;
  }

  /** Serialize file mutations: two writers racing would interleave reads and lose one update. */
  #queue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#writing.then(operation, operation);
    this.#writing = run.then(() => {}, () => {});
    return run;
  }

  async #raw() {
    try {
      return await readRawMcpFile(this.#configPath);
    } catch (error) {
      throw wrapInvalid(error);
    }
  }

  /**
   * Validate → write → hot-reload → mirror → broadcast. `changedNames` scopes validation warnings:
   * an unrelated legacy entry that fails today must not block an edit to a healthy server.
   */
  async #commit(servers: McpServerEntry[], changedNames: ReadonlySet<string>): Promise<McpServerView[]> {
    if (servers.length > MAX_SERVERS) {
      throw new McpManagerError("MCP_CONFIG_INVALID", `at most ${MAX_SERVERS} servers are allowed`, 400);
    }
    const file = await this.#raw();
    const candidate = {
      servers,
      ...(file.tools === undefined ? {} : { tools: file.tools }),
      ...(file.residentToolBudgetTokens === undefined ? {} : { residentToolBudgetTokens: file.residentToolBudgetTokens }),
    };
    const validated = validateMcpConfig(candidate, this.#env);
    if (validated.error !== undefined || validated.config === undefined) {
      throw new McpManagerError("MCP_CONFIG_INVALID", validated.error ?? "MCP config is invalid", 400);
    }
    const changedIndexes = new Set<number>();
    servers.forEach((entry, index) => {
      if (changedNames.has(entry.name as string)) changedIndexes.add(index);
    });
    for (const warning of validated.warnings) {
      const match = WARNING_INDEX.exec(warning);
      if (match !== null && changedIndexes.has(Number(match[1]))) {
        throw new McpManagerError("MCP_CONFIG_INVALID", warning.slice(match[0].length).trim(), 400);
      }
    }

    await writeMcpFile(this.#configPath, candidate);

    // The file owns its names; host-managed extras fill the rest, exactly like startup merging.
    const fileNames = new Set(validated.config.servers.map((server) => server.name));
    const merged: McpFileConfig = {
      ...validated.config,
      servers: [
        ...validated.config.servers,
        ...this.#extraServers.filter((server) => !fileNames.has(server.name)),
      ],
    };

    if (this.#host.applyConfig !== undefined) {
      try {
        const applied = await this.#host.applyConfig(merged);
        this.#applyExtensions?.(applied);
      } catch (error) {
        // The file is already written; a restart reconciles. Report the failure so the caller
        // knows the running set diverges from the file.
        throw new McpManagerError(
          "MCP_RELOAD_FAILED",
          `MCP config saved but hot-reload failed (${(error as { code?: string }).code ?? "UNKNOWN"})`,
          500,
        );
      }
    }
    this.#oauth.updateConfig(merged);
    this.#broadcast?.("mcp.changed", { changed: [...changedNames] });
    return (await this.list()).items;
  }

  /** Build a canonical raw entry from a create body or a patch over `existing`. */
  #entryFromBody(body: unknown, existing: McpServerEntry | undefined): McpServerEntry {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new McpManagerError("MCP_CONFIG_INVALID", "request body must be an object", 400);
    }
    const input = body as Record<string, unknown>;
    const base: Record<string, unknown> = existing === undefined ? {} : { ...existing };
    for (const [key, value] of Object.entries(input)) {
      if (key === "name") continue;
      if (value === null) {
        delete base[key];
        if (key === "oauth") delete base.auth;
      } else {
        base[key] = value;
      }
    }
    const name = typeof input.name === "string" ? input.name : existing?.name;
    if (typeof name !== "string") {
      throw new McpManagerError("MCP_CONFIG_INVALID", "name is required", 400);
    }
    if (typeof input.name === "string" && existing !== undefined && input.name !== existing.name) {
      throw new McpManagerError("MCP_CONFIG_INVALID", "server name cannot be changed", 400);
    }
    try {
      return normalizeImportedEntry(name, base);
    } catch (error) {
      throw wrapInvalid(error);
    }
  }

  #assertMutableName(name: unknown, creating: boolean): void {
    if (typeof name !== "string" || name === "") {
      throw new McpManagerError("MCP_CONFIG_INVALID", "server name is required", 400);
    }
    if (this.#externalNames.has(name)) {
      throw new McpManagerError(
        "MCP_SERVER_EXTERNAL",
        `MCP server ${name} is managed by a connector, not mcp.json`,
        409,
      );
    }
    if (creating === false) return;
  }

  #find(items: McpServerView[], name: string): McpServerView {
    const server = items.find((item) => item.name === name);
    if (server === undefined) {
      throw new McpManagerError("MCP_SERVER_NOT_FOUND", `Unknown MCP server: ${name}`, 404);
    }
    return server;
  }
}

function wrapInvalid(error: unknown): McpManagerError {
  if (error instanceof McpManagerError) return error;
  const message = error instanceof McpConfigError ? error.message : "invalid MCP server definition";
  return new McpManagerError("MCP_CONFIG_INVALID", message, 400);
}
