import {
  completeMcpSignIn,
  McpSignInCancelledError,
  OAuthError,
  responseFromRedirectUrl,
  startMcpSignIn,
  type McpAuthorizationResponse,
  type McpSignInOptions,
  type McpSignInRedirect,
  type McpSignInStart,
  type OAuthChallenge,
} from "@earendil-works/pi-mcp/oauth";
import type { EventHub } from "./http/events.js";
import type { McpAuthConfig, McpFileConfig, McpHttpServerConfig, McpServerConfig } from "./mcp-config.js";
import { mcpErrorCode, mcpOAuthClientOptions, mcpOAuthStatePath, type McpHost, type McpServerRuntimeInfo } from "./mcp.js";
import { FileOAuthStateStore } from "./mcp-oauth-store.js";

const PENDING_TTL_MS = 10 * 60_000;
const MAX_PENDING_FLOWS = 64;

export type McpOAuthErrorCode =
  | "MCP_SERVER_NOT_FOUND"
  | "MCP_OAUTH_NOT_CONFIGURED"
  | "MCP_OAUTH_STATE_INVALID"
  | "MCP_OAUTH_REDIRECT_INVALID"
  | "MCP_OAUTH_CANCELLED"
  | "MCP_OAUTH_FAILED";

export class McpOAuthServiceError extends Error {
  constructor(
    readonly code: McpOAuthErrorCode,
    message: string,
    readonly httpStatus = 400,
  ) {
    super(message);
    this.name = "McpOAuthServiceError";
  }
}

export type McpServerSummary = {
  readonly name: string;
  readonly transport: "stdio" | "http";
  readonly url?: string;
  readonly hasOAuth: boolean;
  readonly authStatus: "none" | "authorized" | "auth_required";
  readonly available: boolean;
  readonly toolCount: number;
  readonly redirectPort?: number;
  readonly callbackUrl?: string;
  readonly lastErrorCode?: string;
};

export type McpSignInStartResult =
  | {
      readonly kind: "authorized";
      readonly serverName: string;
      readonly reconnected: boolean;
      readonly toolCount: number;
      readonly reconnectErrorCode?: string;
    }
  | {
      readonly kind: "redirect";
      readonly serverName: string;
      readonly authorizationUrl: string;
      readonly redirectUrl: string;
      readonly state: string;
      readonly scope?: string;
    };

export type McpSignInCompleteResult = {
  readonly serverName: string;
  readonly reconnected: boolean;
  readonly toolCount: number;
  readonly reconnectErrorCode?: string;
};

type OAuthHttpServer = McpHttpServerConfig & { readonly auth: McpAuthConfig };

type PendingSignIn = {
  readonly serverName: string;
  readonly redirectUrl: string;
  readonly authorization: McpSignInRedirect;
  readonly challenge?: OAuthChallenge;
  readonly createdAt: number;
};

export type McpOAuthServiceOptions = {
  readonly config: McpFileConfig | undefined;
  readonly dataDir: string;
  readonly host?: McpHost;
  readonly hub?: EventHub;
  readonly onAuthorized?: (serverName: string) => Promise<{ toolCount: number } | void>;
  readonly log?: (line: string) => void;
  /** Test seam for `startMcpSignIn`. */
  readonly startSignIn?: (options: McpSignInOptions) => Promise<McpSignInStart>;
  /** Test seam for `completeMcpSignIn`. */
  readonly completeSignIn?: (
    options: McpSignInOptions & { authorization: McpSignInRedirect; response: McpAuthorizationResponse },
  ) => Promise<void>;
  /** Test seam for wall clock. */
  readonly now?: () => number;
};

/**
 * Coordinates two-phase MCP OAuth (`startMcpSignIn` + `completeMcpSignIn`) for the Web API and
 * live-reconnects authorized MCP servers without restarting Aster.
 */
export class McpOAuthService {
  #servers: readonly McpServerConfig[];
  readonly #dataDir: string;
  readonly #host: McpHost | undefined;
  readonly #hub: EventHub | undefined;
  readonly #onAuthorized: McpOAuthServiceOptions["onAuthorized"];
  readonly #log: (line: string) => void;
  readonly #startSignIn: (options: McpSignInOptions) => Promise<McpSignInStart>;
  readonly #completeSignIn: (
    options: McpSignInOptions & { authorization: McpSignInRedirect; response: McpAuthorizationResponse },
  ) => Promise<void>;
  readonly #now: () => number;
  readonly #pending = new Map<string, PendingSignIn>();

  constructor(options: McpOAuthServiceOptions) {
    this.#servers = options.config?.servers ?? [];
    this.#dataDir = options.dataDir;
    this.#host = options.host;
    this.#hub = options.hub;
    this.#onAuthorized = options.onAuthorized;
    this.#log = options.log ?? (() => {});
    this.#startSignIn = options.startSignIn ?? startMcpSignIn;
    this.#completeSignIn = options.completeSignIn ?? completeMcpSignIn;
    this.#now = options.now ?? (() => Date.now());
  }

  /** Point the service at a freshly applied server list after a hot reload. */
  updateConfig(config: McpFileConfig | undefined): void {
    this.#servers = config?.servers ?? [];
  }

  async listServers(): Promise<readonly McpServerSummary[]> {
    const runtimeByName = new Map<string, McpServerRuntimeInfo>();
    for (const info of this.#host?.servers?.() ?? []) {
      runtimeByName.set(info.name, info);
    }

    const out: McpServerSummary[] = [];
    for (const server of this.#servers) {
      const runtime = runtimeByName.get(server.name);
      const hasOAuth = server.transport === "http" && server.auth !== undefined;
      let authStatus: McpServerSummary["authStatus"] = "none";
      if (hasOAuth) {
        if (runtime?.available) {
          authStatus = "authorized";
        } else if (runtime?.lastErrorCode === "MCP_AUTH_REQUIRED") {
          authStatus = "auth_required";
        } else {
          const hasStoredTokens = await this.#hasStoredTokens(server.name);
          authStatus = hasStoredTokens ? "authorized" : "auth_required";
        }
      }
      out.push({
        name: server.name,
        transport: server.transport,
        ...(server.transport === "http" ? { url: safeServerUrl(server.url) } : {}),
        hasOAuth,
        authStatus,
        available: runtime?.available ?? false,
        toolCount: runtime?.toolCount ?? 0,
        ...(server.transport === "http" && server.auth !== undefined
          ? {
              redirectPort: server.auth.redirectPort,
              ...(server.auth.callbackUrl === undefined ? {} : { callbackUrl: server.auth.callbackUrl }),
            }
          : {}),
        ...(runtime?.lastErrorCode === undefined ? {} : { lastErrorCode: runtime.lastErrorCode }),
      });
    }
    return out;
  }

  getOAuthServer(serverName: string): OAuthHttpServer {
    const server = this.#servers.find((entry) => entry.name === serverName);
    if (server === undefined) {
      throw new McpOAuthServiceError("MCP_SERVER_NOT_FOUND", `Unknown MCP server: ${serverName}`, 404);
    }
    if (server.transport !== "http" || server.auth === undefined) {
      throw new McpOAuthServiceError(
        "MCP_OAUTH_NOT_CONFIGURED",
        `MCP server ${serverName} does not use OAuth`,
        400,
      );
    }
    return server as OAuthHttpServer;
  }

  async startSignIn(
    serverName: string,
    options: { readonly redirectUrl: string; readonly signal?: AbortSignal },
  ): Promise<McpSignInStartResult> {
    const server = this.getOAuthServer(serverName);
    this.#pruneExpired();
    const challenge = this.#latestChallenge(server.name);
    const clientOptions = mcpOAuthClientOptions(server, this.#dataDir);

    let result: McpSignInStart;
    try {
      result = await this.#startSignIn({
        ...clientOptions,
        redirectUrl: options.redirectUrl,
        ...(challenge === undefined ? {} : { challenge }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    } catch (error) {
      throw mapSignInError(error);
    }

    if (result.kind === "authorized") {
      const activated = await this.#activateServer(server.name);
      return { kind: "authorized", serverName: server.name, ...activated };
    }

    if (this.#pending.size >= MAX_PENDING_FLOWS) {
      const oldest = this.#pending.keys().next().value;
      if (oldest !== undefined) this.#pending.delete(oldest);
    }
    this.#pending.set(result.state, {
      serverName: server.name,
      redirectUrl: options.redirectUrl,
      authorization: result,
      ...(challenge === undefined ? {} : { challenge }),
      createdAt: this.#now(),
    });
    return {
      kind: "redirect",
      serverName: server.name,
      authorizationUrl: result.authorizationUrl,
      redirectUrl: result.redirectUrl,
      state: result.state,
      ...(result.scope === undefined ? {} : { scope: result.scope }),
    };
  }

  async completeCallback(input: {
    readonly state: string;
    readonly code: string;
    readonly iss?: string;
    readonly signal?: AbortSignal;
  }): Promise<McpSignInCompleteResult> {
    this.#pruneExpired();
    const pending = this.#pending.get(input.state);
    if (pending === undefined) {
      throw new McpOAuthServiceError("MCP_OAUTH_STATE_INVALID", "OAuth sign-in state is missing or expired", 400);
    }
    this.#pending.delete(input.state);

    const server = this.getOAuthServer(pending.serverName);
    const clientOptions = mcpOAuthClientOptions(server, this.#dataDir);
    const response: McpAuthorizationResponse = {
      code: input.code,
      state: input.state,
      ...(input.iss === undefined ? {} : { iss: input.iss }),
    };
    try {
      await this.#completeSignIn({
        ...clientOptions,
        redirectUrl: pending.redirectUrl,
        ...(pending.challenge === undefined ? {} : { challenge: pending.challenge }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        authorization: pending.authorization,
        response,
      });
    } catch (error) {
      throw mapSignInError(error);
    }

    const activated = await this.#activateServer(server.name);
    return { serverName: server.name, ...activated };
  }

  async completePastedUrl(input: {
    readonly serverName: string;
    readonly state: string;
    readonly pastedUrl: string;
    readonly signal?: AbortSignal;
  }): Promise<McpSignInCompleteResult> {
    this.#pruneExpired();
    const pending = this.#pending.get(input.state);
    if (pending === undefined || pending.serverName !== input.serverName) {
      throw new McpOAuthServiceError("MCP_OAUTH_STATE_INVALID", "OAuth sign-in state is missing or expired", 400);
    }

    let response: McpAuthorizationResponse;
    try {
      response = responseFromRedirectUrl(input.pastedUrl, pending.authorization);
    } catch (error) {
      if (error instanceof OAuthError) {
        throw new McpOAuthServiceError("MCP_OAUTH_REDIRECT_INVALID", `Invalid OAuth redirect URL (${error.code})`, 400);
      }
      throw new McpOAuthServiceError("MCP_OAUTH_REDIRECT_INVALID", "Invalid OAuth redirect URL", 400);
    }

    this.#pending.delete(input.state);
    const server = this.getOAuthServer(pending.serverName);
    const clientOptions = mcpOAuthClientOptions(server, this.#dataDir);
    try {
      await this.#completeSignIn({
        ...clientOptions,
        redirectUrl: pending.redirectUrl,
        ...(pending.challenge === undefined ? {} : { challenge: pending.challenge }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        authorization: pending.authorization,
        response,
      });
    } catch (error) {
      throw mapSignInError(error);
    }

    const activated = await this.#activateServer(server.name);
    return { serverName: server.name, ...activated };
  }

  async #activateServer(serverName: string): Promise<{
    reconnected: boolean;
    toolCount: number;
    reconnectErrorCode?: string;
  }> {
    let reconnected = false;
    let toolCount = 0;
    let reconnectErrorCode: string | undefined;

    if (this.#onAuthorized !== undefined) {
      try {
        const result = await this.#onAuthorized(serverName);
        reconnected = true;
        toolCount = result?.toolCount ?? 0;
      } catch (error) {
        reconnectErrorCode = mcpErrorCode(error);
        this.#log(`MCP server ${serverName} post-OAuth reconnect failed (${reconnectErrorCode})`);
      }
    }

    this.#hub?.broadcast("mcp.changed", {
      server: serverName,
      reconnected,
      toolCount,
      ...(reconnectErrorCode === undefined ? {} : { errorCode: reconnectErrorCode }),
    });

    return {
      reconnected,
      toolCount,
      ...(reconnectErrorCode === undefined ? {} : { reconnectErrorCode }),
    };
  }

  #latestChallenge(serverName: string): OAuthChallenge | undefined {
    return this.#host?.servers?.().find((entry) => entry.name === serverName)?.lastChallenge;
  }

  async #hasStoredTokens(serverName: string): Promise<boolean> {
    try {
      const store = new FileOAuthStateStore(mcpOAuthStatePath(this.#dataDir, serverName));
      const state = await store.load();
      return Boolean(state?.tokens?.access_token || state?.tokens?.refresh_token);
    } catch {
      return false;
    }
  }

  #pruneExpired(): void {
    const cutoff = this.#now() - PENDING_TTL_MS;
    for (const [state, entry] of this.#pending) {
      if (entry.createdAt < cutoff) {
        this.#pending.delete(state);
      }
    }
  }
}

function safeServerUrl(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "";
  }
}

function mapSignInError(error: unknown): McpOAuthServiceError {
  if (error instanceof McpOAuthServiceError) return error;
  if (error instanceof McpSignInCancelledError) {
    return new McpOAuthServiceError("MCP_OAUTH_CANCELLED", "MCP OAuth sign-in was cancelled", 499);
  }
  if (error instanceof OAuthError) {
    return new McpOAuthServiceError("MCP_OAUTH_FAILED", `MCP OAuth failed (${error.code})`, 502);
  }
  return new McpOAuthServiceError("MCP_OAUTH_FAILED", "MCP OAuth sign-in failed", 502);
}
