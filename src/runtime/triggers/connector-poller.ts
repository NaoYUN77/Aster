import { oneLine } from "../../watchers/normalize.js";
import type { CursorStore, TriggerEvent } from "./index.js";

/**
 * Connector delta triggers — incremental pulls that need no public callback URL.
 *
 * Every adapter shares one shape: a persisted cursor (`historyId`, `deltaLink`, last message ts)
 * marks the position, a poll returns only what is newer, and each item becomes a deterministic
 * `poll.connector_delta` (or `time.calendar_upcoming`) event. First contact is always a baseline:
 * the cursor is stored without emitting anything, so attaching a connector never replays history.
 * All HTTP goes through an injectable `fetch`, keeping every path testable offline; message bodies
 * are reduced to bounded snippets and never carry attachments.
 */

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_DELTA_ITEMS = 25;
const MAX_SNIPPET_CHARS = 280;

const GMAIL_API = "https://gmail.googleapis.com";
const GRAPH_API = "https://graph.microsoft.com";
const GOOGLE_API = "https://www.googleapis.com";
const FEISHU_API = "https://open.feishu.cn/open-apis";
const SLACK_API = "https://slack.com/api";
const DISCORD_API = "https://discord.com/api/v10";

function failure(code: string): Error & { code: string } {
  return Object.assign(new Error(`connector poll failed (${code})`), { code });
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function snippetOf(value: string): string {
  return oneLine(value, MAX_SNIPPET_CHARS);
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof Error && error.name === "AbortError");
}

async function getJson(
  fetchImpl: typeof fetch,
  url: string,
  token: string,
  signal: AbortSignal,
): Promise<{ status: number; body: unknown }> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      redirect: "error",
      headers: { accept: "application/json", authorization: `Bearer ${token}`, "user-agent": "aster-triggers/1" },
      signal,
    });
  } catch (error) {
    if (isAbort(error, signal)) throw error;
    throw failure("TRIGGER_FETCH_FAILED");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const status = response.status;
    const err = failure(statusCode(status));
    (err as { status?: number }).status = status;
    throw err;
  }
  try {
    return { status: response.status, body: (await response.json()) as unknown };
  } catch {
    throw failure("TRIGGER_PAYLOAD_INVALID");
  }
}

function statusCode(status: number): string {
  if (status === 404 || status === 410) return "TRIGGER_SOURCE_GONE";
  if (status === 401 || status === 403) return "TRIGGER_SOURCE_AUTH";
  if (status === 429) return "TRIGGER_RATE_LIMITED";
  return "TRIGGER_FETCH_FAILED";
}

export type DeltaPollResult = {
  readonly events: readonly TriggerEvent[];
  /** The cursor now persisted, or `undefined` when the poll made no cursor decision. */
  readonly cursor: string | undefined;
  /** True when this poll only established the baseline and emitted nothing by design. */
  readonly baseline: boolean;
};

type PollContext = {
  readonly now: Date;
  readonly signal: AbortSignal;
  readonly fetch: typeof fetch;
};

function contextOf(options: {
  readonly now?: () => Date;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}): { ctx: PollContext; done: () => void } {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), Math.max(1_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const outer = options.signal ?? new AbortController().signal;
  return {
    ctx: {
      now: (options.now ?? (() => new Date()))(),
      signal: AbortSignal.any([outer, deadline.signal]),
      fetch: options.fetch ?? fetch,
    },
    done: () => clearTimeout(timer),
  };
}

// ------------------------------------------------------------------ mail delta

export type MailDeltaOptions = {
  readonly provider: "gmail" | "outlook";
  /** Stable per-account label; scopes the cursor key and lands in event facts. */
  readonly account: string;
  readonly token: string;
  readonly store: CursorStore;
  readonly endpoint?: string;
  readonly maxMessages?: number;
  readonly now?: () => Date;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
};

function mailEvent(provider: string, account: string, message: {
  readonly id: string;
  readonly from: string;
  readonly subject: string;
  readonly snippet: string;
  readonly receivedAt: string;
}, at: string): TriggerEvent {
  const from = oneLine(message.from, 120);
  const subject = oneLine(message.subject, 160);
  return {
    type: "poll.connector_delta",
    dedupeKey: `mail:${provider}:${message.id}`,
    occurredAt: at,
    facts: {
      provider,
      account,
      messageId: message.id,
      from,
      subject,
      snippet: snippetOf(message.snippet),
      receivedAt: message.receivedAt,
    },
    text: `新邮件 ${from === "" ? "未知发件人" : from}：${subject === "" ? "（无主题）" : subject}`,
  };
}

async function gmailDelta(options: MailDeltaOptions, ctx: PollContext): Promise<DeltaPollResult> {
  const base = (options.endpoint ?? GMAIL_API).replace(/\/+$/, "");
  const key = `mail:gmail:${options.account}`;
  const at = ctx.now.toISOString();
  const cursor = options.store.get(key);

  if (cursor === undefined) {
    const { body } = await getJson(ctx.fetch, `${base}/gmail/v1/users/me/profile`, options.token, ctx.signal);
    const historyId = record(body) ? str(body.historyId) : "";
    if (historyId === "") throw failure("TRIGGER_PAYLOAD_INVALID");
    options.store.set(key, historyId, at);
    return { events: [], cursor: historyId, baseline: true };
  }

  let body: unknown;
  try {
    ({ body } = await getJson(
      ctx.fetch,
      `${base}/gmail/v1/users/me/history?startHistoryId=${encodeURIComponent(cursor)}&historyTypes=messageAdded&maxResults=${MAX_DELTA_ITEMS}`,
      options.token,
      ctx.signal,
    ));
  } catch (error) {
    // A stale startHistoryId is a 404: re-baseline instead of replaying the mailbox.
    if ((error as { status?: number }).status === 404) {
      const { body: profile } = await getJson(ctx.fetch, `${base}/gmail/v1/users/me/profile`, options.token, ctx.signal);
      const historyId = record(profile) ? str(profile.historyId) : "";
      if (historyId === "") throw failure("TRIGGER_PAYLOAD_INVALID");
      options.store.set(key, historyId, at);
      return { events: [], cursor: historyId, baseline: true };
    }
    throw error;
  }
  if (!record(body)) throw failure("TRIGGER_PAYLOAD_INVALID");
  const ids: string[] = [];
  const history = Array.isArray(body.history) ? body.history : [];
  for (const entry of history) {
    if (!record(entry) || !Array.isArray(entry.messagesAdded)) continue;
    for (const added of entry.messagesAdded) {
      const message = record(added) && record(added.message) ? added.message : undefined;
      const id = message === undefined ? "" : str(message.id);
      if (id !== "" && !ids.includes(id)) ids.push(id);
      if (ids.length >= (options.maxMessages ?? MAX_DELTA_ITEMS)) break;
    }
  }
  const events: TriggerEvent[] = [];
  for (const id of ids) {
    const { body: raw } = await getJson(
      ctx.fetch,
      `${base}/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`,
      options.token,
      ctx.signal,
    );
    if (!record(raw)) continue;
    const headers = record(raw.payload) && Array.isArray(raw.payload.headers) ? raw.payload.headers : [];
    const header = (name: string): string => {
      const hit = headers.find((h) => record(h) && str(h.name).toLowerCase() === name.toLowerCase());
      return record(hit) ? str(hit.value) : "";
    };
    const internal = Number(str(raw.internalDate));
    events.push(mailEvent("gmail", options.account, {
      id,
      from: header("From"),
      subject: header("Subject"),
      snippet: str(raw.snippet),
      receivedAt: Number.isFinite(internal) && internal > 0
        ? new Date(internal).toISOString()
        : (Date.parse(header("Date")) ? new Date(header("Date")).toISOString() : at),
    }, at));
  }
  const next = str(body.historyId);
  if (next !== "") options.store.set(key, next, at);
  return { events, cursor: next === "" ? cursor : next, baseline: false };
}

const MAX_DELTA_PAGES = 10;

/** Walk `@odata.nextLink` pages until the terminal `@odata.deltaLink`; items accumulate meanwhile. */
async function outlookDeltaPages(
  options: MailDeltaOptions,
  ctx: PollContext,
  firstUrl: string,
): Promise<{ items: readonly unknown[]; deltaLink: string }> {
  const items: unknown[] = [];
  let url: string | undefined = firstUrl;
  for (let page = 0; page < MAX_DELTA_PAGES && url !== undefined; page++) {
    const { body } = await getJson(ctx.fetch, url, options.token, ctx.signal);
    if (!record(body)) throw failure("TRIGGER_PAYLOAD_INVALID");
    if (Array.isArray(body.value)) items.push(...body.value);
    const deltaLink = str(body["@odata.deltaLink"]);
    if (deltaLink !== "") return { items, deltaLink };
    const next = str(body["@odata.nextLink"]);
    url = next === "" ? undefined : next;
  }
  throw failure("TRIGGER_PAYLOAD_INVALID");
}

async function outlookDelta(options: MailDeltaOptions, ctx: PollContext): Promise<DeltaPollResult> {
  const base = (options.endpoint ?? GRAPH_API).replace(/\/+$/, "");
  const key = `mail:outlook:${options.account}`;
  const at = ctx.now.toISOString();
  const cursor = options.store.get(key);

  const url = cursor ?? `${base}/v1.0/me/mailFolders/inbox/messages/delta`
    + "?$select=subject,from,bodyPreview,receivedDateTime&$top=50";
  const { items, deltaLink } = await outlookDeltaPages(options, ctx, url);

  if (cursor === undefined) {
    // First sync lists the existing inbox; persist the deltaLink and emit nothing.
    options.store.set(key, deltaLink, at);
    return { events: [], cursor: deltaLink, baseline: true };
  }

  const events: TriggerEvent[] = [];
  for (const item of items.slice(0, options.maxMessages ?? MAX_DELTA_ITEMS)) {
    if (!record(item) || record(item["@odata.removed"])) continue;
    const id = str(item.id);
    if (id === "") continue;
    const from = record(item.from) && record(item.from.emailAddress) ? str(item.from.emailAddress.address) : "";
    events.push(mailEvent("outlook", options.account, {
      id,
      from,
      subject: str(item.subject),
      snippet: str(item.bodyPreview),
      receivedAt: str(item.receivedDateTime) || at,
    }, at));
  }
  options.store.set(key, deltaLink, at);
  return { events, cursor: deltaLink, baseline: false };
}

/**
 * New-mail delta for Gmail (`historyId`) and Outlook (`deltaLink`). Never carries more than
 * sender, subject and a bounded snippet — attachments are never fetched, let alone forwarded.
 */
export async function pollMailDelta(options: MailDeltaOptions): Promise<DeltaPollResult> {
  const { ctx, done } = contextOf(options);
  try {
    return options.provider === "gmail" ? await gmailDelta(options, ctx) : await outlookDelta(options, ctx);
  } finally {
    done();
  }
}

// ------------------------------------------------------------- calendar upcoming

export type CalendarUpcomingOptions = {
  readonly provider: "google" | "feishu";
  readonly calendarId?: string;
  readonly token: string;
  /** Minutes ahead to scan; the dedupe key embeds it so each lead window fires once. */
  readonly leadMinutes?: number;
  readonly endpoint?: string;
  readonly now?: () => Date;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
};

function calendarEvent(provider: string, calendarId: string, entry: {
  readonly id: string;
  readonly summary: string;
  readonly startMs: number;
  readonly end?: string;
  readonly location?: string;
  readonly link?: string;
}, nowMs: number, leadMinutes: number, at: string): TriggerEvent {
  const minutes = Math.max(0, Math.round((entry.startMs - nowMs) / 60_000));
  const summary = oneLine(entry.summary, 160) || "未命名会议";
  const facts: Record<string, string | number | boolean> = {
    provider,
    calendarId,
    eventId: entry.id,
    summary,
    start: new Date(entry.startMs).toISOString(),
    minutesUntilStart: minutes,
    leadMinutes,
  };
  if (entry.end !== undefined) facts.end = entry.end;
  if (entry.location !== undefined && entry.location !== "") facts.location = oneLine(entry.location, 160);
  if (entry.link !== undefined && entry.link !== "") facts.link = entry.link;
  return {
    type: "time.calendar_upcoming",
    dedupeKey: `cal:${provider}:${entry.id}:${leadMinutes}m`,
    occurredAt: at,
    facts,
    text: `会议「${summary}」将于 ${minutes} 分钟后开始`,
  };
}

async function googleUpcoming(options: CalendarUpcomingOptions, ctx: PollContext): Promise<DeltaPollResult> {
  const base = (options.endpoint ?? GOOGLE_API).replace(/\/+$/, "");
  const calendarId = options.calendarId ?? "primary";
  const lead = Math.max(1, Math.min(options.leadMinutes ?? 15, 24 * 60));
  const nowMs = ctx.now.getTime();
  const at = ctx.now.toISOString();
  const timeMin = ctx.now.toISOString();
  const timeMax = new Date(nowMs + lead * 60_000).toISOString();
  const { body } = await getJson(
    ctx.fetch,
    `${base}/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`
      + `?timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}`
      + `&singleEvents=true&orderBy=startTime&maxResults=${MAX_DELTA_ITEMS}`,
    options.token,
    ctx.signal,
  );
  if (!record(body)) throw failure("TRIGGER_PAYLOAD_INVALID");
  const events: TriggerEvent[] = [];
  const items = Array.isArray(body.items) ? body.items : [];
  for (const item of items) {
    if (!record(item)) continue;
    const id = str(item.id);
    const start = record(item.start) ? (str(item.start.dateTime) || str(item.start.date)) : "";
    const startMs = Date.parse(start);
    if (id === "" || Number.isNaN(startMs) || startMs < nowMs || startMs > nowMs + lead * 60_000) continue;
    const end = record(item.end) ? (str(item.end.dateTime) || str(item.end.date)) : "";
    events.push(calendarEvent("google", calendarId, {
      id,
      summary: str(item.summary),
      startMs,
      ...(end === "" ? {} : { end }),
      ...(str(item.location) === "" ? {} : { location: str(item.location) }),
      ...(str(item.htmlLink) === "" ? {} : { link: str(item.htmlLink) }),
    }, nowMs, lead, at));
  }
  return { events, cursor: undefined, baseline: false };
}

async function feishuUpcoming(options: CalendarUpcomingOptions, ctx: PollContext): Promise<DeltaPollResult> {
  const base = (options.endpoint ?? FEISHU_API).replace(/\/+$/, "");
  const calendarId = options.calendarId ?? "";
  if (calendarId === "") throw failure("TRIGGER_TARGET_INVALID");
  const lead = Math.max(1, Math.min(options.leadMinutes ?? 15, 24 * 60));
  const nowMs = ctx.now.getTime();
  const at = ctx.now.toISOString();
  const startSec = Math.floor(nowMs / 1_000);
  const endSec = Math.floor((nowMs + lead * 60_000) / 1_000);
  const { body } = await getJson(
    ctx.fetch,
    `${base}/calendar/v4/calendars/${encodeURIComponent(calendarId)}/events`
      + `?start_time=${startSec}&end_time=${endSec}&page_size=${MAX_DELTA_ITEMS}`,
    options.token,
    ctx.signal,
  );
  if (!record(body)) throw failure("TRIGGER_PAYLOAD_INVALID");
  const data = record(body.data) ? body.data : {};
  const events: TriggerEvent[] = [];
  const items = Array.isArray(data.items) ? data.items : [];
  for (const item of items) {
    if (!record(item)) continue;
    const id = str(item.event_id);
    const startTime = record(item.start_time) ? str(item.start_time.timestamp) : "";
    const startMs = startTime === "" ? Number.NaN : Number(startTime) * 1_000;
    if (id === "" || Number.isNaN(startMs) || startMs < nowMs || startMs > nowMs + lead * 60_000) continue;
    const endTime = record(item.end_time) ? str(item.end_time.timestamp) : "";
    const location = record(item.location) ? str(item.location.name) : "";
    events.push(calendarEvent("feishu", calendarId, {
      id,
      summary: str(item.summary),
      startMs,
      ...(endTime === "" ? {} : { end: new Date(Number(endTime) * 1_000).toISOString() }),
      ...(location === "" ? {} : { location }),
    }, nowMs, lead, at));
  }
  return { events, cursor: undefined, baseline: false };
}

/**
 * Meetings starting inside `leadMinutes` (default 15). Each upcoming meeting produces one
 * `time.calendar_upcoming` event keyed `cal:<provider>:<eventId>:<lead>m`; the store's dedupe is
 * what makes a repeated scan fire exactly once per window per meeting.
 */
export async function pollCalendarUpcoming(options: CalendarUpcomingOptions): Promise<DeltaPollResult> {
  const { ctx, done } = contextOf(options);
  try {
    return options.provider === "google" ? await googleUpcoming(options, ctx) : await feishuUpcoming(options, ctx);
  } finally {
    done();
  }
}

// ------------------------------------------------------------------ chat delta

export type ChatDeltaOptions = {
  readonly provider: "slack" | "discord" | "feishu";
  readonly channelId: string;
  readonly token: string;
  readonly store: CursorStore;
  /** Case-insensitive substrings; combined with `mention` under OR semantics. */
  readonly includeKeywords?: readonly string[];
  /** e.g. `<@U123>` or `@koko` — a message must contain it (or a keyword) to pass. */
  readonly mention?: string;
  readonly endpoint?: string;
  readonly maxMessages?: number;
  readonly now?: () => Date;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
};

type ChatMessage = {
  readonly id: string;
  readonly author: string;
  readonly text: string;
  readonly bot: boolean;
};

/** The zero-token local gate: no filter configured means everything passes. */
export function chatMessagePasses(
  text: string,
  includeKeywords: readonly string[] | undefined,
  mention: string | undefined,
): boolean {
  const keywords = (includeKeywords ?? []).map((k) => k.trim().toLowerCase()).filter((k) => k !== "");
  const wanted = mention?.trim() ?? "";
  if (keywords.length === 0 && wanted === "") return true;
  const haystack = text.toLowerCase();
  if (wanted !== "" && haystack.includes(wanted.toLowerCase())) return true;
  return keywords.some((keyword) => haystack.includes(keyword));
}

function chatEvent(provider: string, channelId: string, message: ChatMessage, at: string): TriggerEvent {
  const author = oneLine(message.author, 80);
  const snippet = snippetOf(message.text);
  return {
    type: "poll.connector_delta",
    dedupeKey: `chat:${provider}:${channelId}:${message.id}`,
    occurredAt: at,
    facts: { provider, channelId, messageId: message.id, author, snippet },
    text: `频道新消息 ${author === "" ? "" : `${author}：`}${snippet}`,
  };
}

async function slackDelta(options: ChatDeltaOptions, ctx: PollContext): Promise<DeltaPollResult> {
  const base = (options.endpoint ?? SLACK_API).replace(/\/+$/, "");
  const key = `chat:slack:${options.channelId}`;
  const at = ctx.now.toISOString();
  const cursor = options.store.get(key);

  const history = async (query: string) => {
    const { body } = await getJson(ctx.fetch, `${base}/conversations.history?channel=${encodeURIComponent(options.channelId)}${query}`, options.token, ctx.signal);
    if (!record(body) || body.ok !== true || !Array.isArray(body.messages)) throw failure("TRIGGER_PAYLOAD_INVALID");
    return body.messages;
  };

  if (cursor === undefined) {
    const latest = await history("&limit=1");
    const ts = record(latest[0]) ? str(latest[0].ts) : "";
    if (ts !== "") options.store.set(key, ts, at);
    return { events: [], cursor: ts === "" ? undefined : ts, baseline: true };
  }

  const raw = await history(`&oldest=${encodeURIComponent(cursor)}&inclusive=false&limit=${MAX_DELTA_ITEMS}`);
  const messages: ChatMessage[] = [];
  for (const item of raw) {
    if (!record(item)) continue;
    const ts = str(item.ts);
    if (ts === "") continue;
    messages.push({
      id: ts,
      author: str(item.user) || str(item.username),
      text: str(item.text),
      bot: str(item.bot_id) !== "" || str(item.subtype) === "bot_message",
    });
  }
  // Slack returns newest-first; deliver oldest-first and advance to the newest ts.
  messages.sort((a, b) => Number(a.id) - Number(b.id));
  const events = messages
    .filter((m) => !m.bot && chatMessagePasses(m.text, options.includeKeywords, options.mention))
    .map((m) => chatEvent("slack", options.channelId, m, at));
  const newest = messages[messages.length - 1]?.id;
  if (newest !== undefined) options.store.set(key, newest, at);
  return { events, cursor: newest ?? cursor, baseline: false };
}

async function discordDelta(options: ChatDeltaOptions, ctx: PollContext): Promise<DeltaPollResult> {
  const base = (options.endpoint ?? DISCORD_API).replace(/\/+$/, "");
  const key = `chat:discord:${options.channelId}`;
  const at = ctx.now.toISOString();
  const cursor = options.store.get(key);

  const list = async (query: string) => {
    const { body } = await getJson(ctx.fetch, `${base}/channels/${encodeURIComponent(options.channelId)}/messages${query}`, options.token, ctx.signal);
    if (!Array.isArray(body)) throw failure("TRIGGER_PAYLOAD_INVALID");
    return body;
  };

  if (cursor === undefined) {
    const latest = await list("?limit=1");
    const id = record(latest[0]) ? str(latest[0].id) : "";
    if (id !== "") options.store.set(key, id, at);
    return { events: [], cursor: id === "" ? undefined : id, baseline: true };
  }

  const raw = await list(`?after=${encodeURIComponent(cursor)}&limit=${MAX_DELTA_ITEMS}`);
  const messages: ChatMessage[] = [];
  for (const item of raw) {
    if (!record(item)) continue;
    const id = str(item.id);
    if (id === "") continue;
    const author = record(item.author) ? item.author : {};
    messages.push({
      id,
      author: str(author.username),
      text: str(item.content),
      bot: author.bot === true,
    });
  }
  // Snowflakes order numerically (string compare breaks across digit lengths); API is newest-first.
  messages.sort((a, b) => {
    const left = /^\d+$/.test(a.id) ? BigInt(a.id) : null;
    const right = /^\d+$/.test(b.id) ? BigInt(b.id) : null;
    if (left !== null && right !== null) return left < right ? -1 : left > right ? 1 : 0;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const events = messages
    .filter((m) => !m.bot && chatMessagePasses(m.text, options.includeKeywords, options.mention))
    .map((m) => chatEvent("discord", options.channelId, m, at));
  const newest = messages[messages.length - 1]?.id;
  if (newest !== undefined) options.store.set(key, newest, at);
  return { events, cursor: newest ?? cursor, baseline: false };
}

async function feishuChatDelta(options: ChatDeltaOptions, ctx: PollContext): Promise<DeltaPollResult> {
  const base = (options.endpoint ?? FEISHU_API).replace(/\/+$/, "");
  const key = `chat:feishu:${options.channelId}`;
  const at = ctx.now.toISOString();
  const cursor = options.store.get(key);

  const list = async (query: string) => {
    const { body } = await getJson(
      ctx.fetch,
      `${base}/im/v1/messages?container_id_type=chat&container_id=${encodeURIComponent(options.channelId)}${query}`,
      options.token,
      ctx.signal,
    );
    if (!record(body) || Number(body.code) !== 0 || !record(body.data) || !Array.isArray(body.data.items)) {
      throw failure("TRIGGER_PAYLOAD_INVALID");
    }
    return body.data.items;
  };

  if (cursor === undefined) {
    const latest = await list("&sort_type=ByCreateTimeDesc&page_size=1");
    const ts = record(latest[0]) ? str(latest[0].create_time) : "";
    if (ts !== "") options.store.set(key, ts, at);
    return { events: [], cursor: ts === "" ? undefined : ts, baseline: true };
  }

  const startSec = Math.floor(Number(cursor) / 1_000);
  const raw = await list(`&start_time=${startSec}&sort_type=ByCreateTimeAsc&page_size=${MAX_DELTA_ITEMS}`);
  const messages: ChatMessage[] = [];
  for (const item of raw) {
    if (!record(item)) continue;
    const id = str(item.message_id);
    const created = str(item.create_time);
    // Feishu's start_time is inclusive on the second boundary; drop the cursor message itself.
    if (id === "" || (created !== "" && Number(created) <= Number(cursor))) continue;
    // Only text messages carry filterable content; post/image/etc. stay out of the event stream.
    if (str(item.msg_type) !== "text") continue;
    let text = "";
    const body = record(item.body) ? str(item.body.content) : "";
    if (body !== "") {
      try {
        const parsed = JSON.parse(body) as unknown;
        text = record(parsed) ? str(parsed.text) : "";
      } catch {
        text = "";
      }
    }
    const sender = record(item.sender) ? item.sender : {};
    messages.push({
      id,
      author: str(sender.id),
      text,
      bot: str(sender.sender_type) === "app",
    });
  }
  const events = messages
    .filter((m) => !m.bot && chatMessagePasses(m.text, options.includeKeywords, options.mention))
    .map((m) => chatEvent("feishu", options.channelId, m, at));
  const newest = raw.reduce<string | undefined>((acc, item) => {
    if (!record(item)) return acc;
    const created = str(item.create_time);
    return created !== "" && (acc === undefined || Number(created) > Number(acc)) ? created : acc;
  }, undefined);
  if (newest !== undefined) options.store.set(key, newest, at);
  return { events, cursor: newest ?? cursor, baseline: false };
}

/**
 * Channel message delta for Slack (`oldest` ts), Discord (`after` snowflake) and Feishu
 * (`start_time`). Keyword/@-mention filtering runs locally at zero token cost — only messages that
 * pass become `poll.connector_delta` events keyed `chat:<provider>:<channel>:<msgId>`.
 */
export async function pollChatDelta(options: ChatDeltaOptions): Promise<DeltaPollResult> {
  const { ctx, done } = contextOf(options);
  try {
    if (options.provider === "slack") return await slackDelta(options, ctx);
    if (options.provider === "discord") return await discordDelta(options, ctx);
    return await feishuChatDelta(options, ctx);
  } finally {
    done();
  }
}
