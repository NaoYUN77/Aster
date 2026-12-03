/**
 * HMAC-SHA256 webhook signature verification. Accepts GitHub's `X-Hub-Signature-256` and the
 * generic `X-Aster-Signature`, both as `sha256=<hex>` (a bare hex digest is also tolerated).
 */

async function hmacSha256Hex(secret: string, body: ArrayBuffer): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, body);
  return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function equalHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0 || a.length > 128) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index++) diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return diff === 0;
}

function presented(headers: Headers): string | null {
  for (const name of ["x-hub-signature-256", "x-aster-signature"]) {
    const raw = headers.get(name);
    if (raw === null) continue;
    const value = raw.trim().toLowerCase();
    return value.startsWith("sha256=") ? value.slice(7) : value;
  }
  return null;
}

/** True when a signature header exists and matches the HMAC of the exact request body. */
export async function verifyHookSignature(secret: string, body: ArrayBuffer, headers: Headers): Promise<boolean> {
  const given = presented(headers);
  if (given === null || !/^[0-9a-f]{64}$/.test(given)) return false;
  const expected = await hmacSha256Hex(secret, body);
  return equalHex(given, expected);
}
