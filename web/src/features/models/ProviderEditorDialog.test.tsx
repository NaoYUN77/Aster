import { describe, expect, it } from "vitest";
import type { ConfiguredModel } from "@/api/providers";
import {
  modelsFromRows,
  rowsFromModels,
  suggestProviderId,
  type ModelRow,
} from "./ProviderEditorDialog";

/**
 * P1-1 回归：编辑已有厂商时，表格不展示的模型元数据
 * （origin/reasoning/input/cost/compat）必须原样带回 PATCH body，
 * 否则保存一次就把 preset/catalog 模型的标记全部抹成 origin:"manual"。
 */

const PRESET_MODEL: ConfiguredModel = {
  id: "claude-sonnet-4-6",
  name: "Claude Sonnet 4.6",
  api: "anthropic-messages",
  contextWindow: 200_000,
  maxTokens: 64_000,
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  compat: { supportToolCalls: true },
  origin: "preset",
};

describe("rowsFromModels / modelsFromRows 元数据往返", () => {
  it("编辑行保存时保留 origin/reasoning/input/cost/compat", () => {
    const rows = rowsFromModels([PRESET_MODEL]);
    // 模拟用户只改了上下文窗口文本框。
    rows[0]!.contextWindow = "256000";

    const { models, valid } = modelsFromRows(rows);
    expect(valid).toBe(true);
    expect(models).toEqual([{ ...PRESET_MODEL, contextWindow: 256_000 }]);
  });

  it("catalog 来源的 origin 不被重写为 manual", () => {
    const catalogModel: ConfiguredModel = {
      id: "qwen3-8b",
      api: "openai-completions",
      contextWindow: 32_768,
      maxTokens: 8_192,
      origin: "catalog",
    };
    const { models } = modelsFromRows(rowsFromModels([catalogModel]));
    expect(models[0]!.origin).toBe("catalog");
  });

  it("「添加模型」新建的行标记为 manual，且不夹带多余字段", () => {
    const row: ModelRow = {
      id: "  m-new  ",
      name: "",
      api: "openai-completions",
      contextWindow: "128000",
      maxTokens: "8192",
    };
    const { models, valid } = modelsFromRows([row]);
    expect(valid).toBe(true);
    expect(models).toEqual([
      {
        id: "m-new",
        api: "openai-completions",
        contextWindow: 128_000,
        maxTokens: 8_192,
        origin: "manual",
      },
    ]);
  });

  it("空 id 行被过滤；窗口/输出不是正整数时判 invalid", () => {
    const { models, valid } = modelsFromRows([
      { id: " ", name: "", api: "openai-completions", contextWindow: "128000", maxTokens: "8192" },
      { id: "ok", name: "", api: "openai-completions", contextWindow: "0", maxTokens: "8192" },
    ]);
    expect(models).toHaveLength(1);
    expect(valid).toBe(false);
  });
});

describe("suggestProviderId 与内置厂商 id 避让", () => {
  it("预设 id 命中内置厂商时追加 -custom，避免创建时 409 PROVIDER_ID_CONFLICT", () => {
    expect(suggestProviderId("openai")).toBe("openai-custom");
    expect(suggestProviderId("anthropic")).toBe("anthropic-custom");
    expect(suggestProviderId("moonshotai-cn")).toBe("moonshotai-cn-custom");
    // custom- 前缀先剥掉再判：custom-openai 预设的裸建议也是 openai-custom。
    expect(suggestProviderId("custom-openai")).toBe("openai-custom");
  });

  it("非内置 id 不加后缀；结果仍满足 [a-z][a-z0-9-]{0,23}", () => {
    expect(suggestProviderId("ollama")).toBe("ollama");
    expect(suggestProviderId("custom-openai-compat")).toBe("openai-compat");
    for (const id of [
      suggestProviderId("openai"),
      suggestProviderId("moonshotai-cn"),
      suggestProviderId("ollama"),
    ]) {
      expect(id).toMatch(/^[a-z][a-z0-9-]{0,23}$/);
    }
  });
});
