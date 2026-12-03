import { ConnectorError } from "./errors.js";
import { clip, connectorJson, connectorWrite } from "./http.js";

const API = "https://open.feishu.cn/open-apis";
const MAX_TEXT = 20_000;
const MAX_TITLE = 256;
const DOC_ID = /^[A-Za-z0-9_-]{1,128}$/;
const CHAT_ID = /^oc_[A-Za-z0-9]{1,64}$/;
const MESSAGE_ID = /^om_[A-Za-z0-9]{1,64}$/;
const EVENT_ID = /^[A-Za-z0-9_-]{1,128}$/;

export type FeishuClientOptions = {
  readonly fetch: typeof fetch;
  readonly timeoutMs: number;
};

export type FeishuChat = {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly memberCount: number | null;
};

export type FeishuMessage = {
  readonly id: string;
  readonly chatId: string;
  readonly sender: string;
  readonly type: string;
  readonly text: string;
  readonly createdAt: string | null;
};

export type FeishuEvent = {
  readonly id: string;
  readonly summary: string;
  readonly description: string;
  readonly start: string | null;
  readonly end: string | null;
  readonly location: string;
};

/** Feishu REST client. Every call answers `code !== 0` as an upstream failure; bodies stay clipped. */
export class FeishuClient {
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: FeishuClientOptions) {
    this.#fetch = options.fetch;
    this.#timeoutMs = options.timeoutMs;
  }

  async listChats(token: string, options: { readonly pageSize?: number } = {}): Promise<FeishuChat[]> {
    const pageSize = clamp(options.pageSize ?? 20, 1, 50);
    const body = await this.#get(token, `/im/v1/chats?page_size=${pageSize}`);
    const items = isRecord(body.data) && Array.isArray(body.data.items) ? body.data.items : [];
    return items.flatMap((entry) => {
      if (!isRecord(entry) || typeof entry.chat_id !== "string") return [];
      return [{
        id: entry.chat_id,
        name: typeof entry.name === "string" && entry.name !== "" ? entry.name : entry.chat_id,
        description: typeof entry.description === "string" ? clip(entry.description, 200) : "",
        memberCount: null,
      }];
    });
  }

  async getMessages(
    token: string,
    chatId: string,
    options: { readonly pageSize?: number } = {},
  ): Promise<FeishuMessage[]> {
    assertChat(chatId);
    const pageSize = clamp(options.pageSize ?? 10, 1, 50);
    const body = await this.#get(
      token,
      `/im/v1/messages?container_id_type=chat&container_id=${encodeURIComponent(chatId)}&page_size=${pageSize}&sort_type=ByCreateTimeDesc`,
    );
    const items = isRecord(body.data) && Array.isArray(body.data.items) ? body.data.items : [];
    return items.flatMap((entry) => {
      if (!isRecord(entry) || typeof entry.message_id !== "string") return [];
      return [{
        id: entry.message_id,
        chatId,
        sender: isRecord(entry.sender) && typeof entry.sender.id === "string" ? entry.sender.id : "",
        type: typeof entry.msg_type === "string" ? entry.msg_type : "unknown",
        text: messageText(entry),
        createdAt: timestampIso(entry.create_time),
      }];
    });
  }

  async sendMessage(token: string, chatId: string, text: string): Promise<{ id: string }> {
    assertChat(chatId);
    const content = boundedText(text);
    const body = await this.#write(token, "POST", `/im/v1/messages?receive_id_type=chat_id`, {
      receive_id: chatId,
      msg_type: "text",
      content: JSON.stringify({ text: content }),
    });
    const id = isRecord(body.data) && typeof body.data.message_id === "string" ? body.data.message_id : undefined;
    if (id === undefined) throw new ConnectorError("CONNECTOR_UPSTREAM_UNAVAILABLE", "Feishu response was invalid");
    return { id };
  }

  async updateMessage(token: string, messageId: string, text: string): Promise<{ id: string }> {
    assertMessage(messageId);
    const content = boundedText(text);
    await this.#write(token, "PUT", `/im/v1/messages/${encodeURIComponent(messageId)}`, {
      msg_type: "text",
      content: JSON.stringify({ text: content }),
    });
    return { id: messageId };
  }

  async readDoc(token: string, documentId: string): Promise<{ documentId: string; content: string; truncated: boolean }> {
    assertDoc(documentId);
    const body = await this.#get(token, `/docx/v1/documents/${encodeURIComponent(documentId)}/raw_content`);
    const content = isRecord(body.data) && typeof body.data.content === "string" ? body.data.content : "";
    return { documentId, content: clip(content, 20_000), truncated: content.length > 20_000 };
  }

  async createDoc(token: string, title: string): Promise<{ documentId: string; title: string }> {
    const name = title.trim();
    if (name === "" || name.length > MAX_TITLE) {
      throw new ConnectorError("CONNECTOR_INVALID_INPUT", "title must be 1-256 characters");
    }
    const body = await this.#write(token, "POST", `/docx/v1/documents`, { title: name });
    const doc = isRecord(body.data) && isRecord(body.data.document) ? body.data.document : undefined;
    const documentId = doc !== undefined && typeof doc.document_id === "string" ? doc.document_id : undefined;
    if (documentId === undefined) throw new ConnectorError("CONNECTOR_UPSTREAM_UNAVAILABLE", "Feishu response was invalid");
    return { documentId, title: name };
  }

  /** Append one paragraph of text to a document. */
  async updateDoc(token: string, documentId: string, text: string): Promise<{ documentId: string; appended: boolean }> {
    assertDoc(documentId);
    const content = boundedText(text);
    await this.#write(
      token,
      "POST",
      `/docx/v1/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(documentId)}/children`,
      {
        children: [{
          block_type: 2,
          text: { elements: [{ text_run: { content } }] },
        }],
      },
    );
    return { documentId, appended: true };
  }

  async listEvents(token: string, options: { readonly pageSize?: number } = {}): Promise<FeishuEvent[]> {
    const pageSize = clamp(options.pageSize ?? 20, 1, 50);
    const body = await this.#get(token, `/calendar/v4/calendars/primary/events?page_size=${pageSize}`);
    const items = isRecord(body.data) && Array.isArray(body.data.items) ? body.data.items : [];
    return items.flatMap((entry) => {
      if (!isRecord(entry) || typeof entry.event_id !== "string") return [];
      return [{
        id: entry.event_id,
        summary: typeof entry.summary === "string" ? clip(entry.summary, 200) : "",
        description: typeof entry.description === "string" ? clip(entry.description, 300) : "",
        start: eventTime(entry.start_time),
        end: eventTime(entry.end_time),
        location: isRecord(entry.location) && typeof entry.location.name === "string" ? entry.location.name : "",
      }];
    });
  }

  async createEvent(
    token: string,
    input: { readonly summary: string; readonly startTs: string; readonly endTs: string; readonly description?: string },
  ): Promise<{ id: string }> {
    const summary = input.summary.trim();
    if (summary === "" || summary.length > MAX_TITLE) {
      throw new ConnectorError("CONNECTOR_INVALID_INPUT", "summary must be 1-256 characters");
    }
    assertTimestamp(input.startTs, "startTs");
    assertTimestamp(input.endTs, "endTs");
    const body = await this.#write(token, "POST", `/calendar/v4/calendars/primary/events`, {
      summary,
      start_time: { timestamp: input.startTs },
      end_time: { timestamp: input.endTs },
      ...(input.description === undefined ? {} : { description: clip(input.description, 4_000) }),
    });
    const event = isRecord(body.data) && isRecord(body.data.event) ? body.data.event : undefined;
    const id = event !== undefined && typeof event.event_id === "string" ? event.event_id : undefined;
    if (id === undefined) throw new ConnectorError("CONNECTOR_UPSTREAM_UNAVAILABLE", "Feishu response was invalid");
    return { id };
  }

  async updateEvent(
    token: string,
    eventId: string,
    input: { readonly summary?: string; readonly description?: string },
  ): Promise<{ id: string }> {
    if (!EVENT_ID.test(eventId)) throw new ConnectorError("CONNECTOR_INVALID_INPUT", "eventId is invalid");
    if (input.summary === undefined && input.description === undefined) {
      throw new ConnectorError("CONNECTOR_INVALID_INPUT", "summary or description is required");
    }
    if (input.summary !== undefined && (input.summary.trim() === "" || input.summary.length > MAX_TITLE)) {
      throw new ConnectorError("CONNECTOR_INVALID_INPUT", "summary must be 1-256 characters");
    }
    await this.#write(token, "PATCH", `/calendar/v4/calendars/primary/events/${encodeURIComponent(eventId)}`, {
      ...(input.summary === undefined ? {} : { summary: input.summary.trim() }),
      ...(input.description === undefined ? {} : { description: clip(input.description, 4_000) }),
    });
    return { id: eventId };
  }

  async #get(token: string, path: string): Promise<Record<string, unknown>> {
    const body = await connectorJson(`${API}${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    }, { fetch: this.#fetch, timeoutMs: this.#timeoutMs, notFound: true });
    return assertOk(body);
  }

  async #write(token: string, method: "POST" | "PUT" | "PATCH", path: string, payload: unknown): Promise<Record<string, unknown>> {
    const body = await connectorWrite(`${API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    }, { fetch: this.#fetch, timeoutMs: this.#timeoutMs });
    return assertOk(body);
  }
}

/** Feishu answers failures in-band: `{code !== 0}`. */
function assertOk(body: unknown): Record<string, unknown> {
  if (!isRecord(body)) throw new ConnectorError("CONNECTOR_UPSTREAM_UNAVAILABLE", "Feishu response was invalid");
  const code = typeof body.code === "number" ? body.code : -1;
  if (code !== 0) {
    if (code === 99991663 || code === 99991668 || code === 99991672) {
      throw new ConnectorError("CONNECTOR_SCOPE_DENIED", "the connector is missing a required scope");
    }
    throw new ConnectorError("CONNECTOR_UPSTREAM_UNAVAILABLE", "Feishu request failed");
  }
  return body;
}

function messageText(entry: Record<string, unknown>): string {
  const raw = isRecord(entry.body) && typeof entry.body.content === "string" ? entry.body.content : "";
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && typeof parsed.text === "string") return clip(parsed.text, 2_000);
  } catch {
    // Non-JSON content (images, cards) reports its envelope as-is.
  }
  return clip(raw, 500);
}

function eventTime(value: unknown): string | null {
  if (!isRecord(value)) return null;
  if (typeof value.timestamp === "string" && /^\d+$/.test(value.timestamp)) {
    return new Date(Number(value.timestamp) * 1_000).toISOString();
  }
  if (typeof value.date === "string") return value.date;
  return null;
}

function timestampIso(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const ms = Number(value);
  // Feishu reports milliseconds; a shorter string would be seconds.
  return new Date(value.length <= 10 ? ms * 1_000 : ms).toISOString();
}

function assertChat(chatId: string): void {
  if (!CHAT_ID.test(chatId)) throw new ConnectorError("CONNECTOR_INVALID_INPUT", "chatId must be a Feishu chat id (oc_...)");
}

function assertMessage(messageId: string): void {
  if (!MESSAGE_ID.test(messageId)) throw new ConnectorError("CONNECTOR_INVALID_INPUT", "messageId must be a Feishu message id (om_...)");
}

function assertDoc(documentId: string): void {
  if (!DOC_ID.test(documentId)) throw new ConnectorError("CONNECTOR_INVALID_INPUT", "documentId is invalid");
}

function assertTimestamp(value: string, field: string): void {
  if (typeof value !== "string" || !/^\d{9,11}$/.test(value)) {
    throw new ConnectorError("CONNECTOR_INVALID_INPUT", `${field} must be a unix timestamp in seconds`);
  }
}

function boundedText(text: string): string {
  if (text.trim() === "") throw new ConnectorError("CONNECTOR_INVALID_INPUT", "text must not be empty");
  if (text.length > MAX_TEXT) throw new ConnectorError("CONNECTOR_INVALID_INPUT", `text must be at most ${MAX_TEXT} characters`);
  return text;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
