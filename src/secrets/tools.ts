import { defineExtension, defineTool, type Extension, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { arr, bool, int, map, obj, opt, str, union, lit } from "@earendil-works/pi-schema";
import type { GovernedTool } from "../tools.js";
import { assertSafeBrowserUrl } from "../browser/security.js";
import type { SecretInjectionVault } from "./injection-vault.js";
import type {
  SecretFieldSpec,
  SecretUsageScope,
} from "./types.js";

/** Tools usable by the main agent and sub-agents alike; they hold no per-run state. */
export const SECRET_TOOL_NAMES = [
  "request_secret_injection",
  "list_available_secrets",
  "http_request",
] as const;

const SECRET_GOVERNANCE = {
  source: { kind: "builtin" as const, extension: "secrets" },
  trust: "trusted" as const,
  authz: "write" as const,
};

const READ_GOVERNANCE = { ...SECRET_GOVERNANCE, authz: "read" as const };

const SECRET_HANDLE_ANY = /\{\{secret:[a-zA-Z0-9_-]+:[a-zA-Z0-9_.-]+\}\}/;
const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
const MAX_HTTP_TIMEOUT_MS = 120_000;
const MAX_HTTP_BODY_CHARS = 64 * 1024;

export type SecretToolDeps = {
  readonly vault: SecretInjectionVault;
  /** Injectable fetch for offline tests; defaults to the global fetch. */
  readonly fetchImpl?: typeof fetch;
  /** `requestedBy` recorded on injection requests (default "agent"). */
  readonly requestedBy?: string;
  /** Optional SSE hub: broadcasts secret.injection.requested / secret.injection.resolved. */
  readonly hub?: { readonly broadcast: (event: "secret.injection.requested" | "secret.injection.resolved", data: unknown) => void };
};

function success(payload: unknown, details: Record<string, string | number | boolean | null> = {}): ToolExecutionResult {
  const text = JSON.stringify(payload, null, 2);
  return {
    output: [{ type: "text", text: text.length > 24_000 ? `${text.slice(0, 24_000)}\n…[truncated]` : text }],
    ...(Object.keys(details).length === 0 ? {} : { details }),
  };
}

function failure(code: string, message: string): ToolExecutionResult {
  return {
    isError: true,
    output: [{ type: "text", text: `${code}: ${message}` }],
    details: { code },
    diagnostics: [{ severity: "error", code, message }],
  };
}

function codeOf(error: unknown, fallback: string): string {
  const code = (error as { code?: unknown })?.code;
  return typeof code === "string" ? code : fallback;
}

export function createSecretTools(deps: SecretToolDeps): GovernedTool[] {
  const fetchImpl = deps.fetchImpl ?? fetch;

  const requestSecretInjection = defineTool({
    name: "request_secret_injection",
    description:
      "Ask the owner to provide credentials through the secure injection dialog. Suspends the task "
      + "timeout while the owner fills the form. Returns ONLY opaque handles "
      + "({{secret:<id>:<field>}}) bound to the allowed domains — never plaintext. Use the handles "
      + "with browser_type (usage 'browser'/'both') or http_request (usage 'http'/'both').",
    parameters: obj({
      purpose: str({ minLength: 1, maxLength: 500, description: "Why the credential is needed, shown to the owner" }),
      targetDomains: arr(str({ minLength: 1, maxLength: 253 }), {
        minItems: 1,
        maxItems: 10,
        description: "Hostnames the credential may be injected into (exact or subdomain match), e.g. [\"example.com\"]",
      }),
      usage: union([lit("browser"), lit("http"), lit("both")], {
        description: "Where the secret may be used: browser_type, http_request, or both",
      }),
      fields: arr(obj({
        key: str({ minLength: 1, maxLength: 64, description: "Field key, e.g. username / password / token" }),
        label: str({ minLength: 1, maxLength: 120, description: "Human label shown in the dialog" }),
        secret: bool({ description: "true for password/token fields (masked input); false for plain fields like username" }),
        placeholder: opt(str({ maxLength: 200 })),
        required: opt(bool()),
      }), { minItems: 1, maxItems: 10, description: "Fields the owner must fill" }),
      timeoutMs: opt(int({ minimum: 5_000, maximum: 600_000, description: "How long to wait for the owner (default 300000)" })),
    }),
    replay: "unsafe",
    execute: async (args) => {
      let created: ReturnType<SecretInjectionVault["createInjectionRequest"]>;
      try {
        created = deps.vault.createInjectionRequest({
          purpose: args.purpose,
          targetDomains: args.targetDomains,
          usage: args.usage as SecretUsageScope,
          fields: args.fields as SecretFieldSpec[],
          requestedBy: deps.requestedBy ?? "agent",
          allowPersist: true,
          ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
        });
      } catch (error) {
        return failure(codeOf(error, "SECRET_REQUEST_FAILED"), error instanceof Error ? error.message : String(error));
      }
      const { request, outcome } = created;
      deps.hub?.broadcast("secret.injection.requested", { request });
      // The vault's outcome promise always resolves (submit/cancel/timeout), never rejects.
      const result = await outcome;
      deps.hub?.broadcast("secret.injection.resolved", { requestId: request.id, status: result.status });
      if (result.status === "submitted") {
        return success({
          status: "submitted",
          secretId: result.secretId,
          targetDomains: result.secret.targetDomains,
          usage: result.secret.usage,
          persisted: result.secret.persisted,
          handles: result.handles,
        });
      }
      return success({ status: result.status });
    },
  });

  const listAvailableSecrets = defineTool({
    name: "list_available_secrets",
    description:
      "List credentials already stored in the server-side vault (metadata only: id, purpose, allowed "
      + "domains, field keys — never plaintext), plus the {{secret:...}} handle templates you can "
      + "reuse in browser_type or http_request.",
    parameters: obj({
      domain: opt(str({ minLength: 1, maxLength: 253, description: "Only secrets allowed on this hostname" })),
      usage: opt(union([lit("browser"), lit("http"), lit("both")], { description: "Only secrets usable in this channel" })),
    }),
    replay: "safe",
    execute: async (args) => {
      try {
        const items = deps.vault.listMetadata({
          ...(args.domain === undefined ? {} : { domain: args.domain }),
          ...(args.usage === undefined ? {} : { usage: args.usage as "browser" | "http" }),
        });
        const secrets = items.map((item) => ({
          ...item,
          handles: Object.fromEntries(item.fieldKeys.map((key) => [key, deps.vault.getHandle(item.id, key)])),
        }));
        return success({ secrets }, { count: secrets.length });
      } catch (error) {
        return failure(codeOf(error, "SECRET_LIST_FAILED"), error instanceof Error ? error.message : String(error));
      }
    },
  });

  const httpRequest = defineTool({
    name: "http_request",
    description:
      "Governed HTTP client with SSRF protection and blind secret injection. headers/body (and the "
      + "URL) may embed {{secret:<id>:<field>}} handles; each resolves only when the target hostname "
      + "is allowed for that secret and usage permits 'http'. Any echoed secret in the response or "
      + "error is scrubbed to [REDACTED_SECRET] before returning.",
    parameters: obj({
      url: str({ minLength: 1, maxLength: 4096, description: "Absolute http(s) URL" }),
      method: opt(str({ maxLength: 16, description: "HTTP method, default GET" })),
      headers: opt(map(str(), { description: "Header name → value; values may embed {{secret:...}} handles" })),
      body: opt(str({ maxLength: 1_000_000, description: "Request body text; may embed {{secret:...}} handles" })),
      timeoutMs: opt(int({ minimum: 1_000, maximum: MAX_HTTP_TIMEOUT_MS, description: "Request timeout (default 30000, max 120000)" })),
    }),
    replay: "unsafe",
    execute: async (args) => {
      let url: URL;
      try {
        url = assertSafeBrowserUrl(args.url);
      } catch (error) {
        return failure(codeOf(error, "SSRF_BLOCKED"), error instanceof Error ? error.message : String(error));
      }
      let targetHost = url.hostname;
      const matchedSecretValues: string[] = [];
      const resolveText = (text: string): string => {
        if (!SECRET_HANDLE_ANY.test(text)) return text;
        const resolved = deps.vault.resolveHandlesInText(text, { targetHost, usage: "http" });
        matchedSecretValues.push(...resolved.matchedSecretValues);
        return resolved.resolved;
      };
      const scrub = (text: string): string => deps.vault.scrubSecrets(text, matchedSecretValues);

      try {
        // Handles inside the URL itself resolve too; the resolved URL is re-checked so an injected
        // value can never smuggle the request to a different (or internal) host. It must also not
        // change the hostname — a resolved value sitting in the authority (e.g. userinfo) could
        // otherwise redirect the request, carrying the plaintext to a host the secret disallows.
        const resolvedUrl = resolveText(args.url);
        const resolved = assertSafeBrowserUrl(resolvedUrl);
        if (resolved.hostname !== targetHost) {
          return failure("SECRET_DOMAIN_MISMATCH", "The resolved URL points at a different host than requested.");
        }
        url = resolved;
        targetHost = resolved.hostname;

        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(args.headers ?? {})) {
          headers[name] = resolveText(value);
        }

        const body = args.body === undefined ? undefined : resolveText(args.body);
        const timeoutMs = Math.min(
          Math.max(1_000, Math.trunc(args.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS)),
          MAX_HTTP_TIMEOUT_MS,
        );
        const response = await fetchImpl(url.toString(), {
          method: (args.method ?? "GET").toUpperCase(),
          headers,
          ...(body === undefined ? {} : { body }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const responseHeaders: Record<string, string> = {};
        response.headers.forEach((value, name) => {
          responseHeaders[name] = value;
        });
        const rawBody = await response.text();
        const truncated = rawBody.length > MAX_HTTP_BODY_CHARS;
        const bodyText = scrub(truncated ? `${rawBody.slice(0, MAX_HTTP_BODY_CHARS)}\n…[truncated]` : rawBody);
        const payload = {
          ok: response.ok,
          status: response.status,
          statusText: scrub(response.statusText),
          headers: Object.fromEntries(
            Object.entries(responseHeaders).map(([name, value]) => [name, scrub(value)]),
          ),
          body: bodyText,
          ...(truncated ? { truncated: true } : {}),
        };
        return success(payload, { status: response.status });
      } catch (error) {
        const code = codeOf(error, "HTTP_REQUEST_FAILED");
        const message = error instanceof Error ? error.message : String(error);
        return failure(code, scrub(message));
      }
    },
  });

  return [
    { ...requestSecretInjection, governance: SECRET_GOVERNANCE },
    { ...listAvailableSecrets, governance: READ_GOVERNANCE },
    { ...httpRequest, governance: SECRET_GOVERNANCE },
  ];
}

/** Ready-to-install extension wrapper around {@link createSecretTools}. */
export function createSecretsExtension(deps: SecretToolDeps): Extension {
  return defineExtension({
    name: "secrets",
    tools: createSecretTools(deps),
  });
}
