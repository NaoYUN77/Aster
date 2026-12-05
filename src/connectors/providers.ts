import { ConnectorError } from "./errors.js";
import { isRecord } from "./http.js";
import { isOAuthProvider, type ConnectorProvider, type OAuthProvider } from "./store.js";

export type OAuthToken = {
  readonly access_token: string;
  readonly refresh_token?: string;
  readonly expires_at?: number;
  readonly token_type?: string;
  readonly scope?: string;
};

export type ProviderSpec = {
  readonly authorizeUrl: string;
  readonly tokenUrl: string;
  readonly clientIdSecret: string;
  readonly clientSecretSecret: string;
  readonly pkce: boolean;
  readonly authorizeParams?: Readonly<Record<string, string>>;
  readonly sendScope?: boolean;
  readonly scopeParam?: string;
  readonly tokenRequest?: "form" | "basic-json" | "json";
  readonly secretOptional?: boolean;
  readonly extractToken?: (body: Record<string, unknown>, nowMs: number) => Promise<OAuthToken> | OAuthToken;
  readonly tokenScope?: string;
  readonly refreshScope?: string;
  readonly profile: (token: string, fetchImpl: typeof fetch, signal: AbortSignal) => Promise<string>;
};

function profileFrom(
  name: string,
  url: string,
  pick: (body: Record<string, unknown>) => string | undefined,
  init?: { readonly method?: string; readonly headers?: Readonly<Record<string, string>>; readonly body?: string },
): ProviderSpec["profile"] {
  return async (token, fetchImpl, signal) => {
    const response = await fetchImpl(url, {
      ...(init?.method === undefined ? {} : { method: init.method }),
      headers: { authorization: `Bearer ${token}`, accept: "application/json", ...init?.headers },
      ...(init?.body === undefined ? {} : { body: init.body }),
      signal,
    });
    if (!response.ok) throw new ConnectorError("CONNECTOR_UPSTREAM_UNAVAILABLE", `${name} profile request failed`);
    const body = await boundedJson(response);
    const label = pick(body);
    if (label === undefined) throw new ConnectorError("CONNECTOR_UPSTREAM_UNAVAILABLE", `${name} profile response was invalid`);
    return label;
  };
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const firstOf = (...values: unknown[]): string | undefined =>
  values.map(text).find((value) => value !== undefined);

const child = (value: unknown): Record<string, unknown> | undefined =>
  isRecord(value) ? value : undefined;

export const PROVIDERS: Readonly<Record<OAuthProvider, ProviderSpec>> = {
  github: {
    authorizeUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    clientIdSecret: "github_client_id",
    clientSecretSecret: "github_client_secret",
    pkce: true,
    profile: profileFrom("GitHub", "https://api.github.com/user", (body) => text(body.login), {
      headers: { accept: "application/vnd.github+json", "user-agent": "aster-connector" },
    }),
  },
  gmail: {
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    clientIdSecret: "google_client_id",
    clientSecretSecret: "google_client_secret",
    pkce: true,
    authorizeParams: {
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "true",
    },
    refreshScope: "https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.send",
    profile: profileFrom("Gmail", "https://gmail.googleapis.com/gmail/v1/users/me/profile", (body) => text(body.emailAddress)),
  },
  outlook: {
    authorizeUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    tokenUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    clientIdSecret: "outlook_client_id",
    clientSecretSecret: "outlook_client_secret",
    pkce: true,
    tokenScope: "offline_access User.Read Mail.ReadWrite Mail.Send",
    refreshScope: "offline_access User.Read Mail.ReadWrite Mail.Send",
    profile: profileFrom("Microsoft Graph", "https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName",
      (body) => firstOf(body.mail, body.userPrincipalName)),
  },
  linear: {
    authorizeUrl: "https://linear.app/oauth/authorize",
    tokenUrl: "https://api.linear.app/oauth/token",
    clientIdSecret: "linear_client_id",
    clientSecretSecret: "linear_client_secret",
    pkce: true,
    profile: profileFrom("Linear", "https://api.linear.app/graphql", (body) => {
      const viewer = child(child(body.data)?.viewer);
      return viewer === undefined ? undefined : firstOf(viewer.name, viewer.email);
    }, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "{ viewer { name email } }" }),
    }),
  },
  notion: {
    authorizeUrl: "https://api.notion.com/v1/oauth/authorize",
    tokenUrl: "https://api.notion.com/v1/oauth/token",
    clientIdSecret: "notion_client_id",
    clientSecretSecret: "notion_client_secret",
    pkce: false,
    sendScope: false,
    authorizeParams: { owner: "user" },
    tokenRequest: "basic-json",
    profile: profileFrom("Notion", "https://api.notion.com/v1/users/me",
      (body) => firstOf(body.name, child(body.bot)?.workspace_name),
      { headers: { "notion-version": "2022-06-28" } }),
  },
  google_calendar: {
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    clientIdSecret: "google_client_id",
    clientSecretSecret: "google_client_secret",
    pkce: true,
    authorizeParams: {
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "true",
    },
    refreshScope: "openid email https://www.googleapis.com/auth/calendar",
    profile: googleProfile,
  },
  google_drive: {
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    clientIdSecret: "google_client_id",
    clientSecretSecret: "google_client_secret",
    pkce: true,
    authorizeParams: {
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "true",
    },
    refreshScope: "openid email https://www.googleapis.com/auth/drive.file",
    profile: googleProfile,
  },
  feishu: {
    authorizeUrl: "https://accounts.feishu.cn/open-apis/authen/v2/authorize",
    tokenUrl: "https://open.feishu.cn/open-apis/authen/v2/oauth/token",
    clientIdSecret: "feishu_client_id",
    clientSecretSecret: "feishu_client_secret",
    pkce: true,
    tokenRequest: "json",
    profile: profileFrom("Feishu", "https://open.feishu.cn/open-apis/authen/v1/user_info", (body) => {
      const data = child(body.data);
      return data === undefined ? undefined : firstOf(data.name, data.en_name, data.email);
    }),
  },
  slack: {
    authorizeUrl: "https://slack.com/oauth/v2/authorize",
    tokenUrl: "https://slack.com/api/oauth.v2.access",
    clientIdSecret: "slack_client_id",
    clientSecretSecret: "slack_client_secret",
    pkce: false,
    scopeParam: "user_scope",
    extractToken: (body, nowMs) => {
      const authed = typeof body.authed_user === "object" && body.authed_user !== null && !Array.isArray(body.authed_user)
        ? body.authed_user as Record<string, unknown>
        : undefined;
      const nested = authed !== undefined && typeof authed.access_token === "string" && authed.access_token !== "";
      return tokenFromJson(nested ? authed : body, nowMs);
    },
    profile: profileFrom("Slack", "https://slack.com/api/users.identity", (body) => {
      const user = child(body.user);
      return user === undefined ? undefined : firstOf(user.name, user.email);
    }),
  },
  discord: {
    authorizeUrl: "https://discord.com/oauth2/authorize",
    tokenUrl: "https://discord.com/api/oauth2/token",
    clientIdSecret: "discord_client_id",
    clientSecretSecret: "discord_client_secret",
    pkce: false,
    profile: profileFrom("Discord", "https://discord.com/api/users/@me", (body) => firstOf(body.global_name, body.username)),
  },
  spotify: {
    authorizeUrl: "https://accounts.spotify.com/authorize",
    tokenUrl: "https://accounts.spotify.com/api/token",
    clientIdSecret: "spotify_client_id",
    clientSecretSecret: "spotify_client_secret",
    pkce: true,
    secretOptional: true,
    profile: profileFrom("Spotify", "https://api.spotify.com/v1/me", (body) => firstOf(body.display_name, body.id, body.email)),
  },
};

async function googleProfile(token: string, fetchImpl: typeof fetch, signal: AbortSignal): Promise<string> {
  const response = await fetchImpl("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    signal,
  });
  if (!response.ok) throw new ConnectorError("CONNECTOR_UPSTREAM_UNAVAILABLE", "Google profile request failed");
  const body = await boundedJson(response);
  const email = typeof body.email === "string" && body.email !== "" ? body.email : undefined;
  if (email === undefined) throw new ConnectorError("CONNECTOR_UPSTREAM_UNAVAILABLE", "Google profile response was invalid");
  return email;
}

export function specFor(provider: ConnectorProvider): ProviderSpec {
  if (!isOAuthProvider(provider)) {
    throw new ConnectorError("CONNECTOR_INVALID_PROVIDER", "unsupported connector provider");
  }
  return PROVIDERS[provider];
}

export function credentialAad(connectionId: string): string {
  return `connection:${connectionId}:oauth`;
}

export function expiresAtIso(token: OAuthToken): string | null {
  return token.expires_at === undefined ? null : new Date(token.expires_at).toISOString();
}

export async function boundedJson(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  if (text.length > 64 * 1024) throw new ConnectorError("CONNECTOR_UPSTREAM_UNAVAILABLE", "connector response was too large");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ConnectorError("CONNECTOR_OAUTH_EXCHANGE_FAILED", "OAuth token response was not JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConnectorError("CONNECTOR_OAUTH_EXCHANGE_FAILED", "OAuth token response was not an object");
  }
  const record = value as Record<string, unknown>;
  if (typeof record.error === "string") {
    throw new ConnectorError("CONNECTOR_OAUTH_EXCHANGE_FAILED", "OAuth provider rejected the exchange");
  }
  return record;
}

export async function tokenFromJson(body: Record<string, unknown>, nowMs: number): Promise<OAuthToken> {
  const access = body.access_token;
  if (typeof access !== "string" || access === "") {
    throw new ConnectorError("CONNECTOR_OAUTH_EXCHANGE_FAILED", "OAuth token response had no access token");
  }
  const expiresIn = typeof body.expires_in === "number" && Number.isFinite(body.expires_in) ? body.expires_in : undefined;
  return {
    access_token: access,
    ...(typeof body.refresh_token === "string" && body.refresh_token !== "" ? { refresh_token: body.refresh_token } : {}),
    ...(expiresIn === undefined ? {} : { expires_at: nowMs + expiresIn * 1_000 }),
    ...(typeof body.token_type === "string" ? { token_type: body.token_type } : {}),
    ...(typeof body.scope === "string" ? { scope: body.scope } : {}),
  };
}
