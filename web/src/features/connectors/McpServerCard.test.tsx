import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { McpServerCard } from "./McpServerCard";

describe("McpServerCard", () => {
  it("renders amber auth_required state with primary authorize CTA", () => {
    const html = renderToStaticMarkup(
      <McpServerCard
        server={{
          name: "linear-mcp",
          transport: "http",
          url: "https://mcp.linear.app/sse",
          hasOAuth: true,
          authStatus: "auth_required",
          available: false,
          toolCount: 8,
          lastErrorCode: "MCP_AUTH_REQUIRED",
        }}
        onAuthorize={() => {}}
      />,
    );
    expect(html).toContain("linear-mcp");
    expect(html).toContain("8 工具");
    expect(html).toContain("需授权");
    expect(html).toContain("去授权");
  });

  it("renders local STDIO server without OAuth actions", () => {
    const html = renderToStaticMarkup(
      <McpServerCard
        server={{
          name: "local-fs",
          transport: "stdio",
          hasOAuth: false,
          authStatus: "none",
          available: true,
          toolCount: 6,
        }}
        onAuthorize={() => {}}
      />,
    );
    expect(html).toContain("local-fs");
    expect(html).toContain("本地直连");
    expect(html).toContain("自动托管");
    expect(html).not.toContain("去授权");
  });
});
