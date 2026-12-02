import { getApiConfig, notifyUnauthorized } from "./client";
import { ApiError, errorBodyOf, statusError, toApiError } from "./errors";

export const MCP_SERVERS_QUERY_ROOT = "mcp-servers";

export type McpAuthStatus = "none" | "authorized" | "auth_required";

export type McpServerSummary = {
  name: string;
  transport: "stdio" | "http";
  url?: string;
  hasOAuth: boolean;
  authStatus: McpAuthStatus;
  available: boolean;
  toolCount: number;
  redirectPort?: number;
  callbackUrl?: string;
  lastErrorCode?: string;
};

export type McpServersResponse = {
  items: McpServerSummary[];
};

export type McpSignInStartResult =
  | {
      kind: "authorized";
      serverName: string;
      reconnected: boolean;
      toolCount: number;
      reconnectErrorCode?: string;
    }
  | {
      kind: "redirect";
      serverName: string;
      authorizationUrl: string;
      redirectUrl: string;
      state: string;
      scope?: string;
    };

export type McpSignInCompleteResult = {
  serverName: string;
  reconnected: boolean;
  toolCount: number;
  reconnectErrorCode?: string;
};

const MCP_ERROR_TEXT: Record<string, string> = {
  MCP_OAUTH_DISABLED: "服务端未启用 MCP OAuth 服务",
  MCP_SERVER_NOT_FOUND: "未找到该 MCP 服务",
  MCP_OAUTH_NOT_CONFIGURED: "该 MCP 服务未配置 OAuth 认证",
  MCP_OAUTH_STATE_INVALID: "授权会话已失效或状态不匹配，请重新发起授权",
  MCP_OAUTH_REDIRECT_INVALID: "回调链接无效，请完整复制浏览器地址栏中的回调 URL",
  MCP_OAUTH_CANCELLED: "授权已被取消或拒绝",
  MCP_OAUTH_FAILED: "MCP 授权令牌交换失败，请重试",
};

export function mcpOAuthErrorText(
  code?: string | null,
  fallback?: string | null,
): string {
  if (code && MCP_ERROR_TEXT[code]) return MCP_ERROR_TEXT[code];
  if (fallback && fallback.trim() !== "") return fallback;
  return "MCP 授权请求失败，请稍后重试";
}

function apiUrl(path: string): string {
  const base = getApiConfig().baseUrl.replace(/\/+$/, "");
  return `${base}${path}`;
}

async function mcpFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (!headers.has("X-Aster-Client")) headers.set("X-Aster-Client", "web");
  if (init.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  let response: Response;
  try {
    response = await fetch(apiUrl(path), { ...init, headers });
  } catch (error) {
    throw toApiError(error);
  }

  const text = await response.text();
  let parsed: unknown = null;
  if (text.trim() !== "") {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  if (response.ok) {
    return parsed as T;
  }

  if (response.status === 401) {
    notifyUnauthorized();
  }

  const body = errorBodyOf(parsed);
  if (body) {
    throw new ApiError(body.code, body.message, response.status);
  }
  throw statusError(response.status);
}

export async function listMcpServers(): Promise<McpServersResponse> {
  const data = await mcpFetch<{ items?: McpServerSummary[] }>("/api/v1/mcp/servers");
  return {
    items: Array.isArray(data?.items) ? data.items : [],
  };
}

export async function startMcpOAuth(
  serverName: string,
  options: { mode?: "web" | "loopback"; redirectUrl?: string } = {},
): Promise<McpSignInStartResult> {
  const encoded = encodeURIComponent(serverName);
  return mcpFetch<McpSignInStartResult>(`/api/v1/mcp/servers/${encoded}/oauth/start`, {
    method: "POST",
    body: JSON.stringify(options),
  });
}

export async function completeMcpOAuth(
  serverName: string,
  payload: { state: string; redirectUrl: string },
): Promise<McpSignInCompleteResult> {
  const encoded = encodeURIComponent(serverName);
  return mcpFetch<McpSignInCompleteResult>(
    `/api/v1/mcp/servers/${encoded}/oauth/complete`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );
}
