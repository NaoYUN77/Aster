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

  it("uses a short 600ms timeout on the first cold-start probe", async () => {
    checkHealthMock.mockResolvedValueOnce({ ok: true, version: "1.0.0" });

    const result = await useConnectionStore
      .getState()
      .testConnection("http://127.0.0.1:48787");

    expect(result).toMatchObject({ ok: true });
    expect(checkHealthMock).toHaveBeenCalledTimes(1);
    expect(checkHealthMock.mock.calls[0]![0]).toBe("http://127.0.0.1:48787");
    expect(checkHealthMock.mock.calls[0]![1]).toBe(600);
  });

  it("gives subsequent retries the larger per-attempt timeout", async () => {
    checkHealthMock
      .mockRejectedValueOnce(new ApiError("NETWORK_ERROR", "连接失败", 0))
      .mockResolvedValueOnce({ ok: true, version: "1.0.0" });

    const promise = useConnectionStore
      .getState()
      .testConnection("http://127.0.0.1:48787");
    await vi.advanceTimersByTimeAsync(400);
    const result = await promise;

    expect(result).toMatchObject({ ok: true });
    expect(checkHealthMock).toHaveBeenCalledTimes(2);
    expect(checkHealthMock.mock.calls[0]![1]).toBe(600);
    expect(checkHealthMock.mock.calls[1]![1]).toBe(2000);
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

describe("useConnectionStore.bootstrap capacitor restore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    platformMock.mockReturnValue("capacitor");
    storageSetMock.mockResolvedValue(undefined);
    storageRemoveMock.mockResolvedValue(undefined);
    useConnectionStore.setState({
      ready: false,
      baseUrl: "",
      needsServer: true,
    });
  });

  it("restores the stored pairing link without writing the same link back", async () => {
    storageGetMock.mockImplementation(async (key: string) =>
      key === "pairLink" ? DUMMY_PAIR_LINK : null,
    );
    connectAndroidPairLinkMock.mockResolvedValue({
      localUrl: "http://127.0.0.1:48787",
      localPort: 48787,
    });

    await useConnectionStore.getState().bootstrap();

    const state = useConnectionStore.getState();
    expect(state).toMatchObject({
      ready: true,
      baseUrl: "http://127.0.0.1:48787",
      needsServer: false,
    });
    expect(connectAndroidPairLinkMock).toHaveBeenCalledTimes(1);
    expect(connectAndroidPairLinkMock).toHaveBeenCalledWith(DUMMY_PAIR_LINK);
    // serverUrl is refreshed; the identical pairLink must NOT be rewritten.
    expect(storageSetMock).toHaveBeenCalledWith("serverUrl", "http://127.0.0.1:48787");
    expect(
      storageSetMock.mock.calls.filter((call) => call[0] === "pairLink"),
    ).toHaveLength(0);
    expect(configureApiMock).toHaveBeenCalledWith({
      baseUrl: "http://127.0.0.1:48787",
    });
  });

  it("writes the pairLink when saveServerUrl pairs a fresh link", async () => {
    connectAndroidPairLinkMock.mockResolvedValue({
      localUrl: "http://127.0.0.1:48787",
      localPort: 48787,
    });

    const result = await useConnectionStore.getState().saveServerUrl(DUMMY_PAIR_LINK);

    expect(result).toEqual({ ok: true, url: "http://127.0.0.1:48787" });
    expect(storageSetMock).toHaveBeenCalledWith("pairLink", DUMMY_PAIR_LINK);
    expect(useConnectionStore.getState().baseUrl).toBe("http://127.0.0.1:48787");
  });
});
