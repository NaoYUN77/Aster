import { ConnectorError } from "./errors.js";
import { isRecord } from "./http.js";
import { isOAuthProvider, type ConnectorProvider, type OAuthProvider } from "./store.js";

/** The provider-independent token shape used by both vaults. Never logged. */
export type OAuthToken = {
  readonly access_token: string;
  readonly refresh_token?: string;
  /** Unix epoch milliseconds. Absent means the provider did not tell us. */
  readonly expires_at?: number;
  readonly token_type?: string;
  readonly scope?: string;
};

export type ProviderSpec = {
  readonly authorizeUrl: string;
  readonly tokenUrl: string;
  readonly clientIdSecret: string;
  readonly clientSecretSecret: string;
  /**
   * Send PKCE (S256) on the authorization and token requests. Documented as supported by every
   * provider below; providers that do not support it must set this to false.
   */
  readonly pkce: boolean;
  /** Extra authorization-request parameters (Gmail's offline access, for example). */
  readonly authorizeParams?: Readonly<Record<string, string>>;
  /** Send the connection's scopes as `scope` on the authorization request (default true). */
  readonly sendScope?: boolean;
  /**
   * The parameter name that carries scopes on the authorization request. Slack's v2 flow asks for
   * `user_scope` when a user token (not a bot token) is wanted; everything else uses `scope`.
   */
  readonly scopeParam?: string;
  /**
   * How the token request is authenticated and encoded. `form` is the RFC 6749 default;
   * `basic-json` sends HTTP Basic client credentials with a JSON body (Notion); `json` sends the
   * client credentials inside the JSON body (Feishu).
   */
  readonly tokenRequest?: "form" | "basic-json" | "json";
  /** A PKCE provider that completes the exchange without a client secret (Spotify). */
  readonly secretOptional?: boolean;
  /**
   * Custom token extraction when the access token is not at the top level of the response
   * (Slack answers the user token under `authed_user`). Defaults to `tokenFromJson`.
   */
  readonly extractToken?: (body: Record<string, unknown>, nowMs: number) => Promise<OAuthToken> | OAuthToken;
  /**
   * `scope` sent on the token request. Microsoft requires it, and `offline_access` must be part of
   * it or no refresh token is issued; other providers reject or ignore unknown fields.
   */
  readonly tokenScope?: string;
  /**
   * `scope` sent on a refresh. Google and Microsoft only return a token covering what is requested,
   * so this must stay in step with the connection scopes in `DEFINITIONS`. A token granted an older,
   * narrower scope set fails to refresh and asks the user to reauthorize.
   */
  readonly refreshScope?: string;
  readonly profile: (token: string, fetchImpl: typeof fetch, signal: AbortSignal) => Promise<string>;
};


/**
 * One profile request, one label. Each provider fetches a "who am I" document and picks the
 * first non-empty candidate field for the connection's display label; a bad response or a
 * missing label is an upstream failure either way.
 */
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
    // With the `common` endpoint the token request must repeat the scope, including offline_access,
    // or Microsoft returns no refresh token.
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
    // Linear documents code_challenge + code_challenge_method=S256 (and code_verifier on exchange).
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
    // Notion has no PKCE, no scope parameter and no refresh token; the token is long-lived.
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
    // Feishu v2 documents code_challenge; the token endpoint takes a JSON body with the client
    // credentials inside rather than a form post.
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
    // Slack has no PKCE. `user_scope` asks for a user token; the v2 exchange then answers it under
    // `authed_user.access_token` instead of the top-level bot token.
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
    // Spotify documents S256 PKCE and accepts a secretless exchange for public clients.
    pkce: true,
    secretOptional: true,
    profile: profileFrom("Spotify", "https://api.spotify.com/v1/me", (body) => firstOf(body.display_name, body.id, body.email)),
  },
};

/** The Google providers share the OIDC userinfo endpoint for their account label. */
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

/** AAD for the local ciphertext store; the broker uses the slug with its own prefix. */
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
    // GitHub can answer with form encoding; the accept header normally prevents it, but a malformed
    // acknowledgement is still only a safe exchange failure.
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
