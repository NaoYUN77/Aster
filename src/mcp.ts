import { createHash } from "node:crypto";
import { join } from "node:path";
import type { TSchema } from "typebox";
import type { Schema } from "@earendil-works/pi-schema";
import {
  defineExtension,
  defineTool,
  type Extension,
  type ToolRegistration,
  type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import {
  McpAbortError,
  McpClient,
  McpConnectionClosedError,
  McpError,
  McpHttpError,
  McpTimeoutError,
  StdioTransport,
  StreamableHttpTransport,
  toLlmContent,
  type CallToolResult,
  type LlmContent,
  type McpFetch,
  type McpTransport,
  type Tool as McpTool,
} from "@earendil-works/pi-mcp";
import {
  adaptOAuthProvider,
  createMcpAuthProvider,
  discoverOAuthServerInfo,
  McpOAuthAuthorizationRequiredError,
  McpOAuthProvider,
  type McpAuthProvider,
  type McpOAuthClientOptions,
  type McpOAuthProviderOptions,
  type McpOAuthSettings,
  type OAuthChallenge,
  type OAuthDiscoveryState,
} from "@earendil-works/pi-mcp/oauth";
import { Compile } from "typebox/compile";
import type { McpAuthConfig, McpFileConfig, McpHttpServerConfig, McpServerConfig } from "./mcp-config.js";
import { FileOAuthStateStore, type FileOAuthStateStoreOptions } from "./mcp-oauth-store.js";
import type { GovernedTool, ToolAvailability, ToolGovernance } from "./tools.js";
import type { ToolPinConfig } from "./tool-pins.js";

const CLIENT_NAME = "personal-agent-base-durable";
const CLIENT_VERSION = "0.1.0";
const MAX_TOOLS_PER_SERVER = 100;
const MAX_TOOL_PAGES = 10;
// Total time one server may spend on tools/list, independent of how many pages it returns.
const MAX_DISCOVERY_MS = 30_000;
const MAX_TOOL_NAME = 64;
const MAX_DESCRIPTION = 4 * 1024;
const MAX_SCHEMA_BYTES = 16 * 1024;
const MAX_SCHEMA_DEPTH = 12;
const MAX_SCHEMA_PROPERTIES = 256;
const MAX_MESSAGE_BYTES = 1024 * 1024;
const MAX_STDERR_BYTES = 8 * 1024;
const MAX_OUTPUT_BYTES = 32 * 1024;
const MAX_OUTPUT_LINES = 1_000;
// The output bound only covers text; an image block would otherwise enter the durable transcript at any
// size. base64 is ASCII, so character count is a cheap upper bound on bytes.
const MAX_IMAGE_CHARS = 4 * 1024 * 1024;
const CLOSE_TIMEOUT_MS = 2_000;

export type McpToolInfo = Pick<McpTool, "name" | "description" | "inputSchema"> & Record<string, unknown>;

/** The part of a connected server the tool adapter and tests need. */
export interface McpConnection {
  readonly serverName: string;
  listTools(options?: { readonly signal?: AbortSignal }): Promise<McpToolInfo[]>;
  callTool(
    name: string,
    args: Record<string, unknown>,
    options: { readonly signal?: AbortSignal; readonly timeoutMs: number },
  ): Promise<CallToolResult>;
  close(): Promise<void>;
  /** Synchronously reports current availability, then observed connection changes. */
  subscribeAvailability(listener: (state: ToolAvailability) => void): () => void;
  subscribeDeclarationChanges?(listener: () => void): () => void;
}

export type McpConnectContext = {
  readonly dataDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  /** Legacy redirect hook; when omitted, runtime connections use `createMcpAuthProvider`. */
  readonly onOAuthRedirect?: (url: URL) => void | Promise<void>;
  /** Captures the server's latest WWW-Authenticate challenge for two-phase sign-in / step-up scope. */
  readonly onOAuthChallenge?: (challenge: OAuthChallenge) => void;
  /** Optional redirect URI the application uses for sign-in (passed to `createMcpAuthProvider`). */
  readonly oauthRedirectUrl?: string;
  /** Safe status lines only: server name, counts, and error codes. */
  readonly log?: (line: string) => void;
};

export type McpConnector = (server: McpServerConfig, context: McpConnectContext) => Promise<McpConnection>;

export type McpServerRuntimeInfo = {
  readonly name: string;
  readonly transport: "stdio" | "http";
  readonly hasOAuth: boolean;
  readonly available: boolean;
  readonly toolCount: number;
  readonly lastErrorCode?: string;
  readonly lastChallenge?: OAuthChallenge;
};

export type McpServerReconnectResult = {
  readonly serverName: string;
  readonly extension: Extension;
  readonly summaryExtension: Extension;
  readonly toolSearchExtension?: Extension;
  readonly toolCount: number;
};

/**
 * The registry-level delta of a hot-reloaded configuration. Per-server extensions that produced no
 * usable tools were never installed, so `removedExtensions` only lists extensions that exist.
 */
export type McpApplyResult = {
  readonly installed: readonly { readonly name: string; readonly extension: Extension }[];
  readonly removedExtensions: readonly string[];
  /** Present when the summary extension was not installed before and is now needed. */
  readonly summaryExtension?: Extension;
  /** Present when the first deferred tool search surface appears after boot. */
  readonly toolSearchExtension?: Extension;
};

export type McpHost = {
  readonly extensions: readonly Extension[];
  readonly pins?: ToolPinConfig;
  /** Replays every discovered server's state before returning. */
  subscribeAvailability(listener: (server: string, state: ToolAvailability) => void): () => void;
  /** Runtime status of all configured MCP servers (connected, auth-required, or unavailable). */
  servers?(): readonly McpServerRuntimeInfo[];
  /** Reconnect one configured server (e.g. after completing OAuth) and return its updated extensions. */
  reconnectServer?(name: string, options?: { readonly signal?: AbortSignal }): Promise<McpServerReconnectResult>;
  /**
   * Hot-reload: diff a new validated configuration against the live set. Changed servers are dropped
   * then reconnected; failed servers stay configured and surface through `servers()` with an error
   * code. Extensions are returned, never installed, so the caller applies them to its registry.
   */
  applyConfig?(next: McpFileConfig, options?: { readonly signal?: AbortSignal }): Promise<McpApplyResult>;
  close(): Promise<void>;
};

/** Connect one server and return the wrapper used by the tool adapter. */
export async function openMcpConnection(server: McpServerConfig, context: McpConnectContext): Promise<McpConnection> {
  const client = new McpClient({
    name: CLIENT_NAME,
    version: CLIENT_VERSION,
    requestTimeoutMs: server.timeoutMs,
  });

  if (server.transport === "stdio") {
    const transport = new StdioTransport({
      command: server.command,
      args: [...server.args],
      ...(server.cwd === undefined ? {} : { cwd: server.cwd }),
      env: childEnvironment(server, context.env),
      inheritEnv: false,
      stderr: "pipe",
      // Server stderr may contain credentials or user data; keep a bound, never log it.
      maxStderrBytes: MAX_STDERR_BYTES,
      maxMessageBytes: MAX_MESSAGE_BYTES,
      closeTimeoutMs: CLOSE_TIMEOUT_MS,
    });
    try {
      await connectWithTimeout(client, transport, server.connectTimeoutMs, context.signal);
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
    return wrapConnection(client, server, context.log);
  }

  let authProvider: McpAuthProvider | undefined;
  let transportAuth: ReturnType<typeof adaptOAuthProvider> | McpAuthProvider | undefined;
  if (server.auth !== undefined) {
    if (context.onOAuthRedirect !== undefined) {
      transportAuth = adaptOAuthProvider(createOAuthProvider(server, context.dataDir, context.onOAuthRedirect));
    } else {
      const clientOptions = mcpOAuthClientOptions(server, context.dataDir);
      authProvider = createMcpAuthProvider({
        serverUrl: clientOptions.serverUrl,
        store: clientOptions.store,
        clientName: clientOptions.clientName,
        settings: () => clientOptions.settings,
        onChallenge: (challenge) => context.onOAuthChallenge?.(challenge),
        ...(context.oauthRedirectUrl === undefined ? {} : { redirectUrl: context.oauthRedirectUrl }),
      });
      transportAuth = authProvider;
    }
  }
  const transport = new StreamableHttpTransport({
    url: server.url,
    headers: { ...server.headers },
    // The transport bounds SSE events but reads a JSON response whole, so bound those here too.
    fetch: boundedFetch,
    maxMessageBytes: MAX_MESSAGE_BYTES,
    ...(transportAuth === undefined ? {} : { authProvider: transportAuth }),
  });
  try {
    await connectWithTimeout(client, transport, server.connectTimeoutMs, context.signal);
  } catch (error) {
    await client.close().catch(() => {});
    await authProvider?.settled().catch(() => {});
    throw error;
  }
  return wrapConnection(client, server, context.log, authProvider);
}

/** Durable OAuth state file path for one MCP server. */
export function mcpOAuthStatePath(dataDir: string, serverName: string): string {
  return join(dataDir, "mcp-oauth", `${serverName}.json`);
}

/** pi-mcp 1.7 OAuth settings built from Aster's validated MCP server auth config. */
export function mcpOAuthSettings(auth: McpAuthConfig): McpOAuthSettings {
  return {
    callbackPort: auth.redirectPort,
    ...(auth.callbackUrl === undefined ? {} : { callbackUrl: auth.callbackUrl }),
    ...(auth.scope === undefined ? {} : { scope: auth.scope }),
    ...(auth.clientId === undefined ? {} : { clientId: auth.clientId }),
    ...(auth.clientSecret === undefined ? {} : { clientSecret: auth.clientSecret }),
    ...(auth.authorizationServerMetadataUrl === undefined
      ? {}
      : { authServerMetadataUrl: new URL(auth.authorizationServerMetadataUrl) }),
  };
}

/** Shared OAuth client options for runtime connections, the CLI, and the Web sign-in service. */
export function mcpOAuthClientOptions(
  server: McpHttpServerConfig,
  dataDir: string,
  storeOptions?: FileOAuthStateStoreOptions,
): McpOAuthClientOptions {
  if (server.auth === undefined) {
    throw new Error(`MCP server ${server.name} has no OAuth configuration`);
  }
  return {
    serverUrl: server.url,
    store: new FileOAuthStateStore(mcpOAuthStatePath(dataDir, server.name), storeOptions),
    settings: mcpOAuthSettings(server.auth),
    clientName: CLIENT_NAME,
  };
}

/** Flow options shared by the CLI and the runtime, so an authorization done once applies to both. */
export function mcpAuthFlowOptions(auth: McpAuthConfig): { authorizationServerMetadataUrl?: URL } {
  return auth.authorizationServerMetadataUrl === undefined
    ? {}
    : { authorizationServerMetadataUrl: new URL(auth.authorizationServerMetadataUrl) };
}

/**
 * The legacy `createOAuthProvider` path wraps `McpOAuthProvider` with explicit discovery metadata
 * when configured, kept for compatibility with callers and tests that construct a provider directly.
 */
class ConfiguredDiscoveryProvider extends McpOAuthProvider {
  readonly #serverUrl: URL;
  readonly #metadataUrl: URL;

  constructor(options: McpOAuthProviderOptions, serverUrl: URL, metadataUrl: URL) {
    super(options);
    this.#serverUrl = serverUrl;
    this.#metadataUrl = metadataUrl;
  }

  override async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    return await discoverOAuthServerInfo(this.#serverUrl, { authorizationServerMetadataUrl: this.#metadataUrl })
      .catch(() => super.discoveryState());
  }
}

export function createOAuthProvider(
  server: McpHttpServerConfig,
  dataDir: string,
  onRedirect: (url: URL) => void | Promise<void>,
): McpOAuthProvider {
  const auth = server.auth;
  if (auth === undefined) throw new Error(`MCP server ${server.name} has no OAuth configuration`);
  const options: McpOAuthProviderOptions = {
    serverUrl: server.url,
    redirectUrl: auth.callbackUrl ?? `http://127.0.0.1:${auth.redirectPort}/callback`,
    clientMetadata: { client_name: CLIENT_NAME, ...(auth.scope === undefined ? {} : { scope: auth.scope }) },
    ...(auth.clientId === undefined ? {} : { clientId: auth.clientId }),
    ...(auth.clientSecret === undefined ? {} : { clientSecret: auth.clientSecret }),
    store: new FileOAuthStateStore(mcpOAuthStatePath(dataDir, server.name)),
    onRedirect,
  };
  return auth.authorizationServerMetadataUrl === undefined
    ? new McpOAuthProvider(options)
    : new ConfiguredDiscoveryProvider(options, new URL(server.url), new URL(auth.authorizationServerMetadataUrl));
}

function wrapConnection(
  client: McpClient,
  server: McpServerConfig,
  log: ((line: string) => void) | undefined,
  authProvider?: McpAuthProvider,
): McpConnection {
  let closed = false;
  return {
    serverName: server.name,
    listTools: (options) => listToolsBounded(client, server.timeoutMs, options?.signal, log),
    callTool: (name, args, options) => client.callTool(name, args, { ...(options.signal === undefined ? {} : { signal: options.signal }), timeoutMs: options.timeoutMs }),
    subscribeDeclarationChanges(listener) {
      const notification = client.onNotification("notifications/tools/list_changed", listener);
      const error = client.onError(() => listener());
      return () => { notification(); error(); };
    },
    async close() {
      if (closed) return;
      closed = true;
      try {
        await client.close();
      } finally {
        await authProvider?.settled().catch(() => {});
      }
    },
    subscribeAvailability(listener) {
      const unsubscribe = client.onClose(() => listener("unavailable"));
      // onClose is not replayed by the SDK; discovery may already have observed a closure.
      listener(client.connectionState === "connected" ? "available" : "unavailable");
      return unsubscribe;
    },
  };
}

/**
 * List tools with our own page, count, and time bounds. `McpClient.listTools()` follows every page, so a
 * misbehaving server could make it allocate or stall without limit. Truncation is reported so the operator
 * can see that a server offers more than was registered.
 */
export async function listToolsBounded(
  client: Pick<McpClient, "request">,
  timeoutMs: number,
  signal?: AbortSignal,
  log: (line: string) => void = () => {},
): Promise<McpToolInfo[]> {
  const tools: McpToolInfo[] = [];
  // The deadline covers the whole listing: per-page timeouts alone would let 10 slow pages take 10 minutes.
  const discovery = new AbortController();
  const timer = setTimeout(() => discovery.abort(new McpTimeoutError(MAX_DISCOVERY_MS)), MAX_DISCOVERY_MS);
  const requestSignal = signal === undefined ? discovery.signal : AbortSignal.any([signal, discovery.signal]);
  let cursor: string | undefined;
  try {
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const result = await client.request<unknown>(
        "tools/list",
        cursor === undefined ? {} : { cursor },
        { timeoutMs, signal: requestSignal },
      ).catch((error: unknown) => {
        // The client reports its own abort, but the cause here is the discovery deadline.
        if (discovery.signal.aborted && !signal?.aborted) throw discovery.signal.reason;
        throw error;
      });
      const parsed = parseToolList(result);
      tools.push(...parsed.tools);
      if (tools.length >= MAX_TOOLS_PER_SERVER) {
        log(`MCP tool list truncated at ${MAX_TOOLS_PER_SERVER} tools`);
        return tools.slice(0, MAX_TOOLS_PER_SERVER);
      }
      cursor = parsed.nextCursor;
      if (cursor === undefined) return tools;
    }
    log(`MCP tool list truncated at ${MAX_TOOL_PAGES} pages (${tools.length} tools)`);
    return tools;
  } finally {
    clearTimeout(timer);
  }
}

function parseToolList(value: unknown): { tools: McpToolInfo[]; nextCursor?: string } {
  if (!isRecord(value) || !Array.isArray(value.tools)) throw new McpError(-32600, "Invalid MCP tools/list result");
  const tools = value.tools.filter(isMcpTool).map((tool) => ({
    name: tool.name,
    ...(typeof tool.description === "string" ? { description: tool.description } : {}),
    inputSchema: tool.inputSchema,
  }));
  const cursor = value.nextCursor;
  if (cursor !== undefined && cursor !== null && typeof cursor !== "string") {
    throw new McpError(-32600, "Invalid MCP tools/list cursor");
  }
  return { tools, ...(typeof cursor === "string" && cursor ? { nextCursor: cursor } : {}) };
}

function isMcpTool(value: unknown): value is McpTool {
  return isRecord(value) && typeof value.name === "string" && isRecord(value.inputSchema);
}

/**
 * Connect every configured server in parallel, build one extension per server, and install the
 * tool-search extension when at least one tool is available. A failed server is skipped; it never
 * prevents the agent from starting.
 */
export async function connectMcp(
  config: McpFileConfig | undefined,
  options: {
    readonly dataDir: string;
    readonly reserved: ReadonlySet<string>;
    readonly env?: NodeJS.ProcessEnv;
    readonly signal?: AbortSignal;
    readonly connect?: McpConnector;
    readonly log?: (line: string) => void;
    readonly oauthRedirectUrl?: string;
  },
): Promise<McpHost> {
  const log = options.log ?? ((line: string) => console.error(line));
  const connect = options.connect ?? openMcpConnection;
  const env = options.env ?? process.env;

  let liveServers = config?.servers ?? [];
  const serverConfigs = new Map(liveServers.map((s) => [s.name, s]));
  // Host-owned per-tool options and the pins view follow the latest applied configuration.
  let toolsConfig = config?.tools;
  let pinsValue: ToolPinConfig = { tools: config?.tools, residentToolBudgetTokens: config?.residentToolBudgetTokens };
  const lastErrorByServer = new Map<string, string>();
  const lastChallengeByServer = new Map<string, OAuthChallenge>();

  const buildConnectContext = (serverName: string, signal?: AbortSignal): McpConnectContext => ({
    dataDir: options.dataDir,
    env,
    ...(signal === undefined ? {} : { signal }),
    ...(options.oauthRedirectUrl === undefined ? {} : { oauthRedirectUrl: options.oauthRedirectUrl }),
    onOAuthChallenge: (challenge) => {
      lastChallengeByServer.set(serverName, challenge);
    },
    log,
  });

  const connectAndList = async (
    server: McpServerConfig,
    signal?: AbortSignal,
  ): Promise<{ connection: McpConnection; tools: McpToolInfo[] }> => {
    const connection = await connect(server, buildConnectContext(server.name, signal));
    try {
      const tools = await connection.listTools({ signal });
      return { connection, tools };
    } catch (error) {
      await connection.close().catch(() => {});
      throw error;
    }
  };

  const used = new Set(options.reserved);
  const extensions: Extension[] = [];
  const liveByServer = new Map<string, { connection: McpConnection; unsubscribe: () => void; toolNames: string[]; toolCount: number }>();
  const availability = new Map<string, ToolAvailability>();
  const listeners = new Set<(server: string, state: ToolAvailability) => void>();
  const update = (server: string, state: ToolAvailability) => {
    if (availability.get(server) === state) return;
    availability.set(server, state);
    for (const listener of [...listeners]) listener(server, state);
  };
  const summaryCounts = new Map<string, number>();

  const buildRegistrations = (
    server: McpServerConfig,
    connection: McpConnection,
    rawTools: readonly McpToolInfo[],
    taken: Set<string>,
  ): { registrations: ToolRegistration[]; names: string[] } => {
    // Every member of a sanitized-name collision group gets its identity-derived name. Otherwise a
    // newly discovered raw name that sorts first could take the old bare name and inherit its config.
    const tools = [...rawTools].sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    const nameCounts = new Map<string, number>();
    for (const info of tools) {
      const base = mcpToolNameBase(server.name, info.name);
      nameCounts.set(base, (nameCounts.get(base) ?? 0) + 1);
    }
    const registrations: ToolRegistration[] = [];
    const names: string[] = [];
    for (const info of tools) {
      const base = mcpToolNameBase(server.name, info.name);
      const name = mcpToolName(server.name, info.name, taken, nameCounts.get(base)! > 1);
      if (name === undefined) {
        log(`MCP server ${server.name}: tool skipped (name collision)`);
        continue;
      }
      const tool = buildMcpTool(server, connection, info, name, toolsConfig?.[name]?.authz);
      if (tool === undefined) {
        log(`MCP server ${server.name}: tool skipped (unsupported schema)`);
        continue;
      }
      taken.add(name);
      names.push(name);
      registrations.push(tool);
    }
    return { registrations, names };
  };

  const buildSummaryExtension = (): Extension => defineExtension({
    name: "mcp-servers",
    sections: [{
      key: "mcp",
      render: () => {
        if (summaryCounts.size === 0) return "";
        const parts = [...summaryCounts.entries()].map(([name, count]) => `${name} (${count})`);
        return `MCP servers connected: ${parts.join(", ")}. Their tools are loaded on demand: call tool_search with a task or tool name before calling one.`;
      },
    }],
  });

  const watchServer = (server: McpServerConfig, connection: McpConnection): (() => void) =>
    connection.subscribeAvailability((state) => {
      const previous = availability.get(server.name);
      update(server.name, state);
      if (previous !== state && (previous !== undefined || state === "unavailable")) {
        log(`MCP server ${server.name} ${state === "available" ? "reconnected" : "disconnected"}`);
      }
    });

  const installLiveServer = (
    server: McpServerConfig,
    connection: McpConnection,
    names: string[],
    toolCount: number,
  ): void => {
    const health = watchServer(server, connection);
    liveByServer.set(server.name, {
      connection,
      unsubscribe: () => { health(); },
      toolNames: names,
      toolCount,
    });
    summaryCounts.set(server.name, toolCount);
  };

  /** Drop a server completely: close the connection, free its tool names, clear its status. */
  const dropServer = async (name: string): Promise<void> => {
    const record = liveByServer.get(name);
    if (record !== undefined) {
      record.unsubscribe();
      await record.connection.close().catch(() => {});
      liveByServer.delete(name);
      for (const toolName of record.toolNames) used.delete(toolName);
      summaryCounts.delete(name);
    }
    availability.delete(name);
    lastErrorByServer.delete(name);
    lastChallengeByServer.delete(name);
  };

  const recordFailure = (server: McpServerConfig, error: unknown): void => {
    const code = mcpErrorCode(error);
    lastErrorByServer.set(server.name, code);
    log(`MCP server ${server.name} unavailable (${code})`);
  };

  const results = await Promise.all(liveServers.map(async (server) => {
    try {
      const { connection, tools } = await connectAndList(server, options.signal);
      return { server, connection, tools };
    } catch (error) {
      return { server, error };
    }
  }));

  for (const result of results) {
    if ("error" in result) {
      recordFailure(result.server, result.error);
      continue;
    }
    const { server, connection } = result;
    const { registrations, names } = buildRegistrations(server, connection, result.tools, used);
    if (registrations.length === 0) {
      await connection.close().catch(() => {});
      log(`MCP server ${server.name} provides no usable tools`);
      continue;
    }
    lastErrorByServer.delete(server.name);
    lastChallengeByServer.delete(server.name);
    installLiveServer(server, connection, names, registrations.length);
    // Installing an extension with an existing name replaces it, so the server-derived names must never
    // coincide with the summary extension below. SERVER_NAME allows "info", and the prefix differs.
    extensions.push(defineExtension({ name: `mcp-server-${server.name}`, tools: registrations }));
  }

  let hasSummary = false;
  let hasToolSearch = false;
  if (summaryCounts.size > 0) {
    extensions.push(buildSummaryExtension());
    extensions.push(createToolSearchExtension());
    hasSummary = true;
    hasToolSearch = true;
  }

  const listServers = (): readonly McpServerRuntimeInfo[] => liveServers.map((server) => {
    const record = liveByServer.get(server.name);
    const state = availability.get(server.name);
    const lastErrorCode = lastErrorByServer.get(server.name);
    const lastChallenge = lastChallengeByServer.get(server.name);
    return {
      name: server.name,
      transport: server.transport,
      hasOAuth: server.transport === "http" && server.auth !== undefined,
      available: state === "available",
      toolCount: record?.toolCount ?? 0,
      ...(lastErrorCode === undefined ? {} : { lastErrorCode }),
      ...(lastChallenge === undefined ? {} : { lastChallenge }),
    };
  });

  let closed = false;
  return {
    extensions,
    get pins() { return pinsValue; },
    subscribeAvailability(listener) {
      listeners.add(listener);
      for (const [server, state] of availability) listener(server, state);
      return () => { listeners.delete(listener); };
    },
    servers(): readonly McpServerRuntimeInfo[] {
      return listServers();
    },
    async applyConfig(next: McpFileConfig, applyOptions?: { readonly signal?: AbortSignal }): Promise<McpApplyResult> {
      if (closed) throw coded("MCP host is closed", "MCP_CLOSED");
      const nextByName = new Map(next.servers.map((server) => [server.name, server]));
      const sameConfig = (left: McpServerConfig | undefined, right: McpServerConfig | undefined) =>
        left !== undefined && right !== undefined && JSON.stringify(left) === JSON.stringify(right);

      // Drop removed and changed servers; unchanged ones keep their live connection and tool names.
      const removedExtensions: string[] = [];
      for (const [name, previous] of [...serverConfigs]) {
        const incoming = nextByName.get(name);
        if (sameConfig(previous, incoming)) continue;
        const hadExtension = liveByServer.has(name);
        await dropServer(name);
        if (hadExtension) removedExtensions.push(`mcp-server-${name}`);
      }

      // Connect new and changed servers. A failure keeps the server configured with an error code;
      // it never blocks the rest of the reload.
      const installed: { name: string; extension: Extension }[] = [];
      for (const server of next.servers) {
        if (sameConfig(serverConfigs.get(server.name), server) && liveByServer.has(server.name)) continue;
        let connection: McpConnection;
        let rawTools: McpToolInfo[];
        try {
          ({ connection, tools: rawTools } = await connectAndList(server, applyOptions?.signal));
        } catch (error) {
          recordFailure(server, error);
          continue;
        }
        const { registrations, names } = buildRegistrations(server, connection, rawTools, used);
        if (registrations.length === 0) {
          await connection.close().catch(() => {});
          log(`MCP server ${server.name} provides no usable tools`);
          continue;
        }
        lastErrorByServer.delete(server.name);
        lastChallengeByServer.delete(server.name);
        installLiveServer(server, connection, names, registrations.length);
        installed.push({ name: server.name, extension: defineExtension({ name: `mcp-server-${server.name}`, tools: registrations }) });
        log(`MCP server ${server.name} connected (${registrations.length} tools)`);
      }

      serverConfigs.clear();
      for (const server of next.servers) serverConfigs.set(server.name, server);
      liveServers = [...next.servers];
      toolsConfig = next.tools;
      pinsValue = { tools: next.tools, residentToolBudgetTokens: next.residentToolBudgetTokens };

      let summaryExtension: Extension | undefined;
      let toolSearchExtension: Extension | undefined;
      if (summaryCounts.size > 0 && !hasSummary) {
        summaryExtension = buildSummaryExtension();
        hasSummary = true;
      }
      if (summaryCounts.size > 0 && !hasToolSearch) {
        toolSearchExtension = createToolSearchExtension();
        hasToolSearch = true;
      }
      return {
        installed,
        removedExtensions,
        ...(summaryExtension === undefined ? {} : { summaryExtension }),
        ...(toolSearchExtension === undefined ? {} : { toolSearchExtension }),
      };
    },
    async reconnectServer(name: string, reconnectOptions?: { readonly signal?: AbortSignal }): Promise<McpServerReconnectResult> {
      if (closed) throw coded("MCP host is closed", "MCP_CLOSED");
      const server = serverConfigs.get(name);
      if (server === undefined) {
        throw coded(`Unknown MCP server: ${name}`, "MCP_SERVER_NOT_FOUND");
      }
      let connection: McpConnection;
      let rawTools: McpToolInfo[];
      try {
        connection = await connect(server, buildConnectContext(server.name, reconnectOptions?.signal));
        try {
          rawTools = await connection.listTools({ signal: reconnectOptions?.signal });
        } catch (error) {
          await connection.close().catch(() => {});
          throw error;
        }
      } catch (error) {
        const code = mcpErrorCode(error);
        lastErrorByServer.set(server.name, code);
        log(`MCP server ${server.name} reconnect failed (${code})`);
        throw error;
      }

      const previous = liveByServer.get(server.name);
      const nextUsed = new Set(used);
      if (previous !== undefined) {
        for (const oldName of previous.toolNames) nextUsed.delete(oldName);
      }
      const { registrations, names } = buildRegistrations(server, connection, rawTools, nextUsed);
      if (registrations.length === 0) {
        await connection.close().catch(() => {});
        throw coded(`MCP server ${server.name} provides no usable tools`, "MCP_NO_TOOLS");
      }

      if (previous !== undefined) {
        previous.unsubscribe();
        await previous.connection.close().catch(() => {});
        for (const oldName of previous.toolNames) used.delete(oldName);
      }
      for (const assigned of names) used.add(assigned);

      lastErrorByServer.delete(server.name);
      lastChallengeByServer.delete(server.name);
      const health = connection.subscribeAvailability((state) => {
        const prev = availability.get(server.name);
        update(server.name, state);
        if (prev !== state && (prev !== undefined || state === "unavailable")) {
          log(`MCP server ${server.name} ${state === "available" ? "reconnected" : "disconnected"}`);
        }
      });
      liveByServer.set(server.name, {
        connection,
        unsubscribe: () => { health(); },
        toolNames: names,
        toolCount: registrations.length,
      });
      summaryCounts.set(server.name, registrations.length);

      const extension = defineExtension({ name: `mcp-server-${server.name}`, tools: registrations });
      const summaryExtension = buildSummaryExtension();
      let toolSearchExtension: Extension | undefined;
      if (!hasToolSearch) {
        toolSearchExtension = createToolSearchExtension();
        hasToolSearch = true;
      }
      log(`MCP server ${server.name} connected (${registrations.length} tools)`);
      return {
        serverName: server.name,
        extension,
        summaryExtension,
        ...(toolSearchExtension === undefined ? {} : { toolSearchExtension }),
        toolCount: registrations.length,
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      const records = [...liveByServer.values()];
      for (const record of records) {
        record.unsubscribe();
        update(record.connection.serverName, "unavailable");
      }
      listeners.clear();
      await Promise.all(records.map(async (record) => {
        await record.connection.close().catch(() => {});
      }));
    },
  };
}

/**
 * A provider-safe, deterministic name. The name depends only on the server and raw tool name, so a
 * durable call finds the same tool after a restart. `used` only decides whether a name is available;
 * callers must assign names in a stable order for the bare name to go to the same raw tool.
 */
function mcpToolNameBase(serverName: string, rawToolName: string): string {
  return `mcp__${sanitizeSegment(serverName)}__${sanitizeSegment(rawToolName) || "tool"}`;
}

export function mcpToolName(
  serverName: string,
  rawToolName: string,
  used: ReadonlySet<string>,
  forceHashed = false,
): string | undefined {
  const base = mcpToolNameBase(serverName, rawToolName);
  const suffix = `_${createHash("sha256").update(`${serverName}\0${rawToolName}`).digest("hex").slice(0, 8)}`;
  const hashed = `${base.slice(0, MAX_TOOL_NAME - suffix.length)}${suffix}`;
  // Collision groups force every member to its raw-identity-derived candidate. For ordinary tools,
  // retain the readable bare name and use the hash only when it conflicts with a reserved name.
  for (const candidate of forceHashed ? [hashed] : [base, hashed]) {
    if (candidate.length <= MAX_TOOL_NAME && !used.has(candidate)) return candidate;
  }
  return undefined;
}

export function buildMcpTool(
  server: McpServerConfig,
  connection: McpConnection,
  info: McpToolInfo,
  name: string,
  authz: ToolGovernance["authz"] = "write",
): GovernedTool | undefined {
  const schema = normalizeSchema(info.inputSchema);
  if (schema === undefined) return undefined;
  const governance: ToolGovernance = {
    source: { kind: "mcp", server: server.name },
    trust: "untrusted",
    authz,
  };
  return Object.assign(defineTool({
    name,
    description: sanitizeDescription(info.description, info.name),
    // pi-durable accepts any JSON Schema object as `parameters`; the brand only records the argument
    // type, which a schema the remote server wrote cannot express.
    parameters: schema as Schema<Record<string, unknown>>,
    replay: "unsafe",
    deferred: true,
    outputLimits: { maxBytes: MAX_OUTPUT_BYTES, maxLines: MAX_OUTPUT_LINES, retain: "head" },
    execute: async (args, _api, context): Promise<ToolExecutionResult> => {
      let result: CallToolResult;
      try {
        result = await connection.callTool(info.name, args, {
          ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
          timeoutMs: server.timeoutMs,
        });
      } catch (error) {
        throw mapMcpToolError(error, server.name);
      }
      return {
        output: boundedLlmContent(toLlmContent(result), info.name),
        isError: result.isError === true,
        details: { server: server.name, tool: info.name },
      };
    },
  }), { governance });
}

/**
 * The harness bounds text only, and an image becomes part of the durable transcript and every later
 * request, so images are dropped here instead of being stored at whatever size the server sent.
 */
function boundedLlmContent(content: LlmContent[], toolName: string): LlmContent[] {
  return content.flatMap((block) => {
    if (block.type !== "image" || block.data.length <= MAX_IMAGE_CHARS) return [block];
    return [{ type: "text", text: `[image from ${toolName} omitted: ${block.mimeType} exceeds the output limit]` }];
  });
}

/**
 * Bound the HTTP response body the transport reads as JSON; the transport bounds SSE events but reads a
 * JSON response whole. Event streams are left alone: they are long-lived and bounded per event, so a
 * total-byte limit would cut a healthy stream off.
 */
const boundedFetch: McpFetch = async (input, init) => {
  const response = await fetch(input, init);
  if (response.body === null || response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream")) {
    return response;
  }
  const tooLarge = () => new McpError(-32603, `MCP response exceeds ${MAX_MESSAGE_BYTES} bytes`);
  const length = response.headers.get("content-length");
  if (length !== null && Number(length) > MAX_MESSAGE_BYTES) {
    await response.body.cancel().catch(() => {});
    throw tooLarge();
  }
  let received = 0;
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      received += chunk.byteLength;
      if (received > MAX_MESSAGE_BYTES) {
        controller.error(tooLarge());
        return;
      }
      controller.enqueue(chunk);
    },
  }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
};

function normalizeSchema(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  if (value.type !== undefined && value.type !== "object") return undefined;
  if (value.properties !== undefined && !isRecord(value.properties)) return undefined;
  if (value.required !== undefined && (!Array.isArray(value.required) || value.required.some((entry) => typeof entry !== "string"))) return undefined;
  if (!scanSchema(value)) return undefined;
  const normalized = {
    ...value,
    type: "object",
    properties: isRecord(value.properties) ? value.properties : {},
  };
  try {
    Compile(normalized as TSchema);
  } catch {
    return undefined;
  }
  return normalized;
}

function sanitizeDescription(description: unknown, fallback: string): string {
  const text = typeof description === "string" && description.trim() ? description : fallback;
  return text.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, MAX_DESCRIPTION);
}

function sanitizeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_");
}

function childEnvironment(server: Extract<McpServerConfig, { transport: "stdio" }>, env: NodeJS.ProcessEnv): Record<string, string> {
  if (server.inheritEnv) return { ...env, ...server.env } as Record<string, string>;
  const names = [
    "PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "NPM_CONFIG_CACHE", "npm_config_cache",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
    "NODE_USE_ENV_PROXY", "NODE_EXTRA_CA_CERTS",
    "SystemRoot", "ComSpec", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  ];
  const inherited: Record<string, string> = {};
  for (const name of names) {
    const value = env[name];
    if (value !== undefined) inherited[name] = value;
  }
  return { ...inherited, ...server.env };
}

async function connectWithTimeout(
  client: McpClient,
  transport: McpTransport,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal?.aborted) throw signal.reason ?? new Error("MCP connection aborted");
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  // A typed error, so the log reports MCP_TIMEOUT instead of a generic connect failure.
  const timer = setTimeout(() => controller.abort(new McpTimeoutError(timeoutMs)), timeoutMs);
  const stop = new Promise<never>((_resolve, reject) => {
    const fail = () => reject(controller.signal.reason ?? new Error("MCP connection aborted"));
    if (controller.signal.aborted) fail();
    else controller.signal.addEventListener("abort", fail, { once: true });
  });
  try {
    await Promise.race([client.connect(transport), stop]);
  } catch (error) {
    // connect() has no signal option; closing the client is what stops the child process or fetch.
    await client.close().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

/** Safe code for logs; never includes a message, URL, header, or server stderr. */
export function mcpErrorCode(error: unknown): string {
  if (error instanceof McpOAuthAuthorizationRequiredError) return "MCP_AUTH_REQUIRED";
  if (error instanceof McpTimeoutError) return "MCP_TIMEOUT";
  if (error instanceof McpConnectionClosedError) return "MCP_CLOSED";
  if (error instanceof McpHttpError) return `MCP_HTTP_${error.status}`;
  if (error instanceof McpError) return "MCP_PROTOCOL";
  if (error instanceof McpAbortError) return "MCP_ABORTED";
  return "MCP_CONNECT_FAILED";
}

function mapMcpToolError(error: unknown, serverName: string): Error {
  // Cancellation belongs to the base's tool task; do not turn it into a business failure.
  if (error instanceof McpAbortError) return error;
  if (error instanceof McpOAuthAuthorizationRequiredError) {
    return coded(`MCP server ${serverName} requires authorization. Run: npm run mcp:auth -- ${serverName}`, "MCP_AUTH_REQUIRED");
  }
  if (error instanceof McpTimeoutError) return coded(`MCP server ${serverName} timed out`, "MCP_TIMEOUT");
  if (error instanceof McpConnectionClosedError) return coded(`MCP server ${serverName} is not connected`, "MCP_CLOSED");
  if (error instanceof McpHttpError) return coded(`MCP server ${serverName} returned HTTP ${error.status}`, `MCP_HTTP_${error.status}`);
  if (error instanceof McpError) return coded(`MCP server ${serverName} returned a protocol error`, "MCP_PROTOCOL");
  return coded(`MCP server ${serverName} call failed`, "MCP_FAILED");
}

function coded(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

/**
 * Bound the untrusted server schema before TypeBox compiles it. The depth walk runs first: JSON.stringify
 * is recursive, so measuring the byte size of a deeply nested document would throw before any bound applied.
 * The walk is iterative for the same reason. References are rejected because the harness validates
 * arguments against this document alone.
 */
function scanSchema(root: Record<string, unknown>): boolean {
  let propertyCount = 0;
  const stack: { value: unknown; level: number }[] = [{ value: root, level: 0 }];
  while (stack.length > 0) {
    const { value, level } = stack.pop()!;
    if (level > MAX_SCHEMA_DEPTH) return false;
    if (Array.isArray(value)) {
      for (const entry of value) stack.push({ value: entry, level: level + 1 });
      continue;
    }
    if (!isRecord(value)) continue;
    if (Object.hasOwn(value, "$ref")) return false;
    for (const [key, entry] of Object.entries(value)) {
      if (key === "properties" && isRecord(entry)) {
        propertyCount += Object.keys(entry).length;
        if (propertyCount > MAX_SCHEMA_PROPERTIES) return false;
      }
      stack.push({ value: entry, level: level + 1 });
    }
  }
  return byteLength(root) <= MAX_SCHEMA_BYTES;
}

/** Byte size of the schema as it would be sent; the depth bound above has already made this safe. */
function byteLength(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "");
  } catch {
    // Unserializable values (a cycle, or nesting deeper than the walk allowed) are not a usable schema.
    return Number.POSITIVE_INFINITY;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
