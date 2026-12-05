import { ConnectorError } from "./errors.js";
import { clip, connectorApi, isRecord, nonEmptyText, type ConnectorApi } from "./http.js";

const API = "https://discord.com/api";
const SNOWFLAKE = /^\d{1,20}$/;
const MAX_CONTENT = 2_000;

export type DiscordClientOptions = {
  readonly fetch: typeof fetch;
  readonly timeoutMs: number;
};

export type DiscordGuild = {
  readonly id: string;
  readonly name: string;
};

export type DiscordChannel = {
  readonly id: string;
  readonly name: string;
  readonly type: number;
  readonly guildId: string | null;
};

export type DiscordMessage = {
  readonly id: string;
  readonly channelId: string;
  readonly author: string;
  readonly content: string;
  readonly timestamp: string | null;
  readonly editedAt: string | null;
};

/** Discord REST client on the user's OAuth token. Snowflake ids are validated before any call. */
export class DiscordClient {
  readonly #api: ConnectorApi;

  constructor(options: DiscordClientOptions) {
    this.#api = connectorApi(options);
  }

  async listGuilds(token: string): Promise<DiscordGuild[]> {
    const body = await this.#api.get(token, `${API}/users/@me/guilds?limit=100`);
    if (!Array.isArray(body)) throw new ConnectorError("CONNECTOR_UPSTREAM_UNAVAILABLE", "Discord response was invalid");
    return body.flatMap((entry) => {
      if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.name !== "string") return [];
      return [{ id: entry.id, name: clip(entry.name, 100) }];
    });
  }

  /** With a guild id list that guild's channels; without one, list the user's DM channels. */
  async listChannels(token: string, options: { readonly guildId?: string } = {}): Promise<DiscordChannel[]> {
    const path = options.guildId === undefined
      ? `/users/@me/channels`
      : `/guilds/${assertSnowflake(options.guildId, "guildId")}/channels`;
    const body = await this.#api.get(token, `${API}${path}`);
    if (!Array.isArray(body)) throw new ConnectorError("CONNECTOR_UPSTREAM_UNAVAILABLE", "Discord response was invalid");
    return body.flatMap((entry) => {
      if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.type !== "number") return [];
      const name = typeof entry.name === "string" && entry.name !== ""
        ? entry.name
        : isRecord(entry.recipients) ? "dm" : entry.id;
      return [{
        id: entry.id,
        name: clip(name, 100),
        type: entry.type,
        guildId: typeof entry.guild_id === "string" ? entry.guild_id : null,
      }];
    });
  }

  async getMessages(token: string, channelId: string, options: { readonly limit?: number } = {}): Promise<DiscordMessage[]> {
    const limit = Math.min(50, Math.max(1, Math.trunc(options.limit ?? 10)));
    const body = await this.#api.get(token, `${API}/channels/${assertSnowflake(channelId, "channelId")}/messages?limit=${limit}`);
    if (!Array.isArray(body)) throw new ConnectorError("CONNECTOR_UPSTREAM_UNAVAILABLE", "Discord response was invalid");
    return body.flatMap((entry) => {
      if (!isRecord(entry) || typeof entry.id !== "string") return [];
      return [{
        id: entry.id,
        channelId,
        author: isRecord(entry.author) && typeof entry.author.username === "string" ? entry.author.username : "",
        content: typeof entry.content === "string" ? clip(entry.content, MAX_CONTENT) : "",
        timestamp: typeof entry.timestamp === "string" ? entry.timestamp : null,
        editedAt: typeof entry.edited_timestamp === "string" ? entry.edited_timestamp : null,
      }];
    });
  }

  async sendMessage(token: string, channelId: string, content: string): Promise<{ id: string; channelId: string }> {
    const body = await this.#api.write(token, "POST", `${API}/channels/${assertSnowflake(channelId, "channelId")}/messages`, {
      content: nonEmptyText(content, "content", MAX_CONTENT),
    });
    if (!isRecord(body) || typeof body.id !== "string") {
      throw new ConnectorError("CONNECTOR_UPSTREAM_UNAVAILABLE", "Discord response was invalid");
    }
    return { id: body.id, channelId };
  }

  async updateMessage(token: string, channelId: string, messageId: string, content: string): Promise<{ id: string }> {
    await this.#api.write(token, "PATCH",
      `${API}/channels/${assertSnowflake(channelId, "channelId")}/messages/${assertSnowflake(messageId, "messageId")}`,
      { content: nonEmptyText(content, "content", MAX_CONTENT) });
    return { id: messageId };
  }

  async deleteMessage(token: string, channelId: string, messageId: string): Promise<{ id: string; deleted: boolean }> {
    await this.#api.write(token, "DELETE",
      `${API}/channels/${assertSnowflake(channelId, "channelId")}/messages/${assertSnowflake(messageId, "messageId")}`);
    return { id: messageId, deleted: true };
  }

}

function assertSnowflake(value: string, field: string): string {
  if (typeof value !== "string" || !SNOWFLAKE.test(value)) {
    throw new ConnectorError("CONNECTOR_INVALID_INPUT", `${field} must be a Discord snowflake id`);
  }
  return value;
}

