import { mkdir } from "node:fs/promises";
import type { McpStdioServerConfig } from "../mcp-config.js";
import type { ConnectorsConfig } from "../config.js";
import type { EventHub } from "../http/events.js";
import { CredentialBroker, type CredentialBinding } from "./broker.js";
import { DiscordClient } from "./discord.js";
import { ConnectorError, connectorCode } from "./errors.js";
import { FeishuClient } from "./feishu.js";
import { GmailClient } from "./gmail.js";
import { GithubClient } from "./github.js";
import { GoogleCalendarClient } from "./google-calendar.js";
import { GoogleDriveClient } from "./google-drive.js";
import { LinearClient } from "./linear.js";
import { NotionClient } from "./notion.js";
import type { ConnectorOAuth } from "./oauth.js";
import { parseOAuthAppInput, type OAuthAppWriter } from "./oauth-apps.js";
import { OutlookClient } from "./outlook.js";
import { SlackClient } from "./slack.js";
import { SpotifyClient } from "./spotify.js";
import { stdioWorkingDirectory, validateStdioConnector } from "./stdio.js";
import {
  isOAuthProvider,
  type ConnectorConnection,
  type ConnectorDefinition,
  type ConnectorStore,
  type OAuthProvider,
} from "./store.js";
import type { TokenVault } from "./vault.js";

export type ConnectorServiceOptions = {
  readonly store: ConnectorStore;
  readonly oauth: ConnectorOAuth;
  readonly vault: TokenVault;
  readonly config: ConnectorsConfig;
  readonly ownerId: string;
  readonly dataDir: string;
  readonly hub?: EventHub;
  /** Server-side OAuth app storage; enables the oauth-config endpoints. */
  readonly apps?: OAuthAppWriter;
  readonly fetch?: typeof fetch;
  readonly log?: (line: string) => void;
  readonly now?: () => Date;
};

export type ConnectorList = {
  readonly definitions: readonly ConnectorDefinition[];
  readonly connections: readonly ConnectorConnection[];
};

/** Masked OAuth-app view for the oauth-config endpoints; the secret itself never leaves the service. */
export type OAuthConfigView = {
  readonly provider: OAuthProvider;
  readonly configured: boolean;
  readonly source: "stored" | "env" | "none";
  readonly clientId: string | null;
  readonly hasClientSecret: boolean;
  readonly callbackUrl: string;
};

/**
 * Application-level connector operations. HTTP routes and model tools share it, so a connection
 * created by one client is immediately visible to every other client and to the tool surface.
 */
export class ConnectorService {
  readonly #store: ConnectorStore;
  readonly #oauth: ConnectorOAuth;
  readonly #vault: TokenVault;
  readonly #config: ConnectorsConfig;
  readonly #ownerId: string;
  readonly #dataDir: string;
  readonly #hub: EventHub | undefined;
  readonly #broker = new CredentialBroker();
  readonly #github: GithubClient;
  readonly #gmail: GmailClient;
  readonly #outlook: OutlookClient;
  readonly #linear: LinearClient;
  readonly #notion: NotionClient;
  readonly #calendar: GoogleCalendarClient;
  readonly #drive: GoogleDriveClient;
  readonly #feishu: FeishuClient;
  readonly #slack: SlackClient;
  readonly #discord: DiscordClient;
  readonly #spotify: SpotifyClient;
  readonly #apps: OAuthAppWriter | undefined;
  readonly #log: (line: string) => void;
  readonly #now: () => Date;

  constructor(options: ConnectorServiceOptions) {
    this.#store = options.store;
    this.#oauth = options.oauth;
    this.#vault = options.vault;
    this.#config = options.config;
    this.#ownerId = options.ownerId;
    this.#dataDir = options.dataDir;
    this.#hub = options.hub;
    this.#apps = options.apps;
    this.#log = options.log ?? ((line) => console.error(line));
    this.#now = options.now ?? (() => new Date());
    const fetchImpl = options.fetch ?? fetch;
    this.#github = new GithubClient({ fetch: fetchImpl, timeoutMs: options.config.httpTimeoutMs });
    this.#gmail = new GmailClient({ fetch: fetchImpl, timeoutMs: options.config.httpTimeoutMs });
    this.#outlook = new OutlookClient({ fetch: fetchImpl, timeoutMs: options.config.httpTimeoutMs });
    this.#linear = new LinearClient({ fetch: fetchImpl, timeoutMs: options.config.httpTimeoutMs });
    this.#notion = new NotionClient({ fetch: fetchImpl, timeoutMs: options.config.httpTimeoutMs });
    this.#calendar = new GoogleCalendarClient({
      fetch: fetchImpl,
      timeoutMs: options.config.httpTimeoutMs,
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    this.#drive = new GoogleDriveClient({ fetch: fetchImpl, timeoutMs: options.config.httpTimeoutMs });
    this.#feishu = new FeishuClient({ fetch: fetchImpl, timeoutMs: options.config.httpTimeoutMs });
    this.#slack = new SlackClient({ fetch: fetchImpl, timeoutMs: options.config.httpTimeoutMs });
    this.#discord = new DiscordClient({ fetch: fetchImpl, timeoutMs: options.config.httpTimeoutMs });
    this.#spotify = new SpotifyClient({ fetch: fetchImpl, timeoutMs: options.config.httpTimeoutMs });
  }

  list(): ConnectorList {
    return { definitions: this.#store.definitions(), connections: this.#store.list(this.#ownerId) };
  }

  create(input: {
    readonly provider: unknown;
    readonly slug: unknown;
    readonly command?: unknown;
    readonly args?: unknown;
  }): { readonly connection: ConnectorConnection; readonly created: boolean } {
    if (typeof input.slug !== "string") {
      throw new ConnectorError("CONNECTOR_INVALID_SLUG", "slug must be 1-48 characters of lowercase letters, digits, '-' or '_'");
    }
    let result: { readonly connection: ConnectorConnection; readonly created: boolean };
    if (input.provider === "mcp_stdio") {
      const command = validateStdioConnector({
        command: input.command,
        args: input.args,
        allowlist: this.#config.stdioAllowlist,
      });
      result = this.#store.createStdio({
        ownerId: this.#ownerId,
        slug: input.slug,
        command: command.command,
        args: command.args,
        cwd: stdioWorkingDirectory(this.#dataDir, input.slug),
      });
    } else if (isOAuthProvider(input.provider)) {
      result = this.#store.create({ ownerId: this.#ownerId, provider: input.provider, slug: input.slug });
    } else {
      throw new ConnectorError("CONNECTOR_INVALID_PROVIDER", "unsupported connector provider");
    }
    if (result.created) this.#changed(result.connection);
    return result;
  }

  /**
   * Stdio connectors for the MCP host. The allowlist is re-checked on every boot, so removing a
   * command disables an existing row instead of trusting what was valid when it was created.
   */
  async stdioServers(): Promise<McpStdioServerConfig[]> {
    const MAX_STDIO_SERVERS = 4;
    const configs = this.#store.stdioConfigs(this.#ownerId);
    if (configs.length > MAX_STDIO_SERVERS) {
      this.#log(`Stdio connectors limited to ${MAX_STDIO_SERVERS}; ${configs.length - MAX_STDIO_SERVERS} not started`);
    }
    const used = new Set<string>();
    const servers: McpStdioServerConfig[] = [];
    for (const config of configs.slice(0, MAX_STDIO_SERVERS)) {
      try {
        const command = validateStdioConnector({
          command: config.command,
          args: config.args,
          allowlist: this.#config.stdioAllowlist,
        });
        const cwd = stdioWorkingDirectory(this.#dataDir, config.slug);
        await mkdir(cwd, { recursive: true, mode: 0o700 });
        let name = `conn_${config.slug}`.slice(0, 24);
        for (let suffix = 2; used.has(name); suffix += 1) {
          name = `conn_${config.slug}`.slice(0, 22) + `_${suffix}`;
        }
        used.add(name);
        servers.push({
          name,
          transport: "stdio",
          command: command.command,
          args: [...command.args],
          cwd,
          env: {},
          inheritEnv: false,
          timeoutMs: 60_000,
          connectTimeoutMs: 10_000,
        });
      } catch (error) {
        this.#log(`Stdio connector ${config.slug} skipped (${connectorCode(error)})`);
      }
    }
    return servers;
  }

  /**
   * Remove the stored credential and mark the connection revoked. The row (and its slug) stays so
   * the same connection can be authorized again; until then tools of that provider refuse to run.
   * Repeating the call is harmless.
   */
  async disconnect(slug: string): Promise<void> {
    const connection = this.#store.get(this.#ownerId, slug);
    if (connection === undefined) throw new ConnectorError("CONNECTOR_NOT_FOUND", "connector was not found");
    // Clear the vault first: if the broker is unreachable, keep the local row connected rather
    // than revoking here while a usable token remains in the broker.
    await this.#vault.remove(connection);
    if (!this.#store.disconnect(connection.id)) {
      throw new ConnectorError("CONNECTOR_NOT_FOUND", "connector was not found");
    }
    this.#changed(this.#store.getById(connection.id) ?? connection);
  }

  async startOAuth(slug: string): Promise<{ readonly url: string }> {
    const connection = this.#store.get(this.#ownerId, slug);
    if (connection === undefined) throw new ConnectorError("CONNECTOR_NOT_FOUND", "connector was not found");
    if (!isOAuthProvider(connection.provider)) {
      throw new ConnectorError("CONNECTOR_INVALID_PROVIDER", "unsupported connector provider");
    }
    const started = await this.#oauth.start(connection);
    this.#store.createOAuthSession({
      state: started.state,
      connectionId: connection.id,
      ownerId: connection.ownerId,
      provider: connection.provider,
      codeVerifier: started.codeVerifier,
      redirectUri: started.redirectUri,
      scopes: connection.scopes,
      expiresAt: new Date(this.#now().getTime() + this.#config.oauthStateTtlMs).toISOString(),
    });
    return { url: started.url };
  }

  async completeOAuth(state: string, code: string): Promise<ConnectorConnection> {
    if (state === "" || code === "" || state.length > 512 || code.length > 4_096) {
      throw stateInvalid();
    }
    const session = this.#store.consumeOAuthSession(state);
    if (session === undefined) throw stateInvalid();
    const connection = this.#store.getById(session.connectionId);
    if (connection === undefined || connection.provider !== session.provider) throw stateInvalid();
    try {
      const result = await this.#oauth.exchange(connection, session, code);
      await this.#vault.save(connection, result.token, {
        accountLabel: result.accountLabel,
        scopes: result.scopes,
      });
      const connected = this.#store.setConnected(connection.id, {
        accountLabel: result.accountLabel,
        scopes: result.scopes,
      });
      this.#changed(connected);
      return connected;
    } catch (error) {
      const codeName = error instanceof ConnectorError ? error.code : connectorCode(error);
      this.#store.setStatus(connection.id, "error", codeName);
      this.#store.audit(connection.id, "oauth.exchange_failed", codeName);
      if (error instanceof ConnectorError) throw error;
      throw new ConnectorError("CONNECTOR_OAUTH_EXCHANGE_FAILED", "OAuth token exchange failed");
    }
  }

  /** The optional app URL for the OAuth success page; undefined means the page stays put. */
  get oauthReturnUrl(): string | undefined {
    return this.#config.oauthReturnUrl;
  }

  /** Masked view of one provider's OAuth app: sources and flags only, never the secret. */
  async oauthConfig(provider: unknown): Promise<OAuthConfigView> {
    if (!isOAuthProvider(provider)) {
      throw new ConnectorError("CONNECTOR_INVALID_PROVIDER", "unsupported connector provider");
    }
    return this.#oauth.appConfig(provider);
  }

  /** Store a provider's OAuth app credentials; they then win over the provisioned secret files. */
  async setOAuthConfig(provider: unknown, body: unknown): Promise<OAuthConfigView> {
    if (!isOAuthProvider(provider)) {
      throw new ConnectorError("CONNECTOR_INVALID_PROVIDER", "unsupported connector provider");
    }
    if (this.#apps === undefined) {
      throw new ConnectorError("CONNECTOR_OAUTH_DISABLED", "oauth app storage is not available");
    }
    await this.#apps.put(provider, parseOAuthAppInput(body));
    return this.#oauth.appConfig(provider);
  }

  /**
   * Finish an authorization from a pasted callback URL (or raw code/state): the session lookup and
   * token exchange are identical to the redirect callback route.
   */
  async completeOAuthUrl(provider: unknown, body: unknown): Promise<ConnectorConnection> {
    if (!isOAuthProvider(provider)) {
      throw new ConnectorError("CONNECTOR_INVALID_PROVIDER", "unsupported connector provider");
    }
    const { code, state } = parseOAuthCompletion(body);
    const connection = await this.completeOAuth(state, code);
    if (connection.provider !== provider) throw stateInvalid();
    return connection;
  }

  async listRepositories(input: { readonly connection?: string; readonly perPage?: number }, binding: CredentialBinding) {
    return this.#withConnection("github", input.connection, binding, "connector_github_list_repositories",
      (connection, token) => this.#github.listRepositories(token, { ...(input.perPage === undefined ? {} : { perPage: input.perPage }) }));
  }

  async listIssues(
    input: { readonly connection?: string; readonly repo: string; readonly state?: string; readonly perPage?: number },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("github", input.connection, binding, "connector_github_list_issues",
      (connection, token) => this.#github.listIssues(token, input.repo, {
        ...(input.state === undefined ? {} : { state: input.state }),
        ...(input.perPage === undefined ? {} : { perPage: input.perPage }),
      }));
  }

  async getIssue(
    input: { readonly connection?: string; readonly repo: string; readonly number: number },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("github", input.connection, binding, "connector_github_get_issue",
      (connection, token) => this.#github.getIssue(token, input.repo, input.number));
  }

  async searchMessages(
    input: { readonly connection?: string; readonly query?: string; readonly maxResults?: number },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("gmail", input.connection, binding, "connector_gmail_search_messages",
      (connection, token) => this.#gmail.searchMessages(token, input.query ?? "", {
        ...(input.maxResults === undefined ? {} : { maxResults: input.maxResults }),
      }));
  }

  async getMessage(input: { readonly connection?: string; readonly id: string }, binding: CredentialBinding) {
    return this.#withConnection("gmail", input.connection, binding, "connector_gmail_get_message",
      (connection, token) => this.#gmail.getMessage(token, input.id));
  }

  async listOutlookMessages(
    input: { readonly connection?: string; readonly maxResults?: number },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("outlook", input.connection, binding, "connector_outlook_list_messages",
      (connection, token) => this.#outlook.listMessages(token, {
        ...(input.maxResults === undefined ? {} : { maxResults: input.maxResults }),
      }));
  }

  async searchOutlookMessages(
    input: { readonly connection?: string; readonly query: string; readonly maxResults?: number },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("outlook", input.connection, binding, "connector_outlook_search_messages",
      (connection, token) => this.#outlook.searchMessages(token, input.query, {
        ...(input.maxResults === undefined ? {} : { maxResults: input.maxResults }),
      }));
  }

  async getOutlookMessage(input: { readonly connection?: string; readonly id: string }, binding: CredentialBinding) {
    return this.#withConnection("outlook", input.connection, binding, "connector_outlook_get_message",
      (connection, token) => this.#outlook.getMessage(token, input.id));
  }

  async listLinearIssues(
    input: { readonly connection?: string; readonly team?: string; readonly state?: string; readonly maxResults?: number },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("linear", input.connection, binding, "connector_linear_list_issues",
      (connection, token) => this.#linear.listIssues(token, {
        ...(input.team === undefined ? {} : { team: input.team }),
        ...(input.state === undefined ? {} : { state: input.state }),
        ...(input.maxResults === undefined ? {} : { maxResults: input.maxResults }),
      }));
  }

  async searchLinearIssues(
    input: { readonly connection?: string; readonly query: string; readonly maxResults?: number },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("linear", input.connection, binding, "connector_linear_search_issues",
      (connection, token) => this.#linear.searchIssues(token, input.query, {
        ...(input.maxResults === undefined ? {} : { maxResults: input.maxResults }),
      }));
  }

  async getLinearIssue(input: { readonly connection?: string; readonly identifier: string }, binding: CredentialBinding) {
    return this.#withConnection("linear", input.connection, binding, "connector_linear_get_issue",
      (connection, token) => this.#linear.getIssue(token, input.identifier));
  }

  async searchNotion(
    input: { readonly connection?: string; readonly query: string; readonly maxResults?: number },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("notion", input.connection, binding, "connector_notion_search",
      (connection, token) => this.#notion.search(token, input.query, {
        ...(input.maxResults === undefined ? {} : { maxResults: input.maxResults }),
      }));
  }

  async getNotionPage(input: { readonly connection?: string; readonly pageId: string }, binding: CredentialBinding) {
    return this.#withConnection("notion", input.connection, binding, "connector_notion_get_page",
      (connection, token) => this.#notion.getPage(input.pageId, token));
  }

  async listCalendarEvents(
    input: { readonly connection?: string; readonly days?: number; readonly maxResults?: number },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("google_calendar", input.connection, binding, "connector_google_calendar_list_events",
      (connection, token) => this.#calendar.listEvents(token, {
        ...(input.days === undefined ? {} : { days: input.days }),
        ...(input.maxResults === undefined ? {} : { maxResults: input.maxResults }),
      }));
  }

  async getCalendarEvent(input: { readonly connection?: string; readonly eventId: string }, binding: CredentialBinding) {
    return this.#withConnection("google_calendar", input.connection, binding, "connector_google_calendar_get_event",
      (connection, token) => this.#calendar.getEvent(token, input.eventId));
  }

  async searchDriveFiles(
    input: { readonly connection?: string; readonly query: string; readonly maxResults?: number },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("google_drive", input.connection, binding, "connector_google_drive_search_files",
      (connection, token) => this.#drive.searchFiles(token, input.query, {
        ...(input.maxResults === undefined ? {} : { maxResults: input.maxResults }),
      }));
  }

  async getDriveFile(input: { readonly connection?: string; readonly fileId: string }, binding: CredentialBinding) {
    return this.#withConnection("google_drive", input.connection, binding, "connector_google_drive_get_file",
      (connection, token) => this.#drive.getFile(token, input.fileId));
  }

  async createIssue(
    input: { readonly connection?: string; readonly repo: string; readonly title: string; readonly body?: string },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("github", input.connection, binding, "connector_github_create_issue",
      (connection, token) => this.#github.createIssue(token, input.repo, {
        title: input.title,
        ...(input.body === undefined ? {} : { body: input.body }),
      }));
  }

  async commentIssue(
    input: { readonly connection?: string; readonly repo: string; readonly number: number; readonly body: string },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("github", input.connection, binding, "connector_github_comment_issue",
      (connection, token) => this.#github.commentIssue(token, input.repo, input.number, input.body));
  }

  async updateIssue(
    input: {
      readonly connection?: string;
      readonly repo: string;
      readonly number: number;
      readonly state?: string;
      readonly labels?: readonly string[];
    },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("github", input.connection, binding, "connector_github_update_issue",
      (connection, token) => this.#github.updateIssue(token, input.repo, input.number, {
        ...(input.state === undefined ? {} : { state: input.state }),
        ...(input.labels === undefined ? {} : { labels: input.labels }),
      }));
  }

  async sendGmailMessage(
    input: { readonly connection?: string; readonly to: string; readonly subject: string; readonly body: string },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("gmail", input.connection, binding, "connector_gmail_send_message",
      (connection, token) => this.#gmail.sendMessage(token, { to: input.to, subject: input.subject, body: input.body }));
  }

  async createGmailDraft(
    input: { readonly connection?: string; readonly to: string; readonly subject: string; readonly body: string },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("gmail", input.connection, binding, "connector_gmail_create_draft",
      (connection, token) => this.#gmail.createDraft(token, { to: input.to, subject: input.subject, body: input.body }));
  }

  async modifyGmailLabels(
    input: {
      readonly connection?: string;
      readonly id: string;
      readonly archive?: boolean;
      readonly markRead?: boolean;
      readonly addLabel?: string;
    },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("gmail", input.connection, binding, "connector_gmail_modify_labels",
      (connection, token) => this.#gmail.modifyLabels(token, input.id, {
        ...(input.archive === undefined ? {} : { archive: input.archive }),
        ...(input.markRead === undefined ? {} : { markRead: input.markRead }),
        ...(input.addLabel === undefined ? {} : { addLabel: input.addLabel }),
      }));
  }

  async sendOutlookMessage(
    input: { readonly connection?: string; readonly to: string; readonly subject: string; readonly body: string },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("outlook", input.connection, binding, "connector_outlook_send_message",
      (connection, token) => this.#outlook.sendMessage(token, { to: input.to, subject: input.subject, body: input.body }));
  }

  async replyOutlookMessage(
    input: { readonly connection?: string; readonly id: string; readonly comment: string },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("outlook", input.connection, binding, "connector_outlook_reply_message",
      (connection, token) => this.#outlook.replyMessage(token, input.id, input.comment));
  }

  async updateOutlookMessage(
    input: { readonly connection?: string; readonly id: string; readonly isRead?: boolean; readonly moveTo?: string },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("outlook", input.connection, binding, "connector_outlook_update_message",
      (connection, token) => this.#outlook.updateMessage(token, input.id, {
        ...(input.isRead === undefined ? {} : { isRead: input.isRead }),
        ...(input.moveTo === undefined ? {} : { moveTo: input.moveTo }),
      }));
  }

  async createLinearIssue(
    input: { readonly connection?: string; readonly team: string; readonly title: string; readonly description?: string },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("linear", input.connection, binding, "connector_linear_create_issue",
      (connection, token) => this.#linear.createIssue(token, {
        team: input.team,
        title: input.title,
        ...(input.description === undefined ? {} : { description: input.description }),
      }));
  }

  async updateLinearIssue(
    input: {
      readonly connection?: string;
      readonly identifier: string;
      readonly state?: string;
      readonly title?: string;
      readonly assignee?: string;
    },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("linear", input.connection, binding, "connector_linear_update_issue",
      (connection, token) => this.#linear.updateIssue(token, input.identifier, {
        ...(input.state === undefined ? {} : { state: input.state }),
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.assignee === undefined ? {} : { assignee: input.assignee }),
      }));
  }

  async commentLinearIssue(
    input: { readonly connection?: string; readonly identifier: string; readonly body: string },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("linear", input.connection, binding, "connector_linear_comment_issue",
      (connection, token) => this.#linear.commentIssue(token, input.identifier, input.body));
  }

  async createNotionPage(
    input: { readonly connection?: string; readonly parentId: string; readonly title: string; readonly content?: string },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("notion", input.connection, binding, "connector_notion_create_page",
      (connection, token) => this.#notion.createPage(token, {
        parentId: input.parentId,
        title: input.title,
        ...(input.content === undefined ? {} : { content: input.content }),
      }));
  }

  async appendNotionBlocks(
    input: { readonly connection?: string; readonly pageId: string; readonly content: string },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("notion", input.connection, binding, "connector_notion_append_blocks",
      (connection, token) => this.#notion.appendBlocks(token, { pageId: input.pageId, content: input.content }));
  }

  async createCalendarEvent(
    input: {
      readonly connection?: string;
      readonly summary: string;
      readonly start: string;
      readonly end: string;
      readonly timeZone?: string;
      readonly description?: string;
      readonly location?: string;
    },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("google_calendar", input.connection, binding, "connector_google_calendar_create_event",
      (connection, token) => this.#calendar.createEvent(token, {
        summary: input.summary,
        start: input.start,
        end: input.end,
        ...(input.timeZone === undefined ? {} : { timeZone: input.timeZone }),
        ...(input.description === undefined ? {} : { description: input.description }),
        ...(input.location === undefined ? {} : { location: input.location }),
      }));
  }

  async updateCalendarEvent(
    input: {
      readonly connection?: string;
      readonly eventId: string;
      readonly summary?: string;
      readonly description?: string;
      readonly location?: string;
      readonly start?: string;
      readonly end?: string;
      readonly timeZone?: string;
    },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("google_calendar", input.connection, binding, "connector_google_calendar_update_event",
      (connection, token) => this.#calendar.updateEvent(token, input.eventId, {
        ...(input.summary === undefined ? {} : { summary: input.summary }),
        ...(input.description === undefined ? {} : { description: input.description }),
        ...(input.location === undefined ? {} : { location: input.location }),
        ...(input.start === undefined ? {} : { start: input.start }),
        ...(input.end === undefined ? {} : { end: input.end }),
        ...(input.timeZone === undefined ? {} : { timeZone: input.timeZone }),
      }));
  }

  async createDriveFile(
    input: { readonly connection?: string; readonly name: string; readonly content: string },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("google_drive", input.connection, binding, "connector_google_drive_create_file",
      (connection, token) => this.#drive.createFile(token, { name: input.name, content: input.content }));
  }

  async updateDriveFile(
    input: { readonly connection?: string; readonly fileId: string; readonly name?: string; readonly content?: string },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("google_drive", input.connection, binding, "connector_google_drive_update_file",
      (connection, token) => this.#drive.updateFile(token, input.fileId, {
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.content === undefined ? {} : { content: input.content }),
      }));
  }

  close(): void {
    this.#broker.revokeAll();
  }

  // --- Feishu ---

  async listFeishuChats(input: { readonly connection?: string; readonly pageSize?: number }, binding: CredentialBinding) {
    return this.#withConnection("feishu", input.connection, binding, "connector_feishu_list_chats",
      (connection, token) => this.#feishu.listChats(token, { ...(input.pageSize === undefined ? {} : { pageSize: input.pageSize }) }));
  }

  async getFeishuMessages(
    input: { readonly connection?: string; readonly chatId: string; readonly pageSize?: number },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("feishu", input.connection, binding, "connector_feishu_get_messages",
      (connection, token) => this.#feishu.getMessages(token, input.chatId, { ...(input.pageSize === undefined ? {} : { pageSize: input.pageSize }) }));
  }

  async sendFeishuMessage(
    input: { readonly connection?: string; readonly chatId: string; readonly text: string },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("feishu", input.connection, binding, "connector_feishu_send_message",
      (connection, token) => this.#feishu.sendMessage(token, input.chatId, input.text));
  }

  async updateFeishuMessage(
    input: { readonly connection?: string; readonly messageId: string; readonly text: string },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("feishu", input.connection, binding, "connector_feishu_update_message",
      (connection, token) => this.#feishu.updateMessage(token, input.messageId, input.text));
  }

  async readFeishuDoc(input: { readonly connection?: string; readonly documentId: string }, binding: CredentialBinding) {
    return this.#withConnection("feishu", input.connection, binding, "connector_feishu_read_doc",
      (connection, token) => this.#feishu.readDoc(token, input.documentId));
  }

  async createFeishuDoc(input: { readonly connection?: string; readonly title: string }, binding: CredentialBinding) {
    return this.#withConnection("feishu", input.connection, binding, "connector_feishu_create_doc",
      (connection, token) => this.#feishu.createDoc(token, input.title));
  }

  async updateFeishuDoc(
    input: { readonly connection?: string; readonly documentId: string; readonly text: string },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("feishu", input.connection, binding, "connector_feishu_update_doc",
      (connection, token) => this.#feishu.updateDoc(token, input.documentId, input.text));
  }

  async listFeishuEvents(input: { readonly connection?: string; readonly pageSize?: number }, binding: CredentialBinding) {
    return this.#withConnection("feishu", input.connection, binding, "connector_feishu_list_events",
      (connection, token) => this.#feishu.listEvents(token, { ...(input.pageSize === undefined ? {} : { pageSize: input.pageSize }) }));
  }

  async createFeishuEvent(
    input: {
      readonly connection?: string;
      readonly summary: string;
      readonly startTs: string;
      readonly endTs: string;
      readonly description?: string;
    },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("feishu", input.connection, binding, "connector_feishu_create_event",
      (connection, token) => this.#feishu.createEvent(token, {
        summary: input.summary,
        startTs: input.startTs,
        endTs: input.endTs,
        ...(input.description === undefined ? {} : { description: input.description }),
      }));
  }

  async updateFeishuEvent(
    input: {
      readonly connection?: string;
      readonly eventId: string;
      readonly summary?: string;
      readonly description?: string;
    },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("feishu", input.connection, binding, "connector_feishu_update_event",
      (connection, token) => this.#feishu.updateEvent(token, input.eventId, {
        ...(input.summary === undefined ? {} : { summary: input.summary }),
        ...(input.description === undefined ? {} : { description: input.description }),
      }));
  }

  // --- Slack ---

  async listSlackChannels(input: { readonly connection?: string; readonly limit?: number }, binding: CredentialBinding) {
    return this.#withConnection("slack", input.connection, binding, "connector_slack_list_channels",
      (connection, token) => this.#slack.listChannels(token, { ...(input.limit === undefined ? {} : { limit: input.limit }) }));
  }

  async getSlackMessages(
    input: { readonly connection?: string; readonly channel: string; readonly limit?: number },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("slack", input.connection, binding, "connector_slack_get_messages",
      (connection, token) => this.#slack.getMessages(token, input.channel, { ...(input.limit === undefined ? {} : { limit: input.limit }) }));
  }

  async sendSlackMessage(
    input: { readonly connection?: string; readonly channel: string; readonly text: string },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("slack", input.connection, binding, "connector_slack_send_message",
      (connection, token) => this.#slack.sendMessage(token, input.channel, input.text));
  }

  async updateSlackMessage(
    input: { readonly connection?: string; readonly channel: string; readonly ts: string; readonly text: string },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("slack", input.connection, binding, "connector_slack_update_message",
      (connection, token) => this.#slack.updateMessage(token, input.channel, input.ts, input.text));
  }

  async deleteSlackMessage(
    input: { readonly connection?: string; readonly channel: string; readonly ts: string },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("slack", input.connection, binding, "connector_slack_delete_message",
      (connection, token) => this.#slack.deleteMessage(token, input.channel, input.ts));
  }

  // --- Discord ---

  async listDiscordGuilds(input: { readonly connection?: string }, binding: CredentialBinding) {
    return this.#withConnection("discord", input.connection, binding, "connector_discord_list_guilds",
      (connection, token) => this.#discord.listGuilds(token));
  }

  async listDiscordChannels(
    input: { readonly connection?: string; readonly guildId?: string },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("discord", input.connection, binding, "connector_discord_list_channels",
      (connection, token) => this.#discord.listChannels(token, { ...(input.guildId === undefined ? {} : { guildId: input.guildId }) }));
  }

  async getDiscordMessages(
    input: { readonly connection?: string; readonly channelId: string; readonly limit?: number },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("discord", input.connection, binding, "connector_discord_get_messages",
      (connection, token) => this.#discord.getMessages(token, input.channelId, { ...(input.limit === undefined ? {} : { limit: input.limit }) }));
  }

  async sendDiscordMessage(
    input: { readonly connection?: string; readonly channelId: string; readonly content: string },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("discord", input.connection, binding, "connector_discord_send_message",
      (connection, token) => this.#discord.sendMessage(token, input.channelId, input.content));
  }

  async updateDiscordMessage(
    input: { readonly connection?: string; readonly channelId: string; readonly messageId: string; readonly content: string },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("discord", input.connection, binding, "connector_discord_update_message",
      (connection, token) => this.#discord.updateMessage(token, input.channelId, input.messageId, input.content));
  }

  async deleteDiscordMessage(
    input: { readonly connection?: string; readonly channelId: string; readonly messageId: string },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("discord", input.connection, binding, "connector_discord_delete_message",
      (connection, token) => this.#discord.deleteMessage(token, input.channelId, input.messageId));
  }

  // --- Spotify ---

  async searchSpotify(
    input: { readonly connection?: string; readonly query: string; readonly type?: string; readonly limit?: number },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("spotify", input.connection, binding, "connector_spotify_search",
      (connection, token) => this.#spotify.search(token, input.query, {
        ...(input.type === undefined ? {} : { type: input.type }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      }));
  }

  async getSpotifyPlayback(input: { readonly connection?: string }, binding: CredentialBinding) {
    return this.#withConnection("spotify", input.connection, binding, "connector_spotify_get_playback",
      (connection, token) => this.#spotify.getPlayback(token));
  }

  async controlSpotifyPlayback(
    input: {
      readonly connection?: string;
      readonly action: "play" | "pause" | "next" | "previous" | "shuffle" | "repeat" | "volume" | "seek";
      readonly shuffle?: boolean;
      readonly repeat?: string;
      readonly volumePercent?: number;
      readonly positionMs?: number;
    },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("spotify", input.connection, binding, "connector_spotify_control_playback",
      (connection, token) => this.#spotify.controlPlayback(token, {
        action: input.action,
        ...(input.shuffle === undefined ? {} : { shuffle: input.shuffle }),
        ...(input.repeat === undefined ? {} : { repeat: input.repeat }),
        ...(input.volumePercent === undefined ? {} : { volumePercent: input.volumePercent }),
        ...(input.positionMs === undefined ? {} : { positionMs: input.positionMs }),
      }));
  }

  async listSpotifyPlaylists(input: { readonly connection?: string; readonly limit?: number }, binding: CredentialBinding) {
    return this.#withConnection("spotify", input.connection, binding, "connector_spotify_list_playlists",
      (connection, token) => this.#spotify.listPlaylists(token, { ...(input.limit === undefined ? {} : { limit: input.limit }) }));
  }

  async createSpotifyPlaylist(
    input: { readonly connection?: string; readonly name: string; readonly description?: string; readonly isPublic?: boolean },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("spotify", input.connection, binding, "connector_spotify_create_playlist",
      (connection, token) => this.#spotify.createPlaylist(token, {
        name: input.name,
        ...(input.description === undefined ? {} : { description: input.description }),
        ...(input.isPublic === undefined ? {} : { isPublic: input.isPublic }),
      }));
  }

  async updateSpotifyPlaylist(
    input: {
      readonly connection?: string;
      readonly playlistId: string;
      readonly name?: string;
      readonly description?: string;
      readonly isPublic?: boolean;
      readonly addUris?: readonly string[];
    },
    binding: CredentialBinding,
  ) {
    return this.#withConnection("spotify", input.connection, binding, "connector_spotify_update_playlist",
      (connection, token) => this.#spotify.updatePlaylist(token, input.playlistId, {
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.description === undefined ? {} : { description: input.description }),
        ...(input.isPublic === undefined ? {} : { isPublic: input.isPublic }),
        ...(input.addUris === undefined ? {} : { addUris: input.addUris }),
      }));
  }

  async #withConnection<T>(
    provider: OAuthProvider,
    slug: string | undefined,
    binding: CredentialBinding,
    tool: string,
    call: (connection: ConnectorConnection, token: string) => Promise<T>,
  ): Promise<T> {
    const connection = this.#pick(provider, slug);
    if (connection.status !== "connected") {
      this.#requestCredential(connection, tool, binding);
      throw new ConnectorError("CONNECTOR_NOT_CONNECTED", "connector is not authorized yet");
    }
    let token: string;
    try {
      token = await this.#vault.accessToken(connection);
    } catch (error) {
      if (error instanceof ConnectorError && error.code === "CONNECTOR_NOT_CONNECTED") {
        this.#requestCredential(connection, tool, binding);
      }
      throw error;
    }
    // The capability is consumed immediately; the token exists only as the local `token` value and
    // as the upstream request's Authorization header.
    const capability = this.#broker.issue({ ...binding, connectionId: connection.id, tool }, token, this.#config.leaseTtlMs);
    const leased = this.#broker.consume(capability, { ...binding, connectionId: connection.id, tool });
    try {
      return await call(connection, leased);
    } catch (error) {
      if (error instanceof ConnectorError && error.code === "CONNECTOR_AUTH_EXPIRED") {
        this.#store.setStatus(connection.id, "error", "CONNECTOR_AUTH_EXPIRED");
        this.#changed(this.#store.getById(connection.id) ?? connection);
        this.#requestCredential(connection, tool, binding);
      }
      throw error;
    }
  }

  #pick(provider: OAuthProvider, slug: string | undefined): ConnectorConnection {
    const connections = this.#store.list(this.#ownerId).filter((entry) => entry.provider === provider);
    if (slug !== undefined && slug !== "") {
      const found = connections.find((entry) => entry.slug === slug);
      if (found === undefined) throw new ConnectorError("CONNECTOR_NOT_FOUND", "connector was not found");
      return found;
    }
    if (connections.length === 0) {
      throw new ConnectorError("CONNECTOR_NOT_FOUND", "no connector of this provider exists");
    }
    if (connections.length > 1) {
      throw new ConnectorError("CONNECTOR_INVALID_INPUT", "multiple connectors match; pass connection=<slug>");
    }
    return connections[0]!;
  }

  #requestCredential(connection: ConnectorConnection, tool: string, binding: CredentialBinding): void {
    // No secret and no capability: only enough for the UI to offer the server-side OAuth flow.
    this.#hub?.broadcast("credential.request", {
      connectionId: connection.id,
      provider: connection.provider,
      slug: connection.slug,
      tool,
      requestId: binding.requestId,
    });
  }

  #changed(connection: ConnectorConnection): void {
    this.#hub?.broadcast("connector.changed", {
      connection: {
        id: connection.id,
        provider: connection.provider,
        slug: connection.slug,
        status: connection.status,
        accountLabel: connection.accountLabel,
        scopes: connection.scopes,
      },
    });
  }
}

function stateInvalid(): ConnectorError {
  return new ConnectorError("CONNECTOR_OAUTH_STATE_INVALID", "OAuth state is invalid or has expired");
}

/** Accept `{callbackUrl}` or `{code, state}` and normalize both into the code/state pair. */
function parseOAuthCompletion(body: unknown): { readonly code: string; readonly state: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ConnectorError("CONNECTOR_INVALID_INPUT", "body must be an object with callbackUrl or code and state");
  }
  const input = body as Record<string, unknown>;
  if (typeof input.callbackUrl === "string" && input.callbackUrl !== "") {
    if (input.callbackUrl.length > 8_192) {
      throw new ConnectorError("CONNECTOR_INVALID_INPUT", "callbackUrl is too long");
    }
    let url: URL;
    try {
      url = new URL(input.callbackUrl);
    } catch {
      throw new ConnectorError("CONNECTOR_INVALID_INPUT", "callbackUrl is not a valid URL");
    }
    if (url.protocol !== "https:" && url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
      throw new ConnectorError("CONNECTOR_INVALID_INPUT", "callbackUrl must be an https or loopback http URL");
    }
    if (url.searchParams.has("error")) {
      throw new ConnectorError("CONNECTOR_OAUTH_EXCHANGE_FAILED", "the provider denied the authorization request");
    }
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (code === null || state === null) {
      throw new ConnectorError("CONNECTOR_INVALID_INPUT", "callbackUrl must carry code and state query parameters");
    }
    return { code, state };
  }
  if (typeof input.code === "string" && typeof input.state === "string") {
    return { code: input.code, state: input.state };
  }
  throw new ConnectorError("CONNECTOR_INVALID_INPUT", "body must be an object with callbackUrl or code and state");
}
