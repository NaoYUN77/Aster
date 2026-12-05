import { ConnectorError } from "./errors.js";
import { clamp } from "../records.js";
import { clip, connectorApi, isRecord, nonEmptyText, type ConnectorApi } from "./http.js";

const API = "https://slack.com/api";
const CHANNEL_ID = /^[A-Z][A-Z0-9]{1,20}$/;
const MAX_TEXT = 20_000;

export type SlackClientOptions = {
  readonly fetch: typeof fetch;
  readonly timeoutMs: number;
};

export type SlackChannel = {
  readonly id: string;
  readonly name: string;
  readonly isPrivate: boolean;
  readonly topic: string;
  readonly memberCount: number | null;
};

export type SlackMessage = {
  readonly ts: string;
  readonly channel: string;
  readonly user: string;
  readonly text: string;
  readonly type: string;
};

/** Slack Web API client. Slack answers failures in-band as `{ok:false,error}`; the code maps to a status. */
export class SlackClient {
  readonly #api: ConnectorApi;

  constructor(options: SlackClientOptions) {
    this.#api = connectorApi(options);
  }

  async listChannels(token: string, options: { readonly limit?: number } = {}): Promise<SlackChannel[]> {
    const limit = clamp(options.limit ?? 50, 1, 200);
    const body = assertOk(await this.#api.get(
      token,
      `${API}/conversations.list?types=${encodeURIComponent("public_channel,private_channel,im,mpim")}&limit=${limit}&exclude_archived=true`,
      true,
    ));
    const channels = Array.isArray(body.channels) ? body.channels : [];
    return channels.flatMap((entry) => {
      if (!isRecord(entry) || typeof entry.id !== "string") return [];
      return [{
        id: entry.id,
        name: typeof entry.name === "string" && entry.name !== "" ? entry.name : entry.id,
        isPrivate: entry.is_private === true,
        topic: isRecord(entry.topic) && typeof entry.topic.value === "string" ? clip(entry.topic.value, 200) : "",
        memberCount: typeof entry.num_members === "number" ? entry.num_members : null,
      }];
    });
  }

  async getMessages(token: string, channel: string, options: { readonly limit?: number } = {}): Promise<SlackMessage[]> {
    assertChannel(channel);
    const limit = clamp(options.limit ?? 10, 1, 100);
    const body = assertOk(await this.#api.get(
      token,
      `${API}/conversations.history?channel=${encodeURIComponent(channel)}&limit=${limit}`,
      true,
    ));
    const messages = Array.isArray(body.messages) ? body.messages : [];
    return messages.flatMap((entry) => {
      if (!isRecord(entry) || typeof entry.ts !== "string") return [];
      return [{
        ts: entry.ts,
        channel,
        user: typeof entry.user === "string" ? entry.user : "",
        text: typeof entry.text === "string" ? clip(entry.text, 2_000) : "",
        type: typeof entry.type === "string" ? entry.type : "message",
      }];
    });
  }

  async sendMessage(token: string, channel: string, text: string): Promise<{ ts: string; channel: string }> {
    assertChannel(channel);
    const body = assertOk(await this.#api.write(token, "POST", `${API}/chat.postMessage`, { channel, text: nonEmptyText(text, "text", MAX_TEXT) }));
    const ts = typeof body.ts === "string" ? body.ts : undefined;
    if (ts === undefined) throw new ConnectorError("CONNECTOR_UPSTREAM_UNAVAILABLE", "Slack response was invalid");
    return { ts, channel };
  }

  async updateMessage(token: string, channel: string, ts: string, text: string): Promise<{ ts: string }> {
    assertChannel(channel);
    assertTs(ts);
    assertOk(await this.#api.write(token, "POST", `${API}/chat.update`, { channel, ts, text: nonEmptyText(text, "text", MAX_TEXT) }));
    return { ts };
  }

  async deleteMessage(token: string, channel: string, ts: string): Promise<{ ts: string; deleted: boolean }> {
    assertChannel(channel);
    assertTs(ts);
    assertOk(await this.#api.write(token, "POST", `${API}/chat.delete`, { channel, ts }));
    return { ts, deleted: true };
  }

}

function assertOk(body: unknown): Record<string, unknown> {
  if (!isRecord(body)) throw new ConnectorError("CONNECTOR_UPSTREAM_UNAVAILABLE", "Slack response was invalid");
  if (body.ok === true) return body;
  const error = typeof body.error === "string" ? body.error : "";
  if (error === "missing_scope" || error === "not_allowed_token_type") {
    throw new ConnectorError("CONNECTOR_SCOPE_DENIED", "the connector is missing a required scope");
  }
  if (error === "channel_not_found" || error === "message_not_found" || error === "ts_not_found") {
    throw new ConnectorError("CONNECTOR_UPSTREAM_NOT_FOUND", "the requested connector resource was not found");
  }
  if (error === "ratelimited") throw new ConnectorError("CONNECTOR_RATE_LIMITED", "connector upstream rate limit reached");
  if (error === "invalid_auth" || error === "token_expired" || error === "token_revoked") {
    throw new ConnectorError("CONNECTOR_AUTH_EXPIRED", "connector authorization expired; reauthorize it");
  }
  throw new ConnectorError("CONNECTOR_UPSTREAM_UNAVAILABLE", "Slack request failed");
}

function assertChannel(channel: string): void {
  // Slack ids are uppercase (C/D/G prefix); a permissive check keeps private-channel ids working.
  if (typeof channel !== "string" || !CHANNEL_ID.test(channel)) {
    throw new ConnectorError("CONNECTOR_INVALID_INPUT", "channel must be a Slack channel id (e.g. C0123456789)");
  }
}

function assertTs(ts: string): void {
  if (typeof ts !== "string" || !/^\d+\.\d+$/.test(ts)) {
    throw new ConnectorError("CONNECTOR_INVALID_INPUT", "ts must be a Slack message timestamp (e.g. 1700000000.000001)");
  }
}

