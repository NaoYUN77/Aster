import { describe, expect, it } from "vitest";
import {
  CHAT_MIN_STAGE_WIDTH_PX,
  COLUMN_MAX_PX,
  COMPOSER_PLACEHOLDER,
  INSPECTOR_DEFAULT_WIDTH_PX,
  INSPECTOR_FOOTER_COPY,
  INSPECTOR_MAX_WIDTH_PX,
  INSPECTOR_MIN_WIDTH_PX,
  INSPECTOR_PIN_MIN_VIEWPORT_PX,
  NOTIFICATION_BANNER_COPY,
  RAIL_WIDTH_PX,
  chatColumnClass,
  clampInspectorWidth,
  resolveInspectorMaxWidth,
  resolveInspectorWidth,
  taskPillAriaLabel,
} from "./chat-layout";

describe("chat layout constants", () => {
  it("uses Piko Radical Calm rail, column, and resizable inspector bounds", () => {
    expect(RAIL_WIDTH_PX).toBe(60);
    expect(COLUMN_MAX_PX).toBe(780);
    expect(INSPECTOR_PIN_MIN_VIEWPORT_PX).toBe(1024);
    expect(CHAT_MIN_STAGE_WIDTH_PX).toBe(500);
    expect(INSPECTOR_DEFAULT_WIDTH_PX).toBe(340);
    expect(INSPECTOR_MIN_WIDTH_PX).toBe(260);
    expect(INSPECTOR_MAX_WIDTH_PX).toBe(560);
  });

  it("clamps resizable inspector width safely within bounds", () => {
    expect(clampInspectorWidth(120)).toBe(INSPECTOR_MIN_WIDTH_PX);
    expect(clampInspectorWidth(400)).toBe(400);
    expect(clampInspectorWidth(900)).toBe(INSPECTOR_MAX_WIDTH_PX);
    expect(clampInspectorWidth(Number.NaN)).toBe(INSPECTOR_DEFAULT_WIDTH_PX);
  });

  it("dynamically constrains inspector width for zoomed and narrow desktop viewports", () => {
    // 1920px @ 100%: full 560px max available
    expect(resolveInspectorMaxWidth(1920)).toBe(560);
    expect(resolveInspectorWidth(520, 1920)).toBe(520);

    // 1152px (1440px @ 125% zoom): stored 560px shrinks to <=36% of viewport
    expect(resolveInspectorMaxWidth(1152)).toBe(414);
    expect(resolveInspectorWidth(560, 1152)).toBe(414);
    expect(resolveInspectorWidth(340, 1152)).toBe(340);

    // 1024px (1280px @ 125% zoom): leaves >= 500px for center chat stage
    const maxAt1024 = resolveInspectorMaxWidth(1024);
    expect(maxAt1024).toBe(368);
    expect(1024 - RAIL_WIDTH_PX - maxAt1024).toBeGreaterThanOrEqual(CHAT_MIN_STAGE_WIDTH_PX);
  });

  it("keeps the centered 780px Grok reading column and adjusts top padding when banner is visible", () => {
    const thread = chatColumnClass(true, "thread");
    const threadWithBanner = chatColumnClass(true, "thread", { hasTopBanner: true });
    const banner = chatColumnClass(true, "banner");
    const composer = chatColumnClass(true, "composer");
    expect(thread).toContain("max-w-[780px]");
    expect(thread).toContain("pt-14");
    expect(threadWithBanner).toContain("pt-3");
    expect(banner).toContain("max-w-[780px]");
    expect(composer).toContain("max-w-[780px]");
  });
});

describe("workbench pill aria", () => {
  it("composes subagents, alerts, and active tasks cleanly", () => {
    expect(taskPillAriaLabel(1, 6, 2)).toBe(
      "工作台面板（2 个子代理运行中，1 项需关注，6 个活跃任务）",
    );
    expect(taskPillAriaLabel(0, 6)).toBe("工作台面板（6 个活跃任务）");
    expect(taskPillAriaLabel(0, 0, 0)).toBe("工作台面板");
  });
});

describe("Piko copy", () => {
  it("uses Piko brand wording for composer and inspector footer", () => {
    expect(NOTIFICATION_BANNER_COPY).toBe("开启系统提醒，不错过后台审批或定时通知");
    expect(COMPOSER_PLACEHOLDER).toBe("给 Piko 发消息，或输入 $ 呼出命令…");
    expect(INSPECTOR_FOOTER_COPY).toBe("拖拽左侧边缘可调宽");
  });
});
