import { describe, expect, it } from "vitest";
import { extractPairLink, parsePairLink } from "./pair-link";

const SAMPLE =
  "aster://pair?net=aster-abc&secret=s3cret_value&peer=tcp://203.0.113.9:11010&target=10.144.144.1:8787";

describe("parsePairLink", () => {
  it("parses a canonical pairing link", () => {
    const result = parsePairLink(SAMPLE);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.params).toEqual({
      networkName: "aster-abc",
      networkSecret: "s3cret_value",
      peerUrl: "tcp://203.0.113.9:11010",
      targetHost: "10.144.144.1",
      targetPort: 8787,
    });
  });

  it("extracts a link from a messy paste and is case-insensitive on the scheme", () => {
    const paste =
      "扫码或粘贴：\n  ASTER://pair?net=n&secret=s&peer=tcp://1.2.3.4:11010&target=10.144.144.1:8787  谢谢\n";
    expect(extractPairLink(paste)?.toLowerCase().startsWith("aster://pair")).toBe(true);
    const result = parsePairLink(paste);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.params.networkName).toBe("n");
    expect(result.params.peerUrl).toBe("tcp://1.2.3.4:11010");
  });

  it("decodes query escaping", () => {
    const result = parsePairLink(
      "aster://pair?net=aster%2Dnet&secret=a%2Bb&peer=tcp://example.com:11010&target=10.144.144.1:8787",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.params.networkName).toBe("aster-net");
    expect(result.params.networkSecret).toBe("a+b");
  });

  it("rejects a missing peer without echoing the secret", () => {
    const result = parsePairLink("aster://pair?net=n&secret=s&target=10.144.144.1:8787");
    expect(result).toEqual({ ok: false, message: "配对链接缺少参数：peer" });
    if (result.ok) return;
    expect(result.message).not.toContain("s");
  });

  it("rejects a plain server URL", () => {
    expect(parsePairLink("https://aster.example.com")).toEqual({
      ok: false,
      message: "没有找到 aster://pair 配对链接",
    });
  });

  it("rejects an invalid target", () => {
    expect(
      parsePairLink("aster://pair?net=n&secret=s&peer=tcp://1.2.3.4:11010&target=not-an-addr"),
    ).toEqual({ ok: false, message: "配对链接的 target 地址无效" });
  });
});
