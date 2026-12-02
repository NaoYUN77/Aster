import { createInterface } from "node:readline";
import {
  completeMcpSignIn,
  listenForLoopbackSignIn,
  McpSignInCancelledError,
  OAuthError,
  startMcpSignIn,
  waitForLoopbackSignIn,
} from "@earendil-works/pi-mcp/oauth";
import { configureEnvProxy, resolveMcpConfigPaths } from "./config.js";
import { mcpOAuthClientOptions, openMcpConnection } from "./mcp.js";
import { readMcpConfig, type McpAuthConfig, type McpServerConfig } from "./mcp-config.js";

// The callback URL is opened in the operator's browser; keep the window short but workable.
const CALLBACK_TIMEOUT_MS = 10 * 60_000;

/**
 * Authorize one remote MCP server using pi-mcp's two-phase sign-in flow:
 * tries refreshing stored tokens first, then opens a loopback callback server and also accepts
 * a pasted redirect URL on stdin (for headless/SSH environments where localhost cannot be reached).
 * Cross-process token refreshes are coordinated via `FileOAuthStateStore.withRefreshLock()`.
 */
async function main(): Promise<void> {
  configureEnvProxy();
  const target = process.argv[2];
  if (!target) {
    console.error("Usage: npm run mcp:auth -- <server>");
    process.exitCode = 1;
    return;
  }

  // Same resolution as the bot, so MCP_CONFIG and DATA_DIR are read from one place and cannot disagree.
  const { dataDir, mcpConfigPath, mcpConfigExplicit } = resolveMcpConfigPaths();
  const read = await readMcpConfig(mcpConfigPath, mcpConfigExplicit);
  if (read.error !== undefined) {
    console.error(read.error);
    process.exitCode = 1;
    return;
  }
  for (const warning of read.warnings) console.error(`MCP config: ${warning}`);
  if (read.config === undefined) {
    console.error(`No MCP configuration found at ${mcpConfigPath}.`);
    process.exitCode = 1;
    return;
  }

  const oauthServers = read.config.servers.filter(isOAuthServer);
  const server = oauthServers.find((entry) => entry.name === target);
  if (server === undefined) {
    const available = oauthServers.map((entry) => entry.name);
    console.error(available.length === 0
      ? "No MCP server in the configuration uses OAuth."
      : `No OAuth MCP server named ${target}. Available: ${available.join(", ")}`);
    process.exitCode = 1;
    return;
  }

  const clientOptions = mcpOAuthClientOptions(server, dataDir);
  const loopback = await listenForLoopbackSignIn({
    serverUrl: clientOptions.serverUrl,
    store: clientOptions.store,
    settings: clientOptions.settings,
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CALLBACK_TIMEOUT_MS);
  const onSigInt = () => controller.abort();
  process.once("SIGINT", onSigInt);

  try {
    const signInOptions = {
      ...clientOptions,
      redirectUrl: loopback.redirectUrl,
      signal: controller.signal,
    };

    const started = await startMcpSignIn(signInOptions);
    if (started.kind === "redirect") {
      console.info(`Open this URL to authorize ${server.name}:`);
      console.info(started.authorizationUrl);
      console.info(`Waiting for the callback on ${started.redirectUrl} ...`);
      if (process.stdin.isTTY) {
        console.info("If you are running over SSH, paste the full redirected URL here and press Enter:");
      }
      const response = await waitForLoopbackSignIn({
        callback: loopback.callback,
        authorization: started,
        ...(process.stdin.isTTY ? { promptForRedirectUrl: readRedirectUrlFromStdin } : {}),
        signal: controller.signal,
      });
      await completeMcpSignIn({
        ...signInOptions,
        authorization: started,
        response,
      });
    }

    const connection = await openMcpConnection(server, {
      dataDir,
      env: process.env,
      oauthRedirectUrl: loopback.redirectUrl,
    });
    try {
      const tools = await connection.listTools();
      console.info(`MCP server ${server.name} is authorized; ${tools.length} tools available.`);
    } finally {
      await connection.close();
    }
  } finally {
    clearTimeout(timeout);
    process.off("SIGINT", onSigInt);
    await loopback.callback.close();
  }
}

function readRedirectUrlFromStdin(signal: AbortSignal): Promise<string | undefined> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(undefined);
      return;
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
      rl.close();
    };
    const onAbort = () => {
      cleanup();
      resolve(undefined);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    rl.once("line", (line) => {
      cleanup();
      const trimmed = line.trim();
      resolve(trimmed.length > 0 ? trimmed : undefined);
    });
    rl.once("close", () => {
      signal.removeEventListener("abort", onAbort);
      resolve(undefined);
    });
  });
}

type OAuthServer = Extract<McpServerConfig, { transport: "http" }> & { auth: McpAuthConfig };

function isOAuthServer(server: McpServerConfig): server is OAuthServer {
  return server.transport === "http" && server.auth !== undefined;
}

try {
  await main();
} catch (error) {
  // Errors can carry URLs and server responses; print the kind, not the payload.
  if (error instanceof McpSignInCancelledError) {
    console.error("MCP authorization cancelled or timed out.");
  } else if (error instanceof OAuthError) {
    console.error(`MCP authorization failed: ${error.code}`);
  } else {
    // A network failure is the common cause and its message is opaque ("fetch failed"); the syscall code
    // (ECONNRESET, ENOTFOUND) says what to check without exposing any endpoint or response body.
    const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
    const code = typeof cause?.code === "string" && /^[A-Z0-9_]{2,32}$/.test(cause.code) ? cause.code : undefined;
    console.error(code === undefined ? "MCP authorization failed." : `MCP authorization failed: network error (${code})`);
  }
  process.exitCode = 1;
}
