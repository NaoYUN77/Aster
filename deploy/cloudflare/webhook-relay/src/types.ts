/** Shared relay types. The Worker never returns stored payloads to anyone but the bearer holder. */

/** One queued inbound webhook inside the Durable Object. */
export type InboxRecord = {
  readonly id: number;
  readonly hookId: string;
  readonly event: string;
  readonly deliveryId: string | null;
  readonly payloadJson: string;
  readonly receivedAt: number;
};

/** The wire shape `/v1/inbox/pull` returns and `webhook-pull.ts` parses. */
export type InboxDeliveryJson = {
  readonly id: string;
  readonly hook_id: string;
  readonly event: string;
  readonly delivery_id: string | undefined;
  readonly received_at: string;
  readonly payload: unknown;
};

export interface Env {
  readonly INBOX: DurableObjectNamespace;
  /**
   * JSON map of hookId -> HMAC-SHA256 secret, e.g. `{"github":"…","feishu":"…"}`.
   * Set via `wrangler secret put HOOK_SECRETS`. Hooks not present are refused.
   */
  readonly HOOK_SECRETS: string;
  /** Bearer token for `/v1/inbox/pull` and `/v1/inbox/ack`. Empty means not configured. */
  readonly RELAY_PULL_TOKEN: string;
  /** Name of the single-owner Durable Object; default "default". */
  readonly RELAY_OWNER?: string;
  /** "1" to make the Cron Trigger enqueue a `time.cron` heartbeat event. */
  readonly CRON_HEARTBEAT?: string;
}
