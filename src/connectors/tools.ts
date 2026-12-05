import {
  defineExtension, defineTool, type Extension, type ToolExecutionResult, type ToolRegistration,
} from "@earendil-works/pi-durable";
import { arr, bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { GovernedTool } from "../tools.js";
import { toolJson, toolFailure } from "../tool-results.js";
import { ConnectorError, connectorCode, safeConnectorMessage } from "./errors.js";
import type { ConnectorService } from "./service.js";

/**
 * Tools that only read upstream data. Everything else in this extension is a write by default, so a
 * new tool that is forgotten here stays behind write authority rather than slipping through as read.
 */
const READ_TOOL_NAMES = new Set([
  "connector_list",
  "connector_github_list_repositories", "connector_github_list_issues", "connector_github_get_issue",
  "connector_gmail_search_messages", "connector_gmail_get_message",
  "connector_outlook_list_messages", "connector_outlook_search_messages", "connector_outlook_get_message",
  "connector_linear_list_issues", "connector_linear_search_issues", "connector_linear_get_issue",
  "connector_notion_search", "connector_notion_get_page",
  "connector_google_calendar_list_events", "connector_google_calendar_get_event",
  "connector_google_drive_search_files", "connector_google_drive_get_file",
  "connector_feishu_list_chats", "connector_feishu_get_messages", "connector_feishu_read_doc",
  "connector_feishu_list_events",
  "connector_slack_list_channels", "connector_slack_get_messages",
  "connector_discord_list_guilds", "connector_discord_list_channels", "connector_discord_get_messages",
  "connector_spotify_search", "connector_spotify_get_playback", "connector_spotify_list_playlists",
]);

function governed(tool: ToolRegistration): GovernedTool {
  // Keep `connector_list` Tier-1 resident (0-arg status query); defer all provider-specific action
  // tools to Tier-2 so they load on demand via `tool_search` instead of bloating every turn's schema.
  const registered: ToolRegistration = tool.name === "connector_list"
    ? tool
    : { ...tool, deferred: true };
  return Object.assign(registered, {
    governance: {
      source: { kind: "builtin" as const, extension: "connectors" },
      trust: "trusted" as const,
      authz: READ_TOOL_NAMES.has(tool.name) ? "read" as const : "write" as const,
    },
  });
}

const CONNECTION = opt(str({
  maxLength: 48,
  description: "Optional connector slug when several connections of this provider exist",
}));
const PER_PAGE = opt(int({
  minimum: 1,
  maximum: 50,
  description: "Maximum results (1-50, default 20)",
}));
const REPO = str({
  minLength: 3,
  maxLength: 201,
  description: "Repository as owner/name, for example octocat/hello-world",
});
const MESSAGE_LIMIT = opt(int({
  minimum: 1,
  maximum: 50,
  description: "Maximum messages (1-50, default 10)",
}));
const ISSUE_LIMIT = opt(int({
  minimum: 1,
  maximum: 50,
  description: "Maximum issues (1-50, default 20)",
}));
const MESSAGE_ID = str({
  minLength: 1,
  maxLength: 512,
  description: "Message id returned by a previous Outlook search or list",
});
const LINEAR_IDENTIFIER = str({
  minLength: 3,
  maxLength: 32,
  description: "Linear issue identifier, for example ENG-123",
});
const SEARCH_TEXT = str({
  minLength: 1,
  maxLength: 256,
  description: "Search text",
});
const NOTION_PAGE_ID = str({
  minLength: 32,
  maxLength: 36,
  description: "Notion page id returned by search",
});
const CALENDAR_EVENT_ID = str({
  minLength: 1,
  maxLength: 1024,
  description: "Calendar event id returned by list_events",
});
const DRIVE_FILE_ID = str({
  minLength: 1,
  maxLength: 200,
  description: "Drive file id returned by search",
});
const DAYS = opt(int({ minimum: 1, maximum: 90, description: "Time window in days from now (1-90, default 7)" }));
const EMAIL_TEXT = str({
  minLength: 3,
  maxLength: 320,
  description: "Email address; separate several addresses with commas",
});
const SUBJECT = str({ minLength: 1, maxLength: 256, description: "Subject line" });
const PLAIN_BODY = str({ maxLength: 20_000, description: "Plain-text body" });
const TITLE = str({ minLength: 1, maxLength: 256, description: "Title" });
const ISSUE_NUMBER = int({ minimum: 1, maximum: 1_000_000_000, description: "Issue number, for example 42" });
const LABELS = arr(str({ minLength: 1, maxLength: 100 }), {
  minItems: 1,
  maxItems: 20,
  description: "Label names to set (1-20); replaces the current labels",
});
const NOTION_CONTENT = str({ minLength: 1, maxLength: 20_000, description: "Plain text; each line becomes a paragraph" });
const EVENT_TIME = str({
  minLength: 16,
  maxLength: 40,
  description: "RFC 3339 time such as 2026-11-20T10:00:00+08:00; without an offset, time_zone is required",
});
const TIME_ZONE = opt(str({
  minLength: 1,
  maxLength: 64,
  description: "IANA time zone such as Asia/Shanghai; required when start/end carry no offset",
}));
const DRIVE_NAME = str({ minLength: 1, maxLength: 256, description: "File name" });
const DRIVE_CONTENT = str({ maxLength: 20_000, description: "Plain-text file content" });
const FEISHU_CHAT_ID = str({ minLength: 3, maxLength: 80, description: "Feishu chat id (oc_...) returned by list_chats" });
const FEISHU_MESSAGE_ID = str({ minLength: 3, maxLength: 80, description: "Feishu message id (om_...) returned by send/get" });
const FEISHU_DOC_ID = str({ minLength: 1, maxLength: 128, description: "Document id returned by create_doc or taken from the document URL" });
const FEISHU_EVENT_ID = str({ minLength: 1, maxLength: 128, description: "Calendar event id returned by list/create" });
const FEISHU_TS = str({ minLength: 9, maxLength: 11, description: "Unix timestamp in seconds, for example 1735689600" });
const CHAT_TEXT = str({ minLength: 1, maxLength: 20_000, description: "Plain-text message content" });
const SLACK_CHANNEL = str({ minLength: 2, maxLength: 21, description: "Slack channel id (for example C0123456789) returned by list_channels" });
const SLACK_TS = str({ minLength: 5, maxLength: 30, description: "Slack message timestamp returned by send/get (for example 1700000000.000001)" });
const SNOWFLAKE = str({ minLength: 1, maxLength: 20, description: "Discord snowflake id returned by a previous list call" });
const DISCORD_CONTENT = str({ minLength: 1, maxLength: 2_000, description: "Message content (Discord caps at 2000 characters)" });
const SPOTIFY_QUERY = str({ minLength: 1, maxLength: 256, description: "Search keywords" });
const SPOTIFY_TYPE = opt(str({ minLength: 5, maxLength: 60, description: "Result types, comma separated: track (default), artist, album, playlist" }));
const SPOTIFY_ID = str({ minLength: 1, maxLength: 64, description: "Spotify id returned by a previous search or list" });
const SPOTIFY_URIS = arr(str({ minLength: 14, maxLength: 64 }), {
  minItems: 1,
  maxItems: 100,
  description: "spotify:track or spotify:episode uris to append (1-100)",
});
const PLAYBACK_ACTION = oneOf(["play", "pause", "next", "previous", "shuffle", "repeat", "volume", "seek"], {
  description: "Playback action; shuffle needs shuffle, repeat needs repeat, volume needs volume_percent, seek needs position_ms",
});
const SHUFFLE = opt(bool({ description: "Shuffle state for action=shuffle" }));
const REPEAT = opt(oneOf(["off", "context", "track"], { description: "Repeat mode for action=repeat" }));
const VOLUME_PERCENT = opt(int({ minimum: 0, maximum: 100, description: "Volume percent for action=volume" }));
const POSITION_MS = opt(int({ minimum: 0, maximum: 3_600_000, description: "Seek position in milliseconds for action=seek" }));

type ToolApi = {
  readonly conversationId: number;
  readonly callId?: string;
};

function binding(ownerId: string, tool: string, api: ToolApi) {
  return {
    connectionId: "",
    tool,
    requestId: api.callId ?? String(api.conversationId),
    ownerId,
  };
}

function failure(error: unknown): ToolExecutionResult {
  const code = connectorCode(error);
  const message = error instanceof ConnectorError ? error.message : safeConnectorMessage(code);
  return toolFailure("Connector operation failed", code, message);
}

const success = (value: unknown, details: ToolDetails) => toolJson(value, details);

type ToolBinding = ReturnType<typeof binding>;
type ToolDetails = Record<string, string | number | boolean | null>;

/**
 * One connector tool: `run` is the service call, `details` the result's audit fields. Arguments are
 * validated by `parameters`, then passed through snake_case → camelCase onto the service input —
 * absent optional arguments never reach the service at all.
 */
type ConnectorToolSpec<R> = {
  readonly name: string;
  readonly description: string;
  readonly parameters: object;
  readonly replay?: "safe" | "unsafe";
  readonly run: (service: ConnectorService, input: never, binding: ToolBinding) => Promise<R>;
  readonly details: (result: R) => ToolDetails;
};

/**
 * A spec kept in the table: the input type is erased (arguments arrive untyped until `parameters`
 * validates them) and the result widens to `unknown` for the shared `success` envelope.
 */
type StoredSpec = Omit<ConnectorToolSpec<never>, "run" | "details"> & {
  readonly run: (service: ConnectorService, input: never, binding: ToolBinding) => Promise<unknown>;
  readonly details: (result: never) => ToolDetails;
};

function connectorTool(
  spec: StoredSpec,
  service: ConnectorService,
  ownerId: string,
): ToolRegistration {
  return defineTool({
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    replay: spec.replay ?? "safe",
    execute: async (args, api) => {
      try {
        const result = await spec.run(service, inputOf(args) as never, binding(ownerId, spec.name, api));
        return success(result, spec.details(result as never));
      } catch (error) {
        return failure(error);
      }
    },
  });
}

function inputOf(args: unknown): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    if (value !== undefined) input[key.replace(/_([a-z0-9])/g, (_match, char: string) => char.toUpperCase())] = value;
  }
  return input;
}

function spec<R>(tool: ConnectorToolSpec<R>): ConnectorToolSpec<R> {
  return tool;
}

const COUNT = (result: readonly unknown[]): ToolDetails => ({ count: result.length });
const ID_TRUNCATED = (result: { readonly id: string; readonly truncated: boolean }): ToolDetails => ({
  id: result.id,
  truncated: result.truncated,
});

/**
 * What the model is told about connectors before every request. Rendered per request (not once at
 * startup), so an OAuth completion, disconnect or error is visible on the next turn. It contains
 * only metadata the service already exposes: slug, provider, status, account label and tool names.
 */
export function connectorStatusText(service: ConnectorService): string {
  let view: ReturnType<ConnectorService["list"]>;
  try {
    view = service.list();
  } catch {
    return "连接器状态暂不可用。";
  }
  if (view.connections.length === 0) return "暂无已授权连接。";
  const toolsByProvider = new Map(view.definitions.map((definition) => [definition.provider, definition.tools]));
  let hasActiveTools = false;
  const lines = view.connections.map((connection) => {
    const head = `${connection.slug} (${connection.provider}, ${connection.status}`
      + `${connection.accountLabel === null ? "" : `, ${connection.accountLabel}`})`;
    if (connection.status !== "connected") return `- ${head}：工具暂不可用，需要在客户端重新授权`;
    const tools = toolsByProvider.get(connection.provider) ?? [];
    if (tools.length === 0) return `- ${head}：已连接（无内置工具）`;
    hasActiveTools = true;
    return `- ${head}：可用工具 ${tools.join(", ")}`;
  });
  return [
    "已授权连接：",
    ...lines,
    ...(hasActiveTools ? ["提示：连接器工具按需加载，调用前请先用 tool_search 搜索目标工具名。"] : []),
  ].join("\n");
}

const TOOL_SPECS: readonly StoredSpec[] = [
  spec({
    name: "connector_github_list_repositories",
    description: "List public GitHub repositories visible to the connected account, most recently updated first. Read-only.",
    parameters: obj({ connection: CONNECTION, per_page: PER_PAGE }),
    run: (service, input, binding) => service.listRepositories(input, binding),
    details: COUNT,
  }),
  spec({
    name: "connector_github_list_issues",
    description: "List issues (and pull requests) in one GitHub repository. Read-only; state is open, closed or all.",
    parameters: obj({
      connection: CONNECTION,
      repo: REPO,
      state: opt(str({ maxLength: 6, description: "open (default), closed or all" })),
      per_page: PER_PAGE,
    }),
    run: (service, input, binding) => service.listIssues(input, binding),
    details: COUNT,
  }),
  spec({
    name: "connector_github_get_issue",
    description: "Read one GitHub issue or pull request, including a bounded body. Read-only.",
    parameters: obj({
      connection: CONNECTION,
      repo: REPO,
      number: int({ minimum: 1, maximum: 1_000_000_000 }),
    }),
    run: (service, input, binding) => service.getIssue(input, binding),
    details: (result) => ({ number: result.number }),
  }),
  spec({
    name: "connector_gmail_search_messages",
    description: "Search Gmail with Gmail query syntax (for example 'from:alice newer_than:7d') and return bounded message metadata. Read-only.",
    parameters: obj({
      connection: CONNECTION,
      query: opt(str({ maxLength: 512, description: "Gmail search query; empty lists recent messages" })),
      max_results: opt(int({ minimum: 1, maximum: 10, description: "Maximum messages (1-10, default 5)" })),
    }),
    run: (service, input, binding) => service.searchMessages(input, binding),
    details: COUNT,
  }),
  spec({
    name: "connector_gmail_get_message",
    description: "Read one Gmail message by id from a previous search, including subject, headers and bounded plain text. Read-only.",
    parameters: obj({
      connection: CONNECTION,
      id: str({ minLength: 1, maxLength: 128, description: "Gmail message id returned by search" }),
    }),
    run: (service, input, binding) => service.getMessage(input, binding),
    details: ID_TRUNCATED,
  }),
  spec({
    name: "connector_outlook_list_messages",
    description: "List the most recent Outlook inbox messages, newest first, with bounded metadata. Read-only.",
    parameters: obj({ connection: CONNECTION, max_results: MESSAGE_LIMIT }),
    run: (service, input, binding) => service.listOutlookMessages(input, binding),
    details: COUNT,
  }),
  spec({
    name: "connector_outlook_search_messages",
    description: "Search the connected Outlook mailbox and return bounded message metadata. Read-only.",
    parameters: obj({ connection: CONNECTION, query: SEARCH_TEXT, max_results: MESSAGE_LIMIT }),
    run: (service, input, binding) => service.searchOutlookMessages(input, binding),
    details: COUNT,
  }),
  spec({
    name: "connector_outlook_get_message",
    description: "Read one Outlook message by id from a previous search, including a bounded plain-text body. Read-only.",
    parameters: obj({ connection: CONNECTION, id: MESSAGE_ID }),
    run: (service, input, binding) => service.getOutlookMessage(input, binding),
    details: ID_TRUNCATED,
  }),
  spec({
    name: "connector_linear_list_issues",
    description: "List Linear issues, optionally filtered by team key and state name, most recently updated first. Read-only.",
    parameters: obj({
      connection: CONNECTION,
      team: opt(str({ maxLength: 64, description: "Optional Linear team key, for example ENG" })),
      state: opt(str({ maxLength: 64, description: "Optional state name, for example 'In Progress'" })),
      max_results: ISSUE_LIMIT,
    }),
    run: (service, input, binding) => service.listLinearIssues(input, binding),
    details: COUNT,
  }),
  spec({
    name: "connector_linear_search_issues",
    description: "Search Linear issues by keyword in title or description and return bounded metadata. Read-only.",
    parameters: obj({ connection: CONNECTION, query: SEARCH_TEXT, max_results: ISSUE_LIMIT }),
    run: (service, input, binding) => service.searchLinearIssues(input, binding),
    details: COUNT,
  }),
  spec({
    name: "connector_linear_get_issue",
    description: "Read one Linear issue by identifier (for example ENG-123), including a bounded description. Read-only.",
    parameters: obj({ connection: CONNECTION, identifier: LINEAR_IDENTIFIER }),
    run: (service, input, binding) => service.getLinearIssue(input, binding),
    details: (result) => ({ identifier: result.identifier, truncated: result.truncated }),
  }),
  spec({
    name: "connector_notion_search",
    description: "Search Notion pages and databases visible to the integration and return bounded metadata. Read-only.",
    parameters: obj({ connection: CONNECTION, query: SEARCH_TEXT, max_results: ISSUE_LIMIT }),
    run: (service, input, binding) => service.searchNotion(input, binding),
    details: COUNT,
  }),
  spec({
    name: "connector_notion_get_page",
    description: "Read one Notion page and the plain text of its blocks, bounded. Read-only.",
    parameters: obj({ connection: CONNECTION, page_id: NOTION_PAGE_ID }),
    run: (service, input, binding) => service.getNotionPage(input, binding),
    details: ID_TRUNCATED,
  }),
  spec({
    name: "connector_google_calendar_list_events",
    description: "List events from the primary Google Calendar in a time window starting now (default 7 days). Read-only.",
    parameters: obj({ connection: CONNECTION, days: DAYS, max_results: ISSUE_LIMIT }),
    run: (service, input, binding) => service.listCalendarEvents(input, binding),
    details: COUNT,
  }),
  spec({
    name: "connector_google_calendar_get_event",
    description: "Read one Google Calendar event by id, including a bounded description and attendees. Read-only.",
    parameters: obj({ connection: CONNECTION, event_id: CALENDAR_EVENT_ID }),
    run: (service, input, binding) => service.getCalendarEvent(input, binding),
    details: ID_TRUNCATED,
  }),
  spec({
    name: "connector_google_drive_search_files",
    description: "Search Google Drive files by name or content and return bounded metadata. Read-only.",
    parameters: obj({ connection: CONNECTION, query: SEARCH_TEXT, max_results: ISSUE_LIMIT }),
    run: (service, input, binding) => service.searchDriveFiles(input, binding),
    details: COUNT,
  }),
  spec({
    name: "connector_google_drive_get_file",
    description: "Read one Google Drive file: a Google Doc as bounded plain text, anything else as metadata only. Never returns binary. Read-only.",
    parameters: obj({ connection: CONNECTION, file_id: DRIVE_FILE_ID }),
    run: (service, input, binding) => service.getDriveFile(input, binding),
    details: ID_TRUNCATED,
  }),
  spec({
    name: "connector_github_create_issue",
    description: "Create an issue in a GitHub repository. Writes to the repository; returns only the new issue number, title, state and link.",
    parameters: obj({ connection: CONNECTION, repo: REPO, title: TITLE, body: opt(PLAIN_BODY) }),
    replay: "unsafe",
    run: (service, input, binding) => service.createIssue(input, binding),
    details: (result) => ({ number: result.number, state: result.state }),
  }),
  spec({
    name: "connector_github_comment_issue",
    description: "Post a comment on a GitHub issue or pull request. Writes to the repository; returns the new comment id and link.",
    parameters: obj({
      connection: CONNECTION,
      repo: REPO,
      number: ISSUE_NUMBER,
      body: str({ minLength: 1, maxLength: 20_000, description: "Comment text" }),
    }),
    replay: "unsafe",
    run: (service, input, binding) => service.commentIssue(input, binding),
    details: (result) => ({ id: result.id, issueNumber: result.issueNumber }),
  }),
  spec({
    name: "connector_github_update_issue",
    description: "Close or reopen a GitHub issue and/or replace its labels. Writes to the repository; at least one of state or labels is required.",
    parameters: obj({
      connection: CONNECTION,
      repo: REPO,
      number: ISSUE_NUMBER,
      state: opt(oneOf(["open", "closed"], { description: "New issue state" })),
      labels: opt(LABELS),
    }),
    replay: "unsafe",
    run: (service, input, binding) => service.updateIssue(input, binding),
    details: (result) => ({ number: result.number, state: result.state }),
  }),
  spec({
    name: "connector_gmail_send_message",
    description: "Send a plain-text email from the connected Gmail account. This sends real mail; returns only the new message id.",
    parameters: obj({ connection: CONNECTION, to: EMAIL_TEXT, subject: SUBJECT, body: PLAIN_BODY }),
    replay: "unsafe",
    run: (service, input, binding) => service.sendGmailMessage(input, binding),
    details: (result) => ({ id: result.id }),
  }),
  spec({
    name: "connector_gmail_create_draft",
    description: "Save a plain-text email as a Gmail draft without sending it. Returns the new draft id and message id.",
    parameters: obj({ connection: CONNECTION, to: EMAIL_TEXT, subject: SUBJECT, body: PLAIN_BODY }),
    replay: "unsafe",
    run: (service, input, binding) => service.createGmailDraft(input, binding),
    details: (result) => ({ draftId: result.draftId }),
  }),
  spec({
    name: "connector_gmail_modify_labels",
    description: "Archive, mark read and/or add one label to a Gmail message. It never deletes, trashes or spams a message. At least one change is required.",
    parameters: obj({
      connection: CONNECTION,
      id: str({ minLength: 1, maxLength: 128, description: "Gmail message id returned by search" }),
      archive: opt(bool({ description: "Remove the message from the inbox" })),
      mark_read: opt(bool({ description: "Mark the message as read" })),
      add_label: opt(str({ minLength: 1, maxLength: 100, description: "Label name to add; it must already exist" })),
    }),
    replay: "unsafe",
    run: (service, input, binding) => service.modifyGmailLabels(input, binding),
    details: (result) => ({ id: result.id, added: result.added.length, removed: result.removed.length }),
  }),
  spec({
    name: "connector_outlook_send_message",
    description: "Send a plain-text email from the connected Outlook mailbox. This sends real mail.",
    parameters: obj({ connection: CONNECTION, to: EMAIL_TEXT, subject: SUBJECT, body: PLAIN_BODY }),
    replay: "unsafe",
    run: (service, input, binding) => service.sendOutlookMessage(input, binding),
    details: (result) => ({ sent: result.sent }),
  }),
  spec({
    name: "connector_outlook_reply_message",
    description: "Reply to an existing Outlook message, keeping the thread. This sends real mail.",
    parameters: obj({
      connection: CONNECTION,
      id: MESSAGE_ID,
      comment: str({ minLength: 1, maxLength: 20_000, description: "Reply text" }),
    }),
    replay: "unsafe",
    run: (service, input, binding) => service.replyOutlookMessage(input, binding),
    details: (result) => ({ replied: result.replied, inReplyTo: result.inReplyTo }),
  }),
  spec({
    name: "connector_outlook_update_message",
    description: "Mark an Outlook message read/unread and/or move it to a standard folder (inbox, archive, drafts, sentitems, junkemail). It cannot delete a message. At least one change is required.",
    parameters: obj({
      connection: CONNECTION,
      id: MESSAGE_ID,
      is_read: opt(bool({ description: "New read state" })),
      move_to: opt(oneOf(["inbox", "archive", "drafts", "sentitems", "junkemail"], {
        description: "Destination folder",
      })),
    }),
    replay: "unsafe",
    run: (service, input, binding) => service.updateOutlookMessage(input, binding),
    details: (result) => ({
      id: result.id,
      ...(result.isRead === undefined ? {} : { isRead: result.isRead }),
      ...(result.movedTo === undefined ? {} : { movedTo: result.movedTo }),
    }),
  }),
  spec({
    name: "connector_linear_create_issue",
    description: "Create a Linear issue in a team (by team key). Writes to Linear; returns the new issue identifier and link.",
    parameters: obj({
      connection: CONNECTION,
      team: str({ minLength: 1, maxLength: 20, description: "Linear team key, for example ENG" }),
      title: TITLE,
      description: opt(PLAIN_BODY),
    }),
    replay: "unsafe",
    run: (service, input, binding) => service.createLinearIssue(input, binding),
    details: (result) => ({ identifier: result.identifier, state: result.state }),
  }),
  spec({
    name: "connector_linear_update_issue",
    description: "Change a Linear issue's state, title or assignee (by email). At least one field is required; values are resolved to workspace ids server-side.",
    parameters: obj({
      connection: CONNECTION,
      identifier: LINEAR_IDENTIFIER,
      state: opt(str({ minLength: 1, maxLength: 64, description: "State name, for example 'In Progress'" })),
      title: opt(TITLE),
      assignee: opt(str({ minLength: 3, maxLength: 320, description: "Assignee email address" })),
    }),
    replay: "unsafe",
    run: (service, input, binding) => service.updateLinearIssue(input, binding),
    details: (result) => ({ identifier: result.identifier, state: result.state }),
  }),
  spec({
    name: "connector_linear_comment_issue",
    description: "Post a comment on a Linear issue. Writes to Linear; returns the new comment id.",
    parameters: obj({
      connection: CONNECTION,
      identifier: LINEAR_IDENTIFIER,
      body: str({ minLength: 1, maxLength: 20_000, description: "Comment text" }),
    }),
    replay: "unsafe",
    run: (service, input, binding) => service.commentLinearIssue(input, binding),
    details: (result) => ({ id: result.id, identifier: result.identifier }),
  }),
  spec({
    name: "connector_notion_create_page",
    description: "Create a Notion page under a page or database and optionally add plain-text paragraphs. The parent must be shared with the integration and the integration must allow inserting content.",
    parameters: obj({
      connection: CONNECTION,
      parent_id: str({
        minLength: 32,
        maxLength: 36,
        description: "Parent page or database id returned by search",
      }),
      title: TITLE,
      content: opt(PLAIN_BODY),
    }),
    replay: "unsafe",
    run: (service, input, binding) => service.createNotionPage(input, binding),
    details: (result) => ({ id: result.id, title: result.title }),
  }),
  spec({
    name: "connector_notion_append_blocks",
    description: "Append plain-text paragraphs to an existing Notion page. The integration must allow updating content.",
    parameters: obj({ connection: CONNECTION, page_id: NOTION_PAGE_ID, content: NOTION_CONTENT }),
    replay: "unsafe",
    run: (service, input, binding) => service.appendNotionBlocks(input, binding),
    details: (result) => ({ pageId: result.pageId, blocksAdded: result.blocksAdded }),
  }),
  spec({
    name: "connector_google_calendar_create_event",
    description: "Create an event on the primary Google Calendar. Times must be unambiguous: either an offset in start/end or a time_zone. No attendees are invited.",
    parameters: obj({
      connection: CONNECTION,
      summary: str({ minLength: 1, maxLength: 256, description: "Event title" }),
      start: EVENT_TIME,
      end: EVENT_TIME,
      time_zone: TIME_ZONE,
      description: opt(PLAIN_BODY),
      location: opt(str({ maxLength: 500, description: "Location text" })),
    }),
    replay: "unsafe",
    run: (service, input, binding) => service.createCalendarEvent(input, binding),
    details: (result) => ({ id: result.id, start: result.start, end: result.end }),
  }),
  spec({
    name: "connector_google_calendar_update_event",
    description: "Update a Google Calendar event's title, description, location or times. Start and end must be given together. At least one field is required.",
    parameters: obj({
      connection: CONNECTION,
      event_id: CALENDAR_EVENT_ID,
      summary: opt(str({ minLength: 1, maxLength: 256, description: "New event title" })),
      description: opt(PLAIN_BODY),
      location: opt(str({ maxLength: 500, description: "Location text" })),
      start: opt(EVENT_TIME),
      end: opt(EVENT_TIME),
      time_zone: TIME_ZONE,
    }),
    replay: "unsafe",
    run: (service, input, binding) => service.updateCalendarEvent(input, binding),
    details: (result) => ({ id: result.id, start: result.start, end: result.end }),
  }),
  spec({
    name: "connector_google_drive_create_file",
    description: "Create a plain-text file in Google Drive. Only text is supported; returns the new file id and link.",
    parameters: obj({ connection: CONNECTION, name: DRIVE_NAME, content: DRIVE_CONTENT }),
    replay: "unsafe",
    run: (service, input, binding) => service.createDriveFile(input, binding),
    details: (result) => ({ id: result.id, name: result.name }),
  }),
  spec({
    name: "connector_google_drive_update_file",
    description: "Rename and/or replace the text content of a file Aster created or opened in Google Drive. Google Docs and other binary files cannot be updated here.",
    parameters: obj({
      connection: CONNECTION,
      file_id: DRIVE_FILE_ID,
      name: opt(DRIVE_NAME),
      content: opt(DRIVE_CONTENT),
    }),
    replay: "unsafe",
    run: (service, input, binding) => service.updateDriveFile(input, binding),
    details: (result) => ({ id: result.id, name: result.name }),
  }),
  spec({
    name: "connector_feishu_list_chats",
    description: "List Feishu chats (groups and conversations) visible to the connected account. Read-only.",
    parameters: obj({ connection: CONNECTION, page_size: PER_PAGE }),
    run: (service, input, binding) => service.listFeishuChats(input, binding),
    details: COUNT,
  }),
  spec({
    name: "connector_feishu_get_messages",
    description: "Read the latest messages of one Feishu chat, newest first. Read-only.",
    parameters: obj({ connection: CONNECTION, chat_id: FEISHU_CHAT_ID, page_size: opt(int({ minimum: 1, maximum: 50, description: "Maximum messages (1-50, default 10)" })) }),
    run: (service, input, binding) => service.getFeishuMessages(input, binding),
    details: COUNT,
  }),
  spec({
    name: "connector_feishu_send_message",
    description: "Send a plain-text message to a Feishu chat. Writes to the connected account.",
    parameters: obj({ connection: CONNECTION, chat_id: FEISHU_CHAT_ID, text: CHAT_TEXT }),
    replay: "unsafe",
    run: (service, input, binding) => service.sendFeishuMessage(input, binding),
    details: (result) => ({ id: result.id }),
  }),
  spec({
    name: "connector_feishu_update_message",
    description: "Edit the text of a Feishu message the account sent. Writes to the connected account.",
    parameters: obj({ connection: CONNECTION, message_id: FEISHU_MESSAGE_ID, text: CHAT_TEXT }),
    replay: "unsafe",
    run: (service, input, binding) => service.updateFeishuMessage(input, binding),
    details: (result) => ({ id: result.id }),
  }),
  spec({
    name: "connector_feishu_read_doc",
    description: "Read the plain-text content of a Feishu document (docx). Read-only; long documents are clipped.",
    parameters: obj({ connection: CONNECTION, document_id: FEISHU_DOC_ID }),
    run: (service, input, binding) => service.readFeishuDoc(input, binding),
    details: (result) => ({ id: result.documentId, truncated: result.truncated }),
  }),
  spec({
    name: "connector_feishu_create_doc",
    description: "Create a Feishu document (docx) with a title. Writes to the connected account.",
    parameters: obj({ connection: CONNECTION, title: TITLE }),
    replay: "unsafe",
    run: (service, input, binding) => service.createFeishuDoc(input, binding),
    details: (result) => ({ id: result.documentId }),
  }),
  spec({
    name: "connector_feishu_update_doc",
    description: "Append one paragraph of text to a Feishu document. Writes to the connected account.",
    parameters: obj({ connection: CONNECTION, document_id: FEISHU_DOC_ID, text: CHAT_TEXT }),
    replay: "unsafe",
    run: (service, input, binding) => service.updateFeishuDoc(input, binding),
    details: (result) => ({ id: result.documentId }),
  }),
  spec({
    name: "connector_feishu_list_events",
    description: "List events on the primary Feishu calendar. Read-only.",
    parameters: obj({ connection: CONNECTION, page_size: PER_PAGE }),
    run: (service, input, binding) => service.listFeishuEvents(input, binding),
    details: COUNT,
  }),
  spec({
    name: "connector_feishu_create_event",
    description: "Create an event on the primary Feishu calendar with unix-second start/end. Writes to the connected account.",
    parameters: obj({
      connection: CONNECTION,
      summary: str({ minLength: 1, maxLength: 256, description: "Event title" }),
      start_ts: FEISHU_TS,
      end_ts: FEISHU_TS,
      description: opt(str({ maxLength: 4_000, description: "Event description" })),
    }),
    replay: "unsafe",
    run: (service, input, binding) => service.createFeishuEvent(input, binding),
    details: (result) => ({ id: result.id }),
  }),
  spec({
    name: "connector_feishu_update_event",
    description: "Update the title and/or description of a Feishu calendar event. Writes to the connected account.",
    parameters: obj({
      connection: CONNECTION,
      event_id: FEISHU_EVENT_ID,
      summary: opt(str({ minLength: 1, maxLength: 256, description: "New event title" })),
      description: opt(str({ maxLength: 4_000, description: "New description" })),
    }),
    replay: "unsafe",
    run: (service, input, binding) => service.updateFeishuEvent(input, binding),
    details: (result) => ({ id: result.id }),
  }),
  spec({
    name: "connector_slack_list_channels",
    description: "List Slack channels and conversations visible to the connected user token. Read-only.",
    parameters: obj({ connection: CONNECTION, limit: opt(int({ minimum: 1, maximum: 200, description: "Maximum channels (1-200, default 50)" })) }),
    run: (service, input, binding) => service.listSlackChannels(input, binding),
    details: COUNT,
  }),
  spec({
    name: "connector_slack_get_messages",
    description: "Read the history of one Slack channel, newest first. Read-only.",
    parameters: obj({ connection: CONNECTION, channel: SLACK_CHANNEL, limit: opt(int({ minimum: 1, maximum: 100, description: "Maximum messages (1-100, default 10)" })) }),
    run: (service, input, binding) => service.getSlackMessages(input, binding),
    details: COUNT,
  }),
  spec({
    name: "connector_slack_send_message",
    description: "Post a message to a Slack channel. Writes to the connected account.",
    parameters: obj({ connection: CONNECTION, channel: SLACK_CHANNEL, text: CHAT_TEXT }),
    replay: "unsafe",
    run: (service, input, binding) => service.sendSlackMessage(input, binding),
    details: (result) => ({ ts: result.ts }),
  }),
  spec({
    name: "connector_slack_update_message",
    description: "Edit a Slack message by its timestamp. Writes to the connected account.",
    parameters: obj({ connection: CONNECTION, channel: SLACK_CHANNEL, ts: SLACK_TS, text: CHAT_TEXT }),
    replay: "unsafe",
    run: (service, input, binding) => service.updateSlackMessage(input, binding),
    details: (result) => ({ ts: result.ts }),
  }),
  spec({
    name: "connector_slack_delete_message",
    description: "Delete a Slack message by its timestamp. Writes to the connected account.",
    parameters: obj({ connection: CONNECTION, channel: SLACK_CHANNEL, ts: SLACK_TS }),
    replay: "unsafe",
    run: (service, input, binding) => service.deleteSlackMessage(input, binding),
    details: () => ({ deleted: true }),
  }),
  spec({
    name: "connector_discord_list_guilds",
    description: "List Discord guilds (servers) the connected account belongs to. Read-only.",
    parameters: obj({ connection: CONNECTION }),
    run: (service, input, binding) => service.listDiscordGuilds(input, binding),
    details: COUNT,
  }),
  spec({
    name: "connector_discord_list_channels",
    description: "List channels of one Discord guild, or the account's DM channels when guild_id is omitted. Read-only.",
    parameters: obj({ connection: CONNECTION, guild_id: opt(SNOWFLAKE) }),
    run: (service, input, binding) => service.listDiscordChannels(input, binding),
    details: COUNT,
  }),
  spec({
    name: "connector_discord_get_messages",
    description: "Read the latest messages of one Discord channel, newest first. Read-only.",
    parameters: obj({ connection: CONNECTION, channel_id: SNOWFLAKE, limit: opt(int({ minimum: 1, maximum: 50, description: "Maximum messages (1-50, default 10)" })) }),
    run: (service, input, binding) => service.getDiscordMessages(input, binding),
    details: COUNT,
  }),
  spec({
    name: "connector_discord_send_message",
    description: "Post a message to a Discord channel. Writes to the connected account.",
    parameters: obj({ connection: CONNECTION, channel_id: SNOWFLAKE, content: DISCORD_CONTENT }),
    replay: "unsafe",
    run: (service, input, binding) => service.sendDiscordMessage(input, binding),
    details: (result) => ({ id: result.id }),
  }),
  spec({
    name: "connector_discord_update_message",
    description: "Edit a Discord message the account sent. Writes to the connected account.",
    parameters: obj({ connection: CONNECTION, channel_id: SNOWFLAKE, message_id: SNOWFLAKE, content: DISCORD_CONTENT }),
    replay: "unsafe",
    run: (service, input, binding) => service.updateDiscordMessage(input, binding),
    details: (result) => ({ id: result.id }),
  }),
  spec({
    name: "connector_discord_delete_message",
    description: "Delete a Discord message. Writes to the connected account.",
    parameters: obj({ connection: CONNECTION, channel_id: SNOWFLAKE, message_id: SNOWFLAKE }),
    replay: "unsafe",
    run: (service, input, binding) => service.deleteDiscordMessage(input, binding),
    details: () => ({ deleted: true }),
  }),
  spec({
    name: "connector_spotify_search",
    description: "Search Spotify tracks (default), artists, albums or playlists by keywords. Read-only.",
    parameters: obj({ connection: CONNECTION, query: SPOTIFY_QUERY, type: SPOTIFY_TYPE, limit: opt(int({ minimum: 1, maximum: 50, description: "Maximum results (1-50, default 10)" })) }),
    run: (service, input, binding) => service.searchSpotify(input, binding),
    details: COUNT,
  }),
  spec({
    name: "connector_spotify_get_playback",
    description: "Read the current Spotify playback state: device, track, shuffle/repeat and progress. Read-only.",
    parameters: obj({ connection: CONNECTION }),
    run: (service, input, binding) => service.getSpotifyPlayback(input, binding),
    details: (result) => ({ playing: result.playing }),
  }),
  spec({
    name: "connector_spotify_control_playback",
    description: "Control Spotify playback: play, pause, next, previous, shuffle, repeat, volume or seek. Changes playback on the account's active device.",
    parameters: obj({
      connection: CONNECTION,
      action: PLAYBACK_ACTION,
      shuffle: SHUFFLE,
      repeat: REPEAT,
      volume_percent: VOLUME_PERCENT,
      position_ms: POSITION_MS,
    }),
    replay: "unsafe",
    run: (service, input, binding) => service.controlSpotifyPlayback(input, binding),
    details: (result) => ({ applied: result.applied }),
  }),
  spec({
    name: "connector_spotify_list_playlists",
    description: "List the connected account's Spotify playlists. Read-only.",
    parameters: obj({ connection: CONNECTION, limit: PER_PAGE }),
    run: (service, input, binding) => service.listSpotifyPlaylists(input, binding),
    details: COUNT,
  }),
  spec({
    name: "connector_spotify_create_playlist",
    description: "Create a Spotify playlist on the connected account. Writes to the account's library.",
    parameters: obj({
      connection: CONNECTION,
      name: str({ minLength: 1, maxLength: 256, description: "Playlist name" }),
      description: opt(str({ maxLength: 4_000, description: "Playlist description" })),
      is_public: opt(bool({ description: "Make the playlist public" })),
    }),
    replay: "unsafe",
    run: (service, input, binding) => service.createSpotifyPlaylist(input, binding),
    details: (result) => ({ id: result.id }),
  }),
  spec({
    name: "connector_spotify_update_playlist",
    description: "Edit a Spotify playlist's name/description/visibility and/or append tracks by uri. Writes to the account's library.",
    parameters: obj({
      connection: CONNECTION,
      playlist_id: SPOTIFY_ID,
      name: opt(str({ minLength: 1, maxLength: 256, description: "New playlist name" })),
      description: opt(str({ maxLength: 4_000, description: "New description" })),
      is_public: opt(bool({ description: "New visibility" })),
      add_uris: opt(SPOTIFY_URIS),
    }),
    replay: "unsafe",
    run: (service, input, binding) => service.updateSpotifyPlaylist(input, binding),
    details: (result) => ({ id: result.id, added: result.added }),
  }),
];

/**
 * Model-facing connector tools. Credentials never appear in arguments, results, details or errors:
 * every call resolves a connection by owner-scoped slug and the service injects the token upstream.
 */
export function createConnectorExtension(service: ConnectorService, ownerId: string): Extension {
  const list = defineTool({
    name: "connector_list",
    description: "List server-side connector definitions and this owner's connections with their authorization status. Never returns credentials.",
    parameters: obj({}),
    replay: "safe",
    execute: async () => {
      try {
        const { definitions, connections } = service.list();
        const lines = [
          "Providers:",
          ...definitions.map((definition) =>
            `- ${definition.provider}: ${definition.displayName}${definition.tools.length === 0 ? "" : ` (${definition.tools.join(", ")})`}`),
          "Connections:",
          ...(connections.length === 0
            ? ["- none"]
            : connections.map((connection) =>
              `- ${connection.slug}: ${connection.provider} | ${connection.status}`
              + `${connection.accountLabel === null ? "" : ` | ${connection.accountLabel}`}`)),
        ];
        return {
          output: [{ type: "text" as const, text: lines.join("\n") }],
          details: { connections: connections.length, providers: definitions.length },
        };
      } catch (error) {
        return failure(error);
      }
    },
  });

  return defineExtension({
    name: "connectors",
    tools: [
      governed(list),
      ...TOOL_SPECS.map((tool) => governed(connectorTool(tool, service, ownerId))),
    ],
    // Refreshed before every model request by the harness, so a status change needs no restart.
    sections: [{
      key: "connectors",
      render: () => connectorStatusText(service),
    }],
  });
}
