import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ReplyStylePresetInfo } from "@/api/style";
import { ReplyStylePresetGrid } from "./ReplyStyleCard";

const PRESETS: ReplyStylePresetInfo[] = [
  { id: "crisp", label: "利落", summary: "锋利干练：短问一两句落结论，零 AI 客套" },
  { id: "minimal", label: "极简", summary: "电报风：1–3 行封顶，纯信息密度" },
  { id: "neutral", label: "平实", summary: "冷静专业：等比例简洁，无调侃" },
  { id: "detailed", label: "详尽", summary: "深度解析：结构清晰，带推理与示例" },
];

describe("ReplyStylePresetGrid", () => {
  it("renders all four presets with Chinese labels, equal grid cells, and no 推荐 wording", () => {
    const html = renderToStaticMarkup(
      <ReplyStylePresetGrid presets={PRESETS} selected="crisp" onSelect={() => {}} />,
    );
    for (const label of ["利落", "极简", "平实", "详尽"]) {
      expect(html).toContain(label);
    }
    expect(html).toContain('data-reply-style-presets="true"');
    expect(html).toContain("grid-cols-2");
    expect(html).not.toContain("推荐");
  });

  it("marks only the selected preset as pressed", () => {
    const html = renderToStaticMarkup(
      <ReplyStylePresetGrid presets={PRESETS} selected="minimal" onSelect={() => {}} />,
    );
    expect((html.match(/aria-pressed="true"/g) ?? []).length).toBe(1);
    expect(html).toContain('aria-pressed="true"');
  });
});
