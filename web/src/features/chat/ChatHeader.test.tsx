import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChatHeader, TaskPill, UsageChip } from "./ChatHeader";

describe("UsageChip", () => {
  it("renders used/window compact tokens for the header meter", () => {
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
    expect(html).toContain("48K/128K");
  });
});

describe("TaskPill", () => {
  it("exposes the required aria label and counts", () => {
    const html = renderToStaticMarkup(
      <TaskPill alertCount={1} activeCount={6} onClick={() => {}} />,
    );
    expect(html).toContain("任务与面板（1 项需关注，6 个活跃项）");
    expect(html).toContain("任务");
    expect(html).toContain(">6<");
    expect(html).toContain(">1<");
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
    onOpenInspector: () => {},
  };

  it("puts a small sprite in the header and does not use the 96px hero size", () => {
    const html = renderToStaticMarkup(
      <ChatHeader {...props} inspectorOpen={false} showSprite />,
    );
    expect(html).toContain("Aster");
    expect(html).toContain("在线");
    expect(html).toContain("48K/128K");
    expect(html).toContain("width:32px");
    expect(html).not.toContain("width:96px");
    expect(html).not.toContain("width:76px");
    expect(html).toContain("任务与面板（1 项需关注，6 个活跃项）");
  });

  it("hides the desktop task pill while the inspector is open", () => {
    const html = renderToStaticMarkup(
      <ChatHeader {...props} inspectorOpen showSprite />,
    );
    // Desktop hide: the remaining pill is wrapped in md:hidden for mobile only.
    expect(html).toContain("md:hidden");
  });
});
