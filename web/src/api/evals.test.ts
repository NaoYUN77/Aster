import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureApi } from "./client";
import { ApiError } from "./errors";
import {
  createEvalCapture,
  deleteEvalCapture,
  evalTagLabel,
  listEvalCaptures,
  summarizeCaptures,
  type EvalCaptureRecord,
} from "./evals";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function record(overrides: Partial<EvalCaptureRecord> = {}): EvalCaptureRecord {
  return {
    id: "cap_abc12345",
    verdict: "bad",
    capturedAt: "2026-12-01T08:00:00.000Z",
    ...overrides,
  };
}

beforeEach(() => {
  configureApi({ baseUrl: "https://aster.test" });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("listEvalCaptures", () => {
  it("无参数时请求 /api/v1/evals/captures", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ items: [] }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await listEvalCaptures();

    expect(result.items).toEqual([]);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://aster.test/api/v1/evals/captures");
    expect((init as RequestInit).method).toBe("GET");
    expect(new Headers((init as RequestInit).headers).get("X-Aster-Client")).toBe("web");
  });

  it("verdict / tag 过滤拼进 query string", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ items: [] }));
    vi.stubGlobal("fetch", fetchMock);

    await listEvalCaptures({ verdict: "bad", tag: "forgot_memory" });

    const [url] = fetchMock.mock.calls[0]!;
    expect(url).toContain("verdict=bad");
    expect(url).toContain("tag=forgot_memory");
  });

  it("服务端错误体映射为 ApiError", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({ error: { code: "EVALS_DISABLED", message: "eval capture is not enabled" } }, 503),
      ),
    );

    await expect(listEvalCaptures()).rejects.toMatchObject({
      code: "EVALS_DISABLED",
      status: 503,
    });
  });
});

describe("createEvalCapture", () => {
  it("POST 提交 verdict + tags + messageId + 文本字段", async () => {
    const capture = record({ verdict: "good", tags: ["great_answer"] });
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ capture }, 201));
    vi.stubGlobal("fetch", fetchMock);

    const result = await createEvalCapture({
      verdict: "good",
      tags: ["great_answer"],
      messageId: "msg-1",
      userInput: "帮我查下日程",
      assistantOutput: "明天上午十点有评审会。",
    });

    expect(result.capture.id).toBe("cap_abc12345");
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://aster.test/api/v1/evals/captures");
    expect((init as RequestInit).method).toBe("POST");
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      verdict: "good",
      tags: ["great_answer"],
      messageId: "msg-1",
      userInput: "帮我查下日程",
      assistantOutput: "明天上午十点有评审会。",
    });
  });

  it("400 校验错误抛出 ApiError", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({ error: { code: "INVALID_REQUEST", message: "verdict must be bad or good" } }, 400),
      ),
    );

    await expect(createEvalCapture({ verdict: "bad" })).rejects.toBeInstanceOf(ApiError);
  });
});

describe("deleteEvalCapture", () => {
  it("DELETE 指定 id", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await deleteEvalCapture("cap_abc12345");

    expect(result.ok).toBe(true);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://aster.test/api/v1/evals/captures/cap_abc12345");
    expect((init as RequestInit).method).toBe("DELETE");
  });

  it("404 CAPTURE_NOT_FOUND 透传错误码", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({ error: { code: "CAPTURE_NOT_FOUND", message: "没有找到该捕获" } }, 404),
      ),
    );

    await expect(deleteEvalCapture("cap_missing")).rejects.toMatchObject({
      code: "CAPTURE_NOT_FOUND",
      status: 404,
    });
  });
});

describe("summarizeCaptures / evalTagLabel", () => {
  it("统计 Bad 与 Golden 数量", () => {
    const items = [
      record({ verdict: "bad" }),
      record({ id: "cap_2", verdict: "good" }),
      record({ id: "cap_3", verdict: "bad" }),
    ];
    const summary = summarizeCaptures(items);
    expect(summary).toEqual({ bad: 2, good: 1, text: "Bad Case 2 · Golden 1" });
  });

  it("空列表返回零计数", () => {
    expect(summarizeCaptures([]).text).toBe("Bad Case 0 · Golden 0");
  });

  it("已知 tag 映射到中文短标签，未知 tag 原样返回", () => {
    expect(evalTagLabel("forgot_memory")).toBe("忘事");
    expect(evalTagLabel("great_answer")).toBe("好回答");
    expect(evalTagLabel("lost_after_compaction")).toBe("压缩失忆");
    expect(evalTagLabel("custom-tag")).toBe("custom-tag");
  });
});
