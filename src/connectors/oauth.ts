import { createHash, randomBytes } from "node:crypto";
import type { ConnectorsConfig } from "../config.js";
import { ConnectorError } from "./errors.js";
import { resolveOAuthApp, type OAuthAppSource } from "./oauth-apps.js";
import { boundedJson, specFor, tokenFromJson, type OAuthToken } from "./providers.js";
import type { SecretProvider } from "./secrets.js";
import type { ConnectorConnection, OAuthProvider } from "./store.js";

/** The subset of a stored OAuth session the exchange needs. */
export type OAuthSessionInput = {
  readonly redirectUri: string;
  readonly codeVerifier: string;
  readonly scopes: readonly string[];
};

export type OAuthExchangeResult = {
  readonly token: OAuthToken;
  readonly accountLabel: string;
  readonly scopes: readonly string[];
};

export type ConnectorOAuthOptions = {
  readonly secrets: SecretProvider;
  readonly config: ConnectorsConfig;
  /** Server-side OAuth app registrations; stored credentials win over provisioned secret files. */
  readonly apps?: OAuthAppSource;
  readonly fetch?: typeof fetch;
  readonly now?: () => Date;
};

/**
 * OAuth without a configured public base still has to work for a self-hosted install that only
 * listens on loopback, so the default is the stock Web port rather than a disabled flow.
 */
const DEFAULT_CALLBACK_BASE = "http://127.0.0.1:8787";

/**
 * Server-side OAuth for the connector providers. This class only talks to the provider and the
 * credential sources: session state, token persistence and connection status belong to the
 * service and the token vault, so the same flow works with local storage or the Cloudflare broker.
 */
export class ConnectorOAuth {
  readonly #secrets: SecretProvider;
  readonly #config: ConnectorsConfig;
  readonly #apps: OAuthAppSource | undefined;
  readonly #fetch: typeof fetch;
  readonly #now: () => Date;

  constructor(options: ConnectorOAuthOptions) {
    this.#secrets = options.secrets;
    this.#config = options.config;
    this.#apps = options.apps;
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? (() => new Date());
  }

  redirectUri(): string {
    return `${this.#config.redirectBaseUrl ?? DEFAULT_CALLBACK_BASE}/api/v1/connectors/oauth/callback`;
  }

  /** The redirect URI for one provider; a stored app's own callback base wins when present. */
  async redirectUriFor(provider: OAuthProvider): Promise<string> {
    const stored = await this.#apps?.get(provider);
    const base = stored?.callbackBaseUrl ?? this.#config.redirectBaseUrl ?? DEFAULT_CALLBACK_BASE;
    return `${base}/api/v1/connectors/oauth/callback`;
  }

  /**
   * What the UI may show for one provider's OAuth app: where the credentials come from and whether
   * a secret exists, never the secret itself. `configured` means the authorize step can start.
   */
  async appConfig(provider: OAuthProvider): Promise<{
    readonly provider: OAuthProvider;
    readonly configured: boolean;
    readonly source: "stored" | "env" | "none";
    readonly clientId: string | null;
    readonly hasClientSecret: boolean;
    readonly callbackUrl: string;
  }> {
    const spec = specFor(provider);
    const callbackUrl = await this.redirectUriFor(provider);
    const stored = await this.#apps?.get(provider);
    if (stored !== undefined) {
      return {
        provider,
        configured: true,
        source: "stored",
        clientId: stored.clientId,
        hasClientSecret: stored.clientSecret !== undefined,
        callbackUrl,
      };
    }
    const [clientId, clientSecret] = await Promise.all([
      this.#secrets.readOptional(spec.clientIdSecret),
      this.#secrets.readOptional(spec.clientSecretSecret),
    ]);
    const id = clientId === undefined ? null : clientId.toString("utf8").trim();
    const hasId = id !== null && id !== "";
    return {
      provider,
      configured: hasId && (spec.secretOptional === true || clientSecret !== undefined),
      source: hasId ? "env" : "none",
      clientId: hasId ? id : null,
      hasClientSecret: clientSecret !== undefined,
      callbackUrl,
    };
  }

  async start(connection: ConnectorConnection): Promise<{
    readonly url: string;
    readonly state: string;
    readonly codeVerifier: string;
    readonly redirectUri: string;
  }> {
    const spec = specFor(connection.provider);
    const redirectUri = await this.redirectUriFor(connection.provider as OAuthProvider);
    const { clientId } = await resolveOAuthApp(connection.provider as OAuthProvider, spec, this.#secrets, this.#apps);
    const state = randomBytes(32).toString("base64url");
    // A provider without PKCE support must not receive code_challenge, and its exchange must not
    // send code_verifier; an empty verifier is stored so the session shape stays the same.
    const codeVerifier = spec.pkce ? randomBytes(32).toString("base64url") : "";
    const url = new URL(spec.authorizeUrl);
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("response_type", "code");
    if (spec.sendScope !== false) url.searchParams.set(spec.scopeParam ?? "scope", connection.scopes.join(" "));
    url.searchParams.set("state", state);
    if (spec.pkce) {
      url.searchParams.set("code_challenge", createHash("sha256").update(codeVerifier).digest("base64url"));
      url.searchParams.set("code_challenge_method", "S256");
    }
    for (const [name, value] of Object.entries(spec.authorizeParams ?? {})) {
      url.searchParams.set(name, value);
    }
    return { url: url.toString(), state, codeVerifier, redirectUri };
  }

  /**
   * Exchanges the authorization code for a token and looks up the account label. The caller is
   * responsible for state validation and for persisting the result in a token vault.
   */
  async exchange(
    connection: ConnectorConnection,
    session: OAuthSessionInput,
    code: string,
  ): Promise<OAuthExchangeResult> {
    const provider = connection.provider as OAuthProvider;
    const spec = specFor(provider);
    const { clientId, clientSecret } = await resolveOAuthApp(provider, spec, this.#secrets, this.#apps);
    let body: string;
    let headers: Record<string, string>;
    if (spec.tokenRequest === "basic-json") {
      // Notion: Basic client authentication with a JSON body and no PKCE/scope fields.
      headers = {
        accept: "application/json",
        "content-type": "application/json",
        authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret ?? ""}`, "utf8").toString("base64")}`,
      };
      body = JSON.stringify({ grant_type: "authorization_code", code, redirect_uri: session.redirectUri });
    } else if (spec.tokenRequest === "json") {
      // Feishu: JSON body carrying the client credentials inline; PKCE verifier when configured.
      headers = { accept: "application/json", "content-type": "application/json" };
      body = JSON.stringify({
        grant_type: "authorization_code",
        client_id: clientId,
        ...(clientSecret === undefined ? {} : { client_secret: clientSecret }),
        code,
        redirect_uri: session.redirectUri,
        ...(spec.pkce ? { code_verifier: session.codeVerifier } : {}),
      });
    } else {
      const form = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: session.redirectUri,
        client_id: clientId,
      });
      if (clientSecret !== undefined) form.set("client_secret", clientSecret);
      if (spec.pkce) form.set("code_verifier", session.codeVerifier);
      if (spec.tokenScope !== undefined) form.set("scope", spec.tokenScope);
      headers = { accept: "application/json", "content-type": "application/x-www-form-urlencoded" };
      body = form.toString();
    }
    const response = await this.#fetch(spec.tokenUrl, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(this.#config.httpTimeoutMs),
    });
    if (!response.ok) throw new ConnectorError("CONNECTOR_OAUTH_EXCHANGE_FAILED", "OAuth token exchange failed");
    const tokenBody = await boundedJson(response);
    const token = spec.extractToken !== undefined
      ? await spec.extractToken(tokenBody, this.#now().getTime())
      : await tokenFromJson(tokenBody, this.#now().getTime());
    let accountLabel: string;
    try {
      accountLabel = await spec.profile(token.access_token, this.#fetch, AbortSignal.timeout(this.#config.httpTimeoutMs));
    } catch {
      // The grant is valid even if the profile endpoint is temporarily unavailable. The UI still
      // sees a connected account; the label can be refreshed by reconnecting.
      accountLabel = connection.provider;
    }
    const scopes = token.scope === undefined || token.scope === ""
      ? session.scopes
      : token.scope.split(/\s+/).filter((value) => value !== "");
    return { token, accountLabel, scopes };
  }
}
