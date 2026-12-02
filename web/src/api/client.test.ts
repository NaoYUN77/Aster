import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureApi, selectModel } from "./client";

/**
 * client.ts 的契约测试（openapi-fetch 通道）。模式与 providers.test.ts 一致：
 * stub 全局 fetch——openapi-fetch 内部构造 `new Request` 后再调 fetch，
 * 因此请求体要从 `Request` 对象上读取，而不是 init.body。
 */

const BASE = "https://aster.test";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const MODELS_PAYLOAD = {
  canSelect: true,
  current: { provider: "gw", id: "m1", name: "M1", label: "M1", kind: "manual" },
  primary: { provider: "mock", id: "mock/primary", name: "P", label: "P" },
  chain: [],
  selectable: [],
  scope: { suppliers: [], families: [], excludesSpeedVariants: true },
  effective: "immediate",
};

async function lastRequest(fetchMock: ReturnType<typeof vi.fn>) {
  const [input, init] = fetchMock.mock.calls.at(-1)!;
  const request = input as Request;
  return {
    url: request.url,
    method: request.method,
    body: JSON.parse(await request.text()) as Record<string, unknown>,
    // X-Aster-Client 由 client.ts 的自定义 fetch 注入到 init.headers。
    headers: new Headers(init?.headers),
  };
}

beforeEach(() => {
  configureApi({ baseUrl: BASE });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("selectModel 的 provider 透传（AC-15）", () => {
  it("携带 provider 时 POST body 包含 provider 字段", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(MODELS_PAYLOAD));
    vi.stubGlobal("fetch", fetchMock);

    await selectModel("m1", "gw");

    const { url, method, body, headers } = await lastRequest(fetchMock);
    expect(url).toBe(`${BASE}/api/v1/models/select`);
    expect(method).toBe("POST");
    expect(body).toEqual({ action: "select", modelId: "m1", provider: "gw" });
    // 写请求需要自定义头作为非简单请求的证明（CSRF 防护）。
    expect(headers.get("X-Aster-Client")).toBe("web");
  });

  it("不传 provider 时 body 不出现 provider 键，由后端按主厂商解析", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(MODELS_PAYLOAD));
    vi.stubGlobal("fetch", fetchMock);

    await selectModel("m1");

    const { body } = await lastRequest(fetchMock);
    expect(body).toEqual({ action: "select", modelId: "m1" });
    expect("provider" in body).toBe(false);
  });
});
