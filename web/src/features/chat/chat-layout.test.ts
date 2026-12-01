import { describe, expect, it } from "vitest";
import {
  COLUMN_MAX_PX,
  COMPOSER_PLACEHOLDER,
  INSPECTOR_FOOTER_COPY,
  INSPECTOR_WIDTH_1440_PX,
  INSPECTOR_WIDTH_2000_PX,
  NOTIFICATION_BANNER_COPY,
  RAIL_WIDTH_PX,
  chatColumnClass,
  inspectorWidthClass,
  taskPillAriaLabel,
} from "./chat-layout";

describe("chat layout constants", () => {
  it("keeps the accepted rail, column, and inspector widths", () => {
    expect(RAIL_WIDTH_PX).toBe(64);
    expect(COLUMN_MAX_PX).toBe(960);
    expect(INSPECTOR_WIDTH_1440_PX).toBe(432);
    expect(INSPECTOR_WIDTH_2000_PX).toBe(520);
  });

  it("locks the 960 column when the inspector is closed", () => {
    const thread = chatColumnClass(false, "thread");
    const banner = chatColumnClass(false, "banner");
    const composer = chatColumnClass(false, "composer");
    expect(thread).toContain("max-w-[960px]");
    expect(banner).toContain("max-w-[960px]");
    expect(composer).toContain("max-w-[960px]");
    expect(banner).toContain("text-[11.5px]");
    expect(composer).toContain("pb-2.5");
  });

  it("drops the 960 lock when the inspector is open so the column can fill leftover width", () => {
    expect(chatColumnClass(true, "thread")).not.toContain("max-w-[960px]");
    expect(chatColumnClass(true, "banner")).not.toContain("max-w-[960px]");
    expect(chatColumnClass(true, "composer")).not.toContain("max-w-[960px]");
  });

  it("uses 432px inspector width with a 2000px exception at 520px", () => {
    const cls = inspectorWidthClass();
    expect(cls).toContain("w-[432px]");
    expect(cls).toContain("min-[2000px]:w-[520px]");
  });
});

describe("task pill aria", () => {
  it("uses the required sentence when counts are present", () => {
    expect(taskPillAriaLabel(1, 6)).toBe("任务与面板（1 项需关注，6 个活跃项）");
    expect(taskPillAriaLabel(0, 6)).toBe("任务与面板（0 项需关注，6 个活跃项）");
  });

  it("degrades when there is nothing to report", () => {
    expect(taskPillAriaLabel(0, 0)).toBe("任务与面板");
  });
});

describe("accepted copy", () => {
  it("keeps banner, composer, and footer wording", () => {
    expect(NOTIFICATION_BANNER_COPY).toBe("开启系统提醒，不错过后台审批或定时通知");
    expect(COMPOSER_PLACEHOLDER).toBe("给 Aster 发消息，或输入 $ 呼出命令 ...");
    expect(INSPECTOR_FOOTER_COPY).toBe("新建或修改任务？直接告诉 Aster 即可");
  });
});
