import { afterEach, describe, expect, it, vi } from "vitest";
import { configureApi } from "./client";
import {
  completeMcpOAuth,
  listMcpServers,
  mcpOAuthErrorText,
  startMcpOAuth,
} from "./mcp";

describe("mcp api", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("lists MCP servers with X-Aster-Client header", async () => {
    configureApi({ baseUrl: "http://127.0.0.1:3000" });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          items: [
            {
              name: "linear-mcp",
              transport: "http",
              url: "https://mcp.linear.app/sse",
              hasOAuth: true,
              authStatus: "auth_required",
              available: false,
              toolCount: 8,
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const res = await listMcpServers();
    expect(res.items).toHaveLength(1);
    expect(res.items[0]?.name).toBe("linear-mcp");
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe("http://127.0.0.1:3000/api/v1/mcp/servers");
    expect(new Headers(init?.headers).get("X-Aster-Client")).toBe("web");
  });

  it("starts and completes two-step MCP OAuth with encoded server name", async () => {
    configureApi({ baseUrl: "http://127.0.0.1:3000" });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            kind: "redirect",
            serverName: "my/mcp",
            authorizationUrl: "https://auth.example.com/authorize?state=s1",
            redirectUrl: "http://127.0.0.1:3000/api/v1/mcp/oauth/callback",
            state: "s1",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            serverName: "my/mcp",
            reconnected: true,
            toolCount: 12,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );

    const started = await startMcpOAuth("my/mcp", { mode: "web" });
    expect(started.kind).toBe("redirect");
    expect(fetchSpy.mock.calls[0]![0]).toBe(
      "http://127.0.0.1:3000/api/v1/mcp/servers/my%2Fmcp/oauth/start",
    );

    const completed = await completeMcpOAuth("my/mcp", {
      state: "s1",
      redirectUrl: "http://127.0.0.1:3000/api/v1/mcp/oauth/callback?code=abc&state=s1",
    });
    expect(completed.reconnected).toBe(true);
    expect(completed.toolCount).toBe(12);
    expect(fetchSpy.mock.calls[1]![0]).toBe(
      "http://127.0.0.1:3000/api/v1/mcp/servers/my%2Fmcp/oauth/complete",
    );
  });

  it("maps known MCP OAuth error codes to readable copy", () => {
    expect(mcpOAuthErrorText("MCP_OAUTH_STATE_INVALID")).toContain("重新发起授权");
    expect(mcpOAuthErrorText("MCP_OAUTH_REDIRECT_INVALID")).toContain("回调 URL");
    expect(mcpOAuthErrorText("UNKNOWN_CODE", "自定义错误")).toBe("自定义错误");
  });
});
