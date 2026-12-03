import { createHash } from "node:crypto";
import { oneLine, safeLink } from "../../watchers/normalize.js";
import type { TriggerEvent } from "./index.js";

/**
 * Outbound long-poll client for the public webhook relay (`deploy/cloudflare/webhook-relay`).
 *
 * Aster runs inside an EasyTier private network with no inbound HTTP port, so instead of receiving
 * webhooks it pulls them: `GET /v1/inbox/pull?waitMs=` holds the request open on the relay, events
 * are handed to `onEvent` (which persists them into the local SQLite `trigger_events` table), and
 * only after the handler succeeds is `POST /v1/inbox/ack` sent. That ordering is the whole
 * at-least-once contract: a crash between persist and ack costs one redelivery, which the
 * `dedupe_key` uniqueness in the store silently absorbs — never a lost event, never a duplicate.
 */

const DEFAULT_WAIT_MS = 25_000;
const MAX_WAIT_MS = 55_000;
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_PULL_EVENTS = 100;
const MAX_ACK_IDS = 500;
const MAX_BACKOFF_MS = 60_000;

function failure(code: string): Error & { code: string } {
  return Object.assign(new Error(`webhook pull failed (${code})`), { code });
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** One queued inbound webhook as the relay hands it over. `id` is the ack token. */
export type InboxDelivery = {
  readonly id: string;
  readonly hookId: string;
  readonly event: string;
  readonly deliveryId: string | undefined;
  readonly receivedAt: string;
  readonly payload: Readonly<Record<string, unknown>>;
};

export type WebhookInboxClientOptions = {
  readonly url: string;
  readonly token: string;
  readonly waitMs?: number;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
};

function parseDeliveries(body: unknown): InboxDelivery[] {
  if (!record(body) || !Array.isArray(body.events) || body.events.length > MAX_PULL_EVENTS) {
    throw failure("TRIGGER_PAYLOAD_INVALID");
  }
  const deliveries: InboxDelivery[] = [];
  for (const raw of body.events) {
    if (!record(raw) || typeof raw.id !== "string" || raw.id === "" || raw.id.length > 128
      || typeof raw.event !== "string" || raw.event.length === 0 || raw.event.length > 128
      || typeof raw.received_at !== "string" || !record(raw.payload)) {
      throw failure("TRIGGER_PAYLOAD_INVALID");
    }
    const hookId = typeof raw.hook_id === "string" ? raw.hook_id : "";
    const deliveryId = typeof raw.delivery_id === "string" ? raw.delivery_id : undefined;
    deliveries.push({
      id: raw.id,
      hookId,
      event: raw.event,
      deliveryId,
      receivedAt: raw.received_at,
      payload: raw.payload,
    });
  }
  return deliveries;
}

export class WebhookInboxClient {
  readonly #url: string;
  readonly #token: string;
  readonly #waitMs: number;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;

  constructor(options: WebhookInboxClientOptions) {
    this.#url = options.url.replace(/\/+$/, "");
    this.#token = options.token.trim();
    this.#waitMs = Math.max(1_000, Math.min(options.waitMs ?? DEFAULT_WAIT_MS, MAX_WAIT_MS));
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#fetch = options.fetch ?? fetch;
  }

  /** Long-poll the relay inbox; resolves with the queued batch (possibly empty) after `waitMs`. */
  async pull(signal: AbortSignal, limit = MAX_PULL_EVENTS): Promise<InboxDelivery[]> {
    if (this.#url === "" || this.#token === "") throw failure("TRIGGER_RELAY_DOWN");
    let url: URL;
    try {
      url = new URL(`${this.#url}/v1/inbox/pull`);
    } catch {
      throw failure("TRIGGER_RELAY_DOWN");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") throw failure("TRIGGER_RELAY_DOWN");
    url.searchParams.set("waitMs", String(this.#waitMs));
    url.searchParams.set("limit", String(Math.max(1, Math.min(limit, MAX_PULL_EVENTS))));

    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), this.#timeoutMs + this.#waitMs + 5_000);
    let response: Response;
    try {
      response = await this.#fetch(url, {
        method: "GET",
        redirect: "error",
        headers: { accept: "application/json", authorization: `Bearer ${this.#token}`, "user-agent": "aster-triggers/1" },
        signal: AbortSignal.any([signal, deadline.signal]),
      });
    } catch (error) {
      if (signal.aborted) throw error;
      throw failure("TRIGGER_RELAY_DOWN");
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw failure("TRIGGER_RELAY_DOWN");
    }
    try {
      return parseDeliveries((await response.json()) as unknown);
    } catch (error) {
      if (error instanceof Error && "code" in error) throw error;
      throw failure("TRIGGER_PAYLOAD_INVALID");
    }
  }

  /** Acknowledge persisted deliveries; the relay deletes only ids in this list. */
  async ack(ids: readonly string[], signal: AbortSignal): Promise<number> {
    if (ids.length === 0) return 0;
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), this.#timeoutMs);
    let response: Response;
    try {
      response = await this.#fetch(`${this.#url}/v1/inbox/ack`, {
        method: "POST",
        redirect: "error",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${this.#token}`,
          "content-type": "application/json",
          "user-agent": "aster-triggers/1",
        },
        body: JSON.stringify({ ids: ids.slice(0, MAX_ACK_IDS) }),
        signal: AbortSignal.any([signal, deadline.signal]),
      });
    } catch (error) {
      if (signal.aborted) throw error;
      throw failure("TRIGGER_RELAY_DOWN");
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw failure("TRIGGER_RELAY_DOWN");
    }
    const body = (await response.json().catch(() => undefined)) as unknown;
    const acked = record(body) && typeof body.acked === "number" ? body.acked : ids.length;
    return acked;
  }
}

// ------------------------------------------------------------ inbound normalize

function sha256Short(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 24);
}

function fallbackDedupe(delivery: InboxDelivery): string {
  // The upstream delivery id dedupes producer retries; the relay row id dedupes pull redeliveries.
  if (delivery.deliveryId !== undefined && delivery.deliveryId !== "") {
    return `webhook:${delivery.hookId}:${delivery.deliveryId}`;
  }
  return `webhook:${delivery.hookId}:${delivery.id}`;
}

function githubEvent(delivery: InboxDelivery, at: string): TriggerEvent {
  const payload = delivery.payload;
  const repo = record(payload.repository) ? str(payload.repository.full_name) : "";
  const action = str(payload.action);
  const number = record(payload.pull_request) ? payload.pull_request.number
    : record(payload.issue) ? payload.issue.number : undefined;
  const suffix = typeof number === "number" ? `:${number}` : "";
  const dedupeKey = delivery.deliveryId !== undefined && delivery.deliveryId !== ""
    ? `webhook:github:${delivery.deliveryId}`
    : `webhook:github:${sha256Short(`${delivery.event}|${repo}|${action}|${suffix}`)}`;
  const link = safeLink(record(payload.pull_request) ? payload.pull_request.html_url
    : record(payload.issue) ? payload.issue.html_url
    : record(payload.repository) ? payload.repository.html_url : undefined);
  const facts: Record<string, string | number | boolean> = {
    source: "github",
    event: delivery.event,
    hookId: delivery.hookId,
  };
  if (repo !== "") facts.repo = repo;
  if (action !== "") facts.action = action;
  if (typeof number === "number") facts.number = number;
  if (link !== undefined) facts.link = link;
  return {
    type: "push.webhook",
    dedupeKey,
    occurredAt: at,
    facts,
    text: `GitHub ${repo === "" ? "webhook" : repo} ${delivery.event}${action === "" ? "" : `/${action}`}`,
  };
}

function feishuEvent(delivery: InboxDelivery, at: string): TriggerEvent {
  const payload = delivery.payload;
  const header = record(payload.header) ? payload.header : {};
  const eventId = str(header.event_id);
  const eventType = str(header.event_type) || delivery.event;
  return {
    type: "push.webhook",
    dedupeKey: eventId === "" ? fallbackDedupe(delivery) : `webhook:feishu:${eventId}`,
    occurredAt: at,
    facts: { source: "feishu", event: oneLine(eventType, 80), hookId: delivery.hookId },
    text: `飞书事件 ${oneLine(eventType, 80) || "receive"}`,
  };
}

function slackEvent(delivery: InboxDelivery, at: string): TriggerEvent {
  const payload = delivery.payload;
  const eventId = str(payload.event_id);
  const inner = record(payload.event) ? payload.event : {};
  const innerType = str(inner.type);
  return {
    type: "push.webhook",
    dedupeKey: eventId === "" ? fallbackDedupe(delivery) : `webhook:slack:${eventId}`,
    occurredAt: at,
    facts: {
      source: "slack",
      event: innerType === "" ? delivery.event : innerType,
      hookId: delivery.hookId,
      ...(str(inner.channel) === "" ? {} : { channel: str(inner.channel) }),
    },
    text: `Slack 事件 ${oneLine(innerType || delivery.event, 80)}`,
  };
}

function linearEvent(delivery: InboxDelivery, at: string): TriggerEvent {
  const payload = delivery.payload;
  const data = record(payload.data) ? payload.data : {};
  const action = str(payload.action) || delivery.event;
  const entityId = str(data.id);
  const dedupeKey = entityId === ""
    ? fallbackDedupe(delivery)
    : `webhook:linear:${entityId}:${oneLine(action, 40).replace(/\s+/g, "_")}`;
  return {
    type: "push.webhook",
    dedupeKey,
    occurredAt: at,
    facts: {
      source: "linear",
      event: oneLine(action, 80),
      hookId: delivery.hookId,
      ...(entityId === "" ? {} : { entityId }),
      ...(str(payload.type) === "" ? {} : { entityType: str(payload.type) }),
    },
    text: `Linear 事件 ${oneLine(action, 60)}${entityId === "" ? "" : ` ${oneLine(entityId, 40)}`}`,
  };
}

function notionEvent(delivery: InboxDelivery, at: string): TriggerEvent {
  const payload = delivery.payload;
  const id = str(payload.id);
  const kind = str(payload.type) || delivery.event;
  return {
    type: "push.webhook",
    dedupeKey: id === "" ? fallbackDedupe(delivery) : `webhook:notion:${id}`,
    occurredAt: at,
    facts: { source: "notion", event: oneLine(kind, 80), hookId: delivery.hookId },
    text: `Notion 事件 ${oneLine(kind, 80)}`,
  };
}

/**
 * Map a relay delivery onto the unified `push.webhook` event. The dedupe key prefers the
 * producer's own idempotency id (GitHub delivery guid, Feishu `event_id`, Slack `event_id`),
 * then a payload identity, then the relay row id — redeliveries dedupe at every layer below.
 */
export function normalizeInboundWebhook(delivery: InboxDelivery, now = new Date()): TriggerEvent {
  const at = now.toISOString();
  const name = delivery.event.toLowerCase();
  if (name.startsWith("github.") || record(delivery.payload.repository)) return githubEvent(delivery, at);
  if (record(delivery.payload.header) && str(delivery.payload.header.event_type) !== "") {
    return feishuEvent(delivery, at);
  }
  if (name.startsWith("slack.") || str(delivery.payload.event_id) !== "" && record(delivery.payload.event)) {
    return slackEvent(delivery, at);
  }
  if (name.startsWith("linear.") || (record(delivery.payload.data) && str(delivery.payload.action) !== "")) {
    return linearEvent(delivery, at);
  }
  if (name.startsWith("notion.")) return notionEvent(delivery, at);
  return {
    type: "push.webhook",
    dedupeKey: fallbackDedupe(delivery),
    occurredAt: at,
    facts: {
      source: "generic",
      event: oneLine(delivery.event, 80),
      hookId: delivery.hookId,
      ...(delivery.deliveryId === undefined ? {} : { deliveryId: delivery.deliveryId }),
    },
    text: `Webhook ${oneLine(delivery.hookId, 60)} ${oneLine(delivery.event, 80)}`,
  };
}

// ------------------------------------------------------------------ pull loop

export type WebhookPullOnceOptions = {
  readonly client: WebhookInboxClient;
  /** Persist the normalized event (SQLite `trigger_events` insert); may also fan out. */
  readonly onEvent: (event: TriggerEvent, delivery: InboxDelivery) => void | Promise<void>;
  readonly signal?: AbortSignal;
  readonly limit?: number;
  readonly now?: () => Date;
  readonly log?: (line: string) => void;
};

export type WebhookPullOnceResult = {
  readonly ok: boolean;
  readonly pulled: number;
  readonly delivered: number;
  readonly acked: number;
  readonly code?: string;
};

/**
 * One pull → persist → ack round. Events are processed in order; each id is acked only after its
 * `onEvent` resolved. A handler failure acks everything persisted so far and leaves the rest in
 * the inbox — the relay holds unacked rows, so nothing is lost.
 */
export async function runWebhookPullOnce(options: WebhookPullOnceOptions): Promise<WebhookPullOnceResult> {
  const signal = options.signal ?? new AbortController().signal;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? ((line: string) => console.error(line));

  let deliveries: InboxDelivery[];
  try {
    deliveries = await options.client.pull(signal, options.limit ?? MAX_PULL_EVENTS);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String((error as { code?: unknown }).code) : "TRIGGER_RELAY_DOWN";
    log(`Webhook pull failed (${code})`);
    return { ok: false, pulled: 0, delivered: 0, acked: 0, code };
  }

  const acked: string[] = [];
  let delivered = 0;
  for (const delivery of deliveries) {
    if (signal.aborted) break;
    const event = normalizeInboundWebhook(delivery, now());
    try {
      await options.onEvent(event, delivery);
      acked.push(delivery.id);
      delivered += 1;
    } catch (error) {
      log(`Webhook event ${delivery.id} handler failed (${error instanceof Error ? error.message : String(error)})`);
      break;
    }
  }
  if (acked.length === 0) return { ok: true, pulled: deliveries.length, delivered, acked: 0 };

  try {
    const count = await options.client.ack(acked, signal);
    return { ok: true, pulled: deliveries.length, delivered, acked: count };
  } catch {
    // Ack failure means redelivery, which dedupes at the store — report it, never hide it.
    log("Webhook ack failed; deliveries will be replayed and deduped");
    return { ok: true, pulled: deliveries.length, delivered, acked: 0, code: "TRIGGER_ACK_FAILED" };
  }
}

export type WebhookPullLoopOptions = WebhookPullOnceOptions & {
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly maxBackoffMs?: number;
};

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

/**
 * The outbound loop. A successful round immediately long-polls again (the relay holds each request
 * for `waitMs`); transport failures back off exponentially to one minute. `AbortSignal` is the only
 * shutdown path — it unwinds both the in-flight HTTP wait and the backoff sleep.
 */
export async function runWebhookPullLoop(options: WebhookPullLoopOptions): Promise<void> {
  const signal = options.signal ?? new AbortController().signal;
  const sleep = options.sleep ?? defaultSleep;
  const cap = Math.max(1_000, options.maxBackoffMs ?? MAX_BACKOFF_MS);
  const log = options.log ?? ((line: string) => console.error(line));
  let failures = 0;
  while (!signal.aborted) {
    const result = await runWebhookPullOnce({ ...options, signal });
    if (signal.aborted) break;
    if (!result.ok) {
      failures += 1;
      const wait = Math.min(1_000 * 2 ** Math.min(failures, 6), cap);
      log(`Webhook pull retry ${failures} in ${wait}ms`);
      await sleep(wait, signal);
      continue;
    }
    failures = 0;
  }
}
