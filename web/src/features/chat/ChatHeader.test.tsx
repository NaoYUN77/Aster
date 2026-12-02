import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChatHeader, UsageChip, WorkbenchPill } from "./ChatHeader";

describe("UsageChip", () => {
  it("renders used / window compact tokens for the floating header meter", () => {
    const html = renderToStaticMarkup(
      <UsageChip
        occupancy={{
          usedTokens: 48_000,
          contextWindow: 128_000,
          ratio: 48_000 / 128_000,
          provider: "mock",
          modelId: "mock/primary",
          updatedAt: null,
          inputTokens: 14_600,
          outputTokens: 4_800,
          cacheReadTokens: 28_600,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
        }}
      />,
    );
    expect(html).toContain("48K / 128K");
  });
});

describe("WorkbenchPill", () => {
  it("exposes the accessible label and active counts for mobile sheet trigger", () => {
    const html = renderToStaticMarkup(
      <WorkbenchPill alertCount={1} activeCount={6} subagentCount={2} onClick={() => {}} />,
    );
    expect(html).toContain("工作台面板（2 个子代理运行中，1 项需关注，6 个活跃任务）");
    expect(html).toContain("工作台");
    expect(html).toContain(">2<");
  });
});

describe("ChatHeader", () => {
  const props = {
    companionMode: "idle" as const,
    sseOpen: true,
    occupancy: {
      usedTokens: 48_000,
      contextWindow: 128_000,
      ratio: 0.375,
      provider: "mock",
      modelId: "mock/primary",
      updatedAt: null,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    },
    alertCount: 1,
    activeCount: 6,
    subagentCount: 2,
    mobileInspectorOpen: false,
    onOpenMobileInspector: () => {},
  };

  it("renders centered floating Piko Pulse Core capsule and desktop usage meter", () => {
    const html = renderToStaticMarkup(<ChatHeader {...props} />);
    expect(html).toContain("Piko");
    expect(html).toContain('data-piko-mode="idle"');
    expect(html).toContain("48K / 128K");
    expect(html).toContain("lg:hidden");
  });

  it("switches Piko logo mode to approval when pending approvals exist", () => {
    const html = renderToStaticMarkup(
      <ChatHeader {...props} companionMode="approval" />,
    );
    expect(html).toContain('data-piko-mode="approval"');
    expect(html).toContain("待审批");
  });
});
