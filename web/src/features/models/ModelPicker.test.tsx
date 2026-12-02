import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ModelsResponse } from "@/api/types";
import { PickerBody } from "./ModelPicker";

/**
 * PickerBody 静态渲染契约（与 RoleRoutingPanel.test.tsx 同法：node 环境、无 DOM）。
 *
 * 覆盖 P0-3 的 UI 侧：同一 modelId 出现在多个厂商时，
 * 「当前模型」高亮与 pending spinner 都必须按 (provider, id) 精确匹配。
 */

const noop = () => {};

function renderBody(data: ModelsResponse, pendingKey: string | null = null): string {
  return renderToStaticMarkup(
    <PickerBody
      data={data}
      loading={false}
      queryError={false}
      onReload={noop}
      onSelect={noop}
      onPrimary={noop}
      pendingKey={pendingKey}
      pendingPrimary={false}
      mutationError={null}
      activeReply={false}
      onClose={noop}
    />,
  );
}

/**
 * gw-a 与 gw-b 暴露同名模型 "shared-model"；current 是 gw-b 的副本。
 * providerLabel 走 provider 分组（groupSelectable 的 provider: 前缀）。
 */
const DATA = {
  canSelect: true,
  current: {
    provider: "gw-b",
    id: "shared-model",
    name: "Beta 版",
    label: "Beta 版",
    kind: "manual",
  },
  primary: {
    provider: "mock",
    id: "mock/primary",
    name: "Mock Primary",
    label: "Mock Primary",
  },
  chain: [
    { provider: "mock", id: "mock/primary", name: "Mock Primary", label: "Mock Primary" },
    { provider: "gw-a", id: "shared-model", name: "A 链", label: "A 链" },
    { provider: "gw-b", id: "shared-model", name: "B 链", label: "B 链" },
  ],
  selectable: [
    {
      provider: "gw-a",
      id: "shared-model",
      name: "Alpha Copy",
      label: "Alpha Copy",
      supplier: "other",
      family: "other",
      providerLabel: "网关 A",
    },
    {
      provider: "gw-b",
      id: "shared-model",
      name: "Beta Copy",
      label: "Beta Copy",
      supplier: "other",
      family: "other",
      providerLabel: "网关 B",
    },
  ],
  scope: { suppliers: ["other"], families: ["other"], excludesSpeedVariants: true },
} as unknown as ModelsResponse;

/** <button …> 片段：split 后每段以标签内容开头、到下一个 <button 前结束。 */
function buttonSegments(html: string): string[] {
  return html.split("<button").slice(1);
}

function listItemSegments(html: string): string[] {
  return html.split("<li").slice(1);
}

describe("PickerBody 的 provider+id 精确匹配", () => {
  it("可选模型只高亮 provider 与 id 都匹配的条目", () => {
    const html = renderBody(DATA);

    const highlighted = buttonSegments(html).filter((seg) =>
      seg.includes("border-primary/30"),
    );
    expect(highlighted).toHaveLength(1);
    expect(highlighted[0]).toContain("Beta Copy");
    expect(highlighted[0]).toContain("shared-model");
  });

  it("默认链的高亮同样按 provider+id 匹配", () => {
    const html = renderBody(DATA);

    const lit = listItemSegments(html).filter((seg) => seg.includes("bg-primary/8"));
    expect(lit).toHaveLength(1);
    expect(lit[0]).toContain("B 链");
    expect(lit[0]).not.toContain("A 链");
  });

  it("pendingKey 按 provider/id 定位：只有对应厂商的行显示 spinner", () => {
    const html = renderBody(DATA, "gw-a/shared-model");

    const buttons = buttonSegments(html).filter((seg) => seg.includes("shared-model"));
    const pending = buttons.filter((seg) => seg.includes("animate-spin"));
    expect(pending).toHaveLength(1);
    expect(pending[0]).toContain("Alpha Copy");
    // pending 期间所有可选行禁用，避免连点。
    expect(buttons.every((seg) => seg.includes("disabled"))).toBe(true);
  });

  it("旧式 `*/id` pendingKey 退化为按 id 匹配", () => {
    const html = renderBody(DATA, "*/shared-model");
    const pending = buttonSegments(html).filter((seg) => seg.includes("animate-spin"));
    // 两个厂商都有该 id：退化匹配下都显示 pending（与旧行为一致）。
    expect(pending).toHaveLength(2);
  });
});
