import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { EvalCaptureRecord } from "@/api/evals";
import { EvalCaptureRow } from "./EvalCapturesCard";

function record(overrides: Partial<EvalCaptureRecord> = {}): EvalCaptureRecord {
  return {
    id: "cap_abc12345",
    verdict: "bad",
    capturedAt: "2026-12-01T08:00:00.000Z",
    ...overrides,
  };
}

describe("EvalCaptureRow", () => {
  it("Bad Case 行渲染 verdict 徽标、tag 中文短标签与备注", () => {
    const html = renderToStaticMarkup(
      <EvalCaptureRow
        item={record({
          tags: ["forgot_memory", "too_verbose"],
          note: "又忘了我的时区",
        })}
        deleting={false}
        onDelete={() => {}}
      />,
    );
    expect(html).toContain('data-eval-capture-row="bad"');
    expect(html).toContain("Bad");
    expect(html).toContain("忘事");
    expect(html).toContain("太啰嗦");
    expect(html).toContain("又忘了我的时区");
    expect(html).toContain('aria-label="删除该捕获"');
  });

  it("Golden 行渲染 Golden 徽标；无备注时无 snippet", () => {
    const html = renderToStaticMarkup(
      <EvalCaptureRow
        item={record({ verdict: "good", tags: ["great_answer"] })}
        deleting={false}
        onDelete={() => {}}
      />,
    );
    expect(html).toContain('data-eval-capture-row="good"');
    expect(html).toContain("Golden");
    expect(html).toContain("好回答");
  });
});
