// SSRF guardrails for the browser sub-agent and the governed http_request tool.
// Domain names are never resolved here (no DNS): only URL literals and obvious
// internal suffixes are rejected, so offline tests are deterministic.

export class BrowserSecurityError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "BrowserSecurityError";
    this.code = code;
  }
}

const BLOCKED_URL = "BROWSER_URL_BLOCKED";
const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal"] as const;

function blocked(reason: string): never {
  throw new BrowserSecurityError(BLOCKED_URL, `browser navigation blocked: ${reason}`);
}

/**
 * Parses raw as an absolute URL and rejects anything that is not a public
 * http(s) target: other schemes (file:, chrome:, javascript:, data:, ...),
 * loopback, RFC1918, link-local, CGNAT, IPv6 ULA/loopback/unspecified and the
 * *.localhost / *.local / *.internal suffixes. Numeric IP spellings (decimal,
 * hex, short forms) are normalized by the URL parser before classification.
 */
export function assertSafeBrowserUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    blocked("target is not a parseable absolute URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    blocked(`protocol ${JSON.stringify(url.protocol)} is not allowed (http/https only)`);
  }
  assertSafeHostname(normalizeHostname(url.hostname));
  return url;
}

/**
 * Domain allowlist match for secret handles: exact match or dot-boundary
 * subdomain match. A bare "*" entry matches every host; entries may carry a
 * "*." prefix, which is equivalent to the bare domain (the entry already
 * covers its subdomains). Case-insensitive, trailing dots ignored. "example.com" matches "www.example.com" but never
 * "evil-example.com" or "example.com.evil.com".
 */
export function isDomainAllowed(hostname: string, allowedDomains: readonly string[]): boolean {
  const host = normalizeDomain(hostname);
  if (!host) return false;
  for (const entry of allowedDomains) {
    let domain = normalizeDomain(entry);
    if (!domain) continue;
    if (domain === "*") return true;
    if (domain.startsWith("*.")) domain = domain.slice(2);
    if (!domain) continue;
    if (host === domain || host.endsWith(`.${domain}`)) return true;
  }
  return false;
}

function normalizeHostname(hostname: string): string {
  return normalizeDomain(hostname);
}

function normalizeDomain(value: string): string {
  let out = value.trim().toLowerCase();
  while (out.endsWith(".")) out = out.slice(0, -1);
  if (out.startsWith("[") && out.endsWith("]")) out = out.slice(1, -1);
  return out;
}

function assertSafeHostname(host: string): void {
  if (!host) blocked("target has an empty hostname");
  if (host === "localhost" || BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    blocked(`internal hostname ${JSON.stringify(host)} is not allowed`);
  }
  const ipv4 = parseIpv4(host);
  if (ipv4 !== null) {
    assertSafeIpv4(ipv4, host);
    return;
  }
  const hextets = parseIpv6Hextets(host);
  if (hextets !== null) {
    assertSafeIpv6(hextets, host);
    return;
  }
  // A colon means the URL parser saw a bracketed IP literal; if it was not a
  // valid IPv6 we fail closed rather than treating it as a domain name.
  if (host.includes(":")) blocked(`unparseable IPv6 literal ${JSON.stringify(host)}`);
  // Anything left is a DNS name; it is allowed without resolution.
}

function assertSafeIpv4(bytes: number[], literal: string): void {
  const a = bytes[0] ?? -1;
  const b = bytes[1] ?? -1;
  if (a === 0) blocked(`unspecified/reserved IPv4 ${literal} (0.0.0.0/8)`);
  if (a === 10) blocked(`private IPv4 ${literal} (10.0.0.0/8)`);
  if (a === 100 && b >= 64 && b <= 127) blocked(`carrier-grade NAT IPv4 ${literal} (100.64.0.0/10)`);
  if (a === 127) blocked(`loopback IPv4 ${literal} (127.0.0.0/8)`);
  if (a === 169 && b === 254) blocked(`link-local IPv4 ${literal} (169.254.0.0/16)`);
  if (a === 172 && b >= 16 && b <= 31) blocked(`private IPv4 ${literal} (172.16.0.0/12)`);
  if (a === 192 && b === 168) blocked(`private IPv4 ${literal} (192.168.0.0/16)`);
}

function assertSafeIpv6(hextets: number[], literal: string): void {
  const first = hextets[0] ?? 0;
  if (hextets.every((part) => part === 0)) blocked(`unspecified IPv6 ${literal} (::)`);
  if (hextets.slice(0, 7).every((part) => part === 0) && hextets[7] === 1) {
    blocked(`loopback IPv6 ${literal} (::1)`);
  }
  // IPv4-mapped addresses (::ffff:a.b.c.d) are classified by the embedded IPv4.
  if (hextets.slice(0, 5).every((part) => part === 0) && hextets[5] === 0xffff) {
    const h6 = hextets[6] ?? 0;
    const h7 = hextets[7] ?? 0;
    assertSafeIpv4([h6 >> 8, h6 & 0xff, h7 >> 8, h7 & 0xff], literal);
    return;
  }
  if ((first & 0xffc0) === 0xfe80) blocked(`link-local IPv6 ${literal} (fe80::/10)`);
  if ((first & 0xfe00) === 0xfc00) blocked(`unique-local IPv6 ${literal} (fc00::/7)`);
}

function parseIpv4(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const bytes: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    bytes.push(value);
  }
  return bytes;
}

// Expands an IPv6 literal into its eight 16-bit groups; handles "::" compression
// and a trailing embedded IPv4 tail ("::ffff:192.0.2.1"). Returns null when the
// input is not an IPv6 literal.
function parseIpv6Hextets(address: string): number[] | null {
  if (!address.includes(":")) return null;
  let rest = address;
  const embeddedV4: number[] = [];
  if (rest.includes(".")) {
    const splitAt = rest.lastIndexOf(":");
    const v4 = parseIpv4(rest.slice(splitAt + 1));
    if (v4 === null) return null;
    embeddedV4.push(((v4[0] ?? 0) << 8) | (v4[1] ?? 0), ((v4[2] ?? 0) << 8) | (v4[3] ?? 0));
    rest = rest.slice(0, splitAt + 1);
  }
  const halves = rest.split("::");
  if (halves.length > 2) return null;
  const parseGroup = (piece: string): number | null => {
    if (!/^[0-9a-f]{1,4}$/i.test(piece)) return null;
    return Number.parseInt(piece, 16);
  };
  const head = (halves[0] ?? "").split(":").filter((piece) => piece !== "");
  const tail = halves.length === 2 ? (halves[1] ?? "").split(":").filter((piece) => piece !== "") : null;
  const hextets: number[] = [];
  for (const piece of head) {
    const value = parseGroup(piece);
    if (value === null) return null;
    hextets.push(value);
  }
  if (tail === null) {
    if (hextets.length + embeddedV4.length !== 8) return null;
    return hextets.concat(embeddedV4);
  }
  const tailHextets: number[] = [];
  for (const piece of tail) {
    const value = parseGroup(piece);
    if (value === null) return null;
    tailHextets.push(value);
  }
  const missing = 8 - hextets.length - tailHextets.length - embeddedV4.length;
  if (missing < 0) return null;
  return hextets.concat(new Array<number>(missing).fill(0), tailHextets, embeddedV4);
}
