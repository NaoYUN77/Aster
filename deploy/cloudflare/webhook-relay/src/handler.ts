import type { Inbox } from "./inbox";
import { verifyHookSignature } from "./crypto";
import type { Env, InboxDeliveryJson } from "./types";

/**
 * Routing for the webhook relay. The trust boundary is explicit:
 *   - `POST /in/:hookId`   producer-facing: HMAC-SHA256 verified against HOOK_SECRETS, payload
 *                          persisted to the Durable Object, 200 returned immediately.
 *   - `GET /v1/inbox/pull` consumer-facing: Bearer RELAY_PULL_TOKEN, long-polls the object.
 *   - `POST /v1/inbox/ack` consumer-facing: Bearer RELAY_PULL_TOKEN, deletes confirmed rows.
 *   - `scheduled()`        optional Cron Trigger that enqueues a `time.cron` heartbeat.
 * Nothing else is reachable; unknown paths are a bare 404.
 */

const HOOK_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_WAIT_MS = 55_000;
const POLL_INTERVAL_MS = 750;
const EVENT_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const MAX_ROWS = 10_000;

type InboxStub = DurableObjectStub<Inbox>;

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function stub(env: Env): InboxStub {
  const name = env.RELAY_OWNER?.trim() || "default";
  return env.INBOX.get(env.INBOX.idFromName(name)) as InboxStub;
}

function hookSecrets(env: Env): Record<string, string> | null {
  try {
    const parsed = JSON.parse(env.HOOK_SECRETS || "{}") as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string" && value !== "") out[key] = value;
    }
    return out;
  } catch {
    return null;
  }
}

function bearerOk(request: Request, env: Env): boolean {
  const token = env.RELAY_PULL_TOKEN?.trim() ?? "";
  if (token === "") return false;
  const header = request.headers.get("authorization") ?? "";
  return header === `Bearer ${token}`;
}

function eventName(request: Request): string {
  const named = request.headers.get("x-github-event")
    ?? request.headers.get("x-aster-event")
    ?? request.headers.get("x-event-type");
  return named === null || named.trim() === "" ? "generic" : named.trim().slice(0, 128);
}

function deliveryId(request: Request): string | null {
  const id = request.headers.get("x-github-delivery")
    ?? request.headers.get("x-aster-delivery")
    ?? request.headers.get("x-delivery-id");
  return id === null || id.trim() === "" ? null : id.trim().slice(0, 128);
}

function toWire(record: {
  readonly id: number;
  readonly hookId: string;
  readonly event: string;
  readonly deliveryId: string | null;
  readonly payloadJson: string;
  readonly receivedAt: number;
}): InboxDeliveryJson | null {
  let payload: unknown;
  try {
    payload = JSON.parse(record.payloadJson) as unknown;
  } catch {
    return null;
  }
  return {
    id: String(record.id),
    hook_id: record.hookId,
    event: record.event,
    delivery_id: record.deliveryId ?? undefined,
    received_at: new Date(record.receivedAt).toISOString(),
    payload,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function handleHook(request: Request, env: Env, hookId: string): Promise<Response> {
  if (!HOOK_ID.test(hookId)) return json({ error: "HOOK_ID_INVALID" }, 400);
  const secrets = hookSecrets(env);
  const secret = secrets?.[hookId];
  if (secret === undefined) return json({ error: "HOOK_NOT_CONFIGURED" }, 404);

  const length = Number(request.headers.get("content-length") ?? "0");
  if (length > MAX_BODY_BYTES) return json({ error: "PAYLOAD_TOO_LARGE" }, 413);
  const body = await request.arrayBuffer();
  if (body.byteLength > MAX_BODY_BYTES) return json({ error: "PAYLOAD_TOO_LARGE" }, 413);

  if (!(await verifyHookSignature(secret, body, request.headers))) {
    return json({ error: "SIGNATURE_MISMATCH" }, 401);
  }

  let payloadText = new TextDecoder().decode(body);
  try {
    JSON.parse(payloadText);
  } catch {
    payloadText = JSON.stringify({ raw: payloadText.slice(0, 64 * 1024) });
  }
  const id = stub(env).append(hookId, eventName(request), deliveryId(request), payloadText);
  return json({ ok: true, id: await id });
}

async function handlePull(request: Request, env: Env, url: URL): Promise<Response> {
  if ((env.RELAY_PULL_TOKEN ?? "").trim() === "") return json({ error: "RELAY_NOT_CONFIGURED" }, 503);
  if (!bearerOk(request, env)) return json({ error: "UNAUTHORIZED" }, 401);

  const waitMs = Math.max(0, Math.min(Number(url.searchParams.get("waitMs") ?? "0") || 0, MAX_WAIT_MS));
  const limit = Math.max(1, Math.min(Number(url.searchParams.get("limit") ?? "100") || 100, 100));
  const inbox = stub(env);
  const deadline = Date.now() + waitMs;

  for (;;) {
    const rows = await inbox.pull(limit);
    const events = rows.map(toWire).filter((row): row is InboxDeliveryJson => row !== null);
    if (events.length > 0 || Date.now() >= deadline) {
      // Lazy expiry rides on consumer traffic; the cron heartbeat also triggers it. Awaited, since
      // an unawaited RPC has no completion guarantee once the response is sent.
      await inbox.expire(EVENT_TTL_MS, MAX_ROWS);
      return json({ events });
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

async function handleAck(request: Request, env: Env): Promise<Response> {
  if ((env.RELAY_PULL_TOKEN ?? "").trim() === "") return json({ error: "RELAY_NOT_CONFIGURED" }, 503);
  if (!bearerOk(request, env)) return json({ error: "UNAUTHORIZED" }, 401);
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json({ error: "BODY_INVALID" }, 400);
  }
  const ids = (body as { ids?: unknown }).ids;
  if (!Array.isArray(ids)) return json({ error: "BODY_INVALID" }, 400);
  const parsed: number[] = [];
  for (const id of ids.slice(0, 500)) {
    const numeric = Number(id);
    if (Number.isSafeInteger(numeric) && numeric > 0) parsed.push(numeric);
  }
  const acked = await stub(env).ack(parsed);
  return json({ ok: true, acked });
}

export async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (path === "/health" && request.method === "GET") return json({ ok: true });

  if (path.startsWith("/in/") && request.method === "POST") {
    return handleHook(request, env, decodeURIComponent(path.slice(4)));
  }
  if (path === "/v1/inbox/pull" && request.method === "GET") return handlePull(request, env, url);
  if (path === "/v1/inbox/ack" && request.method === "POST") return handleAck(request, env);

  return json({ error: "NOT_FOUND" }, 404);
}

export async function handleScheduled(env: Env): Promise<void> {
  if ((env.CRON_HEARTBEAT ?? "0") !== "1") return;
  await stub(env).expire(EVENT_TTL_MS, MAX_ROWS);
  await stub(env).append(
    "cron",
    "time.cron",
    null,
    JSON.stringify({ type: "time.cron", at: new Date().toISOString() }),
  );
}
