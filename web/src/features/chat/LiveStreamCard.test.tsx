import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  LiveStreamCard,
  LiveToolGroupCapsule,
  summarizeThinkingPreview,
} from "./LiveStreamCard";

describe("summarizeThinkingPreview", () => {
  it("picks the latest non-empty line for single-line collapsed preview", () => {
    expect(summarizeThinkingPreview("第一步分析\n\n第二步检索 live.stream 状态\n  ")).toBe(
      "第二步检索 live.stream 状态",
    );
    expect(summarizeThinkingPreview("   \n  ")).toBe("");
  });
});

describe("LiveStreamCard", () => {
  it("renders collapsed thinking strip, streaming text, and single expandable bottom tool capsule", () => {
    const slots = [
      { callId: "c1", name: "read_file", status: "done" as const },
      { callId: "c2", name: "mcp_github_inspect", status: "running" as const },
      { callId: "c3", name: "mcp_linear_update", status: "sleeping" as const },
    ];
    const html = renderToStaticMarkup(
      <LiveStreamCard
        startedAt={Date.now() - 2500}
        activeModelLabel="DeepSeek R1"
        live={{
          running: true,
          text: "前端将按两步适配实时流式输出。",
          thinking: "先核对 live.stream 协议\n再确认工具胶囊放在卡片下方",
          model: "DeepSeek R1",
          compacting: false,
          tools: slots,
        }}
      />,
    );

    expect(html).toContain("已思考");
    expect(html).toContain("再确认工具胶囊放在卡片下方");
    expect(html).toContain("前端将按两步适配实时流式输出。");
    expect(html).toContain("piko-stream-cursor");
    expect(html).toContain('data-live-tool-capsule="true"');
    expect(html).toContain("调用工具 · 3 项");
    expect(html).toContain("待审批");
    expect(html).toContain("等待审批");
    // 默认收起，不把 3 个工具名全部平铺展开
    expect(html).not.toContain('data-live-tool-list="true"');
    expect(html).not.toContain("mcp_github_inspect");

    // 展开胶囊后展示全部 3 条工具明细
    const expanded = renderToStaticMarkup(
      <LiveToolGroupCapsule tools={slots} defaultExpanded />,
    );
    expect(expanded).toContain('data-live-tool-list="true"');
    expect(expanded).toContain("read_file");
    expect(expanded).toContain("mcp_github_inspect");
    expect(expanded).toContain("mcp_linear_update");
  });

  it("renders compacting notice when context compaction is in progress", () => {
    const html = renderToStaticMarkup(
      <LiveStreamCard
        startedAt={Date.now()}
        live={{
          running: true,
          text: "",
          thinking: "",
          tools: [],
          compacting: true,
        }}
      />,
    );
    expect(html).toContain("正在整理上下文");
    expect(html).toContain("整理上下文");
  });
});
