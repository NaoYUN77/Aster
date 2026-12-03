import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/errors";

const checkHealthMock = vi.fn();
const configureApiMock = vi.fn();
const connectAndroidPairLinkMock = vi.fn();
const connectPairLinkMock = vi.fn();
const platformMock = vi.fn();
const storageGetMock = vi.fn();
const storageSetMock = vi.fn();
const storageRemoveMock = vi.fn();

vi.mock("@/api/client", () => ({
  checkHealth: (...args: unknown[]) => checkHealthMock(...args),
  configureApi: (...args: unknown[]) => configureApiMock(...args),
}));

vi.mock("@/lib/android-net", () => ({
  connectAndroidPairLink: (...args: unknown[]) => connectAndroidPairLinkMock(...args),
}));

vi.mock("@/lib/desktop-net", () => ({
  connectPairLink: (...args: unknown[]) => connectPairLinkMock(...args),
}));

vi.mock("@/lib/platform", () => ({
  platform: () => platformMock(),
}));

vi.mock("@/lib/storage", () => ({
  storageGet: (...args: unknown[]) => storageGetMock(...args),
  storageSet: (...args: unknown[]) => storageSetMock(...args),
  storageRemove: (...args: unknown[]) => storageRemoveMock(...args),
}));

import { useConnectionStore } from "./connection";

const DUMMY_PAIR_LINK =
  "aster://pair?net=aster-demo&secret=dummy-secret-value-12345&target=10.144.144.1%3A8787&peer=tcp%3A%2F%2F198.51.100.10%3A11010";

describe("useConnectionStore.testConnection cold-start retry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    platformMock.mockReturnValue("capacitor");
    storageSetMock.mockResolvedValue(undefined);
    storageRemoveMock.mockResolvedValue(undefined);
    useConnectionStore.setState({
      ready: true,
      baseUrl: "",
      needsServer: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("retries checkHealth after starting a pairing tunnel until health succeeds", async () => {
    connectAndroidPairLinkMock.mockResolvedValue({
      localUrl: "http://127.0.0.1:48787",
      localPort: 48787,
    });
    checkHealthMock
      .mockRejectedValueOnce(new ApiError("NETWORK_ERROR", "连接失败", 0))
      .mockRejectedValueOnce(new ApiError("NETWORK_ERROR", "连接失败", 0))
      .mockResolvedValueOnce({ ok: true, version: "1.0.0" });

    const promise = useConnectionStore.getState().testConnection(DUMMY_PAIR_LINK);
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await promise;

    expect(result).toMatchObject({ ok: true, version: "1.0.0" });
    expect(connectAndroidPairLinkMock).toHaveBeenCalledTimes(1);
    expect(checkHealthMock).toHaveBeenCalledTimes(3);
    expect(useConnectionStore.getState().baseUrl).toBe("http://127.0.0.1:48787");
  });

  it("retries checkHealth for an existing 127.0.0.1 loopback target", async () => {
    checkHealthMock
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce({ ok: true, version: "1.0.0" });

    const promise = useConnectionStore
      .getState()
      .testConnection("http://127.0.0.1:48787");
    await vi.advanceTimersByTimeAsync(500);
    const result = await promise;

    expect(result).toMatchObject({ ok: true, version: "1.0.0" });
    expect(checkHealthMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry non-loopback remote HTTPS URLs", async () => {
    checkHealthMock.mockRejectedValueOnce(new ApiError("NETWORK_ERROR", "无法连接", 0));

    const result = await useConnectionStore
      .getState()
      .testConnection("https://aster.example.com");

    expect(result).toEqual({ ok: false, message: "无法连接" });
    expect(checkHealthMock).toHaveBeenCalledTimes(1);
  });

  it("stops retrying non-retryable 4xx errors on loopback immediately", async () => {
    checkHealthMock.mockRejectedValueOnce(new ApiError("NOT_FOUND", "接口不存在", 404));

    const result = await useConnectionStore
      .getState()
      .testConnection("http://127.0.0.1:48787");

    expect(result).toEqual({ ok: false, message: "接口不存在" });
    expect(checkHealthMock).toHaveBeenCalledTimes(1);
  });

  it("returns failure after exhausting the 8s cold-start retry budget", async () => {
    checkHealthMock.mockRejectedValue(new ApiError("NETWORK_ERROR", "隧道未就绪", 0));

    const promise = useConnectionStore
      .getState()
      .testConnection("http://127.0.0.1:48787");
    await vi.advanceTimersByTimeAsync(8_500);
    const result = await promise;

    expect(result).toEqual({ ok: false, message: "隧道未就绪" });
    expect(checkHealthMock.mock.calls.length).toBeGreaterThanOrEqual(10);
  });
});
