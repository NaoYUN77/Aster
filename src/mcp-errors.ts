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
