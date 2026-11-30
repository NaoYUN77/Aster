/**
 * Parse `aster://pair` links emitted by the server pairing banner (spec 02).
 * The TypeScript copy is intentionally kept in lockstep with
 * `crates/aster-easytier/src/pair.rs` so the setup form can validate a paste
 * before invoking the desktop or Android EasyTier client.
 */

export type PairLink = {
  networkName: string;
  networkSecret: string;
  peerUrl: string;
  targetHost: string;
  targetPort: number;
};

export type PairLinkResult =
  | { ok: true; link: string; params: PairLink }
  | { ok: false; message: string };

/** Pull the first `aster://pair…` token out of a paste that may include banner text. */
export function extractPairLink(input: string): string | null {
  const lower = input.toLowerCase();
  const start = lower.indexOf("aster://pair");
  if (start < 0) return null;
  const rest = input.slice(start);
  const match = rest.match(/^[^\s|("'>\]]+/);
  if (!match) return null;
  return match[0].replace(/[.,;)]+$/, "");
}

export function looksLikePairLink(input: string): boolean {
  return extractPairLink(input) !== null;
}

export function parsePairLink(input: string): PairLinkResult {
  const token = extractPairLink(input);
  if (!token) {
    return { ok: false, message: "没有找到 aster://pair 配对链接" };
  }

  let url: URL;
  try {
    url = new URL(token);
  } catch {
    return { ok: false, message: "配对链接格式不正确" };
  }
  if (url.protocol.toLowerCase() !== "aster:") {
    return { ok: false, message: "配对链接格式不正确" };
  }
  if (url.hostname.toLowerCase() !== "pair") {
    return { ok: false, message: "配对链接格式不正确" };
  }

  const networkName = url.searchParams.get("net")?.trim() ?? "";
  const networkSecret = url.searchParams.get("secret")?.trim() ?? "";
  const peerUrl = url.searchParams.get("peer")?.trim() ?? "";
  const targetRaw = url.searchParams.get("target")?.trim() ?? "";

  if (networkName === "") return { ok: false, message: "配对链接缺少参数：net" };
  if (networkSecret === "") return { ok: false, message: "配对链接缺少参数：secret" };
  if (peerUrl === "") return { ok: false, message: "配对链接缺少参数：peer" };
  if (targetRaw === "") return { ok: false, message: "配对链接缺少参数：target" };

  let peerParsed: URL;
  try {
    peerParsed = new URL(peerUrl);
  } catch {
    return { ok: false, message: "配对链接的 peer 地址无效" };
  }
  if (!peerParsed.hostname) {
    return { ok: false, message: "配对链接的 peer 地址无效" };
  }

  const target = parseHostPort(targetRaw);
  if (!target) {
    return { ok: false, message: "配对链接的 target 地址无效" };
  }

  return {
    ok: true,
    link: token,
    params: {
      networkName,
      networkSecret,
      peerUrl,
      targetHost: target.host,
      targetPort: target.port,
    },
  };
}

function parseHostPort(value: string): { host: string; port: number } | null {
  const trimmed = value.trim();
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    if (close < 0) return null;
    const host = trimmed.slice(1, close);
    if (!trimmed.startsWith("]:", close)) return null;
    const port = Number(trimmed.slice(close + 2));
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return { host, port };
  }
  const colon = trimmed.lastIndexOf(":");
  if (colon <= 0) return null;
  const host = trimmed.slice(0, colon);
  const port = Number(trimmed.slice(colon + 1));
  if (host === "" || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}
