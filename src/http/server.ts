import { existsSync } from "node:fs";
import { resolve } from "node:path";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { WebConfig } from "../config.js";
import type { ApprovalDecision, ApprovalService } from "../approvals/index.js";
import type { SubagentManager } from "../subagents/index.js";
import type { UsageLedger, UsageRange, UsageSource } from "../usage/index.js";
import { ReminderError, type ReminderStore } from "../reminders.js";
import type { SqliteRoutineStore } from "../routines/store.js";
import type { WatchersRuntime } from "../watchers/index.js";
import type { WatchersConfig } from "../watchers/protocol.js";
import type { SqliteWatchStore } from "../watchers/store.js";
import { DEFAULT_WATCH_DIGEST_TIME, DEFAULT_WATCH_QUIET_HOURS, DEFAULT_WATCH_TIMEZONE } from "../watchers/triage.js";
import { ModelSelectionError, type ModelSelectionService } from "../model-control.js";
import { ConnectorError, connectorCode, safeConnectorMessage } from "../connectors/errors.js";
import type { ConnectorService } from "../connectors/service.js";
import { McpOAuthServiceError, type McpOAuthService } from "../mcp-oauth-service.js";
import { ModelConfigError } from "../model-config/index.js";
import type {
  ModelConfigApi,
  ModelRoutingConfig,
  ProviderCreateInput,
  ProviderTestInput,
  ProviderUpdateInput,
} from "../model-config/types.js";

import type { EventHub } from "./events.js";
import type { WebRequestStore } from "./store.js";
import type { RequestWorker, WebAgent } from "./worker.js";

/**
 * Fastify composition for the web adapter.
 *
 * The adapter is one owner and one conversation: it exposes auth, message submission/history,
 * abort, the model catalog and an SSE stream. It never reaches into durable storage directly; the
 * agent offers `reply()` and the read-only `history()`.
 */

export type WebServerOptions = {
  readonly config: WebConfig;
  readonly ownerId: string;
  readonly version: string;
  readonly store: WebRequestStore;
  readonly hub: EventHub;
  readonly worker: RequestWorker;
  readonly agent: WebAgent;
  readonly modelService: ModelSelectionService;
  /** Multi-vendor provider registry; when absent the provider routes answer 404. */
  readonly modelConfig?: ModelConfigApi;
  readonly modelVersion: () => number;
  readonly connectors?: ConnectorService;
  readonly mcpOAuth?: McpOAuthService;
  readonly approvals?: ApprovalService;
  readonly subagents?: Pick<SubagentManager, "listSnapshots" | "cancel">;
  readonly usageLedger?: UsageLedger;
  readonly usageContextInfo?: () => {
    readonly resolveContextWindow: (provider: string, modelId: string) => number | null;
    readonly activeModel: { readonly provider: string; readonly modelId: string; readonly contextWindow: number | null };
  };
  readonly routines?: {
    readonly store: SqliteRoutineStore;
    readonly paused?: boolean;
  };
  readonly watchers?: {
    readonly store: SqliteWatchStore;
    readonly runtime?: Pick<WatchersRuntime, "flushDigest">;
    readonly config: WatchersConfig;
  };
  readonly reminders?: ReminderStore;
  readonly log?: (line: string) => void;
};

export type ErrorBody = { readonly error: { readonly code: string; readonly message: string } };

function errorBody(code: string, message: string): ErrorBody {
  return { error: { code, message } };
}

/**
 * CORS headers for a hijacked response. `reply.hijack()` hands the socket to the route, so
 * `@fastify/cors` never sees the response and cannot add `Access-Control-Allow-Origin`. Echo the
 * request origin only when the same `WEB_ALLOWED_ORIGINS` allowlist accepts it.
 */
function hijackCorsHeaders(
  origin: string | undefined,
  allowedOrigins: readonly string[],
): Record<string, string> {
  const headers: Record<string, string> = { Vary: "Origin" };
  if (origin !== undefined && origin !== "" && allowedOrigins.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function connectorStatus(code: string): number {
  if (code === "CONNECTOR_NOT_FOUND") return 404;
  if (code === "CONNECTOR_INVALID_PROVIDER" || code === "CONNECTOR_INVALID_SLUG"
    || code === "CONNECTOR_INVALID_INPUT" || code === "CONNECTOR_OAUTH_STATE_INVALID") return 400;
  if (code === "CONNECTOR_ALREADY_EXISTS" || code === "CONNECTOR_NOT_CONNECTED"
    || code === "CONNECTOR_OAUTH_DISABLED" || code === "CONNECTOR_NOT_CONFIGURED"
    || code === "CONNECTOR_SECRET_MISSING" || code === "CONNECTOR_SECRET_UNREADABLE"
    || code === "CONNECTOR_MASTER_KEY_INVALID") return 409;
  if (code.startsWith("CONNECTOR_UPSTREAM_") || code === "CONNECTOR_RATE_LIMITED"
    || code === "CONNECTOR_SCOPE_DENIED" || code === "CONNECTOR_AUTH_EXPIRED"
    || code === "CONNECTOR_OAUTH_EXCHANGE_FAILED") return 502;
  return 500;
}

function connectorReply(error: unknown, reply: FastifyReply) {
  const code = connectorCode(error);
  const message = error instanceof ConnectorError ? error.message : safeConnectorMessage(code);
  return reply.code(connectorStatus(code)).send(errorBody(code, message));
}

function mcpOAuthReply(error: unknown, reply: FastifyReply) {
  if (error instanceof McpOAuthServiceError) {
    return reply.code(error.httpStatus).send(errorBody(error.code, error.message));
  }
  return reply.code(502).send(errorBody("MCP_OAUTH_FAILED", "MCP OAuth sign-in failed"));
}

function isSafeRedirectUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password || parsed.hash) return false;
    if (parsed.protocol === "https:") return true;
    return parsed.protocol === "http:"
      && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]" || parsed.hostname === "::1");
  } catch {
    return false;
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character] ?? character);
}

function htmlPage(title: string, detail: string): string {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<title>${escapeHtml(title)}</title><body style="font-family:system-ui,sans-serif;padding:2rem;line-height:1.6">`
    + `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p></body></html>`;
}

/**
 * The OAuth success page. By default it simply stays in the browser. Only when the operator sets
 * `CONNECTOR_OAUTH_RETURN_URL` does it offer — and automatically follow — the app URL; the URL
 * carries the slug and status only, never a token.
 */
function oauthSuccessPage(returnUrl: string | undefined, slug: string, provider: string): string {
  const detail = `${provider} 连接已保存，可以关闭此页面并返回 Aster。`;
  if (returnUrl === undefined) return htmlPage("授权成功", detail);
  const target = new URL(returnUrl);
  target.searchParams.set("slug", slug);
  target.searchParams.set("status", "connected");
  const href = escapeHtml(target.toString());
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta http-equiv="refresh" content="0;url=${href}">`
    + `<title>授权成功</title><body style="font-family:system-ui,sans-serif;padding:2rem;line-height:1.6">`
    + `<h1>授权成功</h1><p>${escapeHtml(detail)}</p>`
    + `<p><a href="${href}" style="display:inline-block;padding:.6rem 1rem;border-radius:.5rem;background:#2563eb;color:#fff;text-decoration:none">返回 Aster</a></p>`
    + `</body></html>`;
}

/** Shape of the `req_...` ids the store generates; a malformed path is a client error, not a 404 hunt. */
const REQUEST_ID = /^req_[A-Za-z0-9_-]{16}$/;

function readLimit(raw: unknown): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) return undefined;
  return value;
}

export async function createWebServer(options: WebServerOptions): Promise<FastifyInstance> {
  const log = options.log ?? ((line: string) => console.error(line));
  const { config, agent, store, hub, worker, modelService } = options;
  const app = Fastify({
    logger: false,
    // Large enough that an over-limit text still reaches the route and gets TEXT_TOO_LONG
    // instead of a transport-level 413; genuinely huge bodies are still refused.
    bodyLimit: 1024 * 1024,
    trustProxy: config.trustProxy,
  });

  await app.register(helmet, {
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: "cross-origin" },
  });
  await app.register(cors, {
    origin(origin, callback) {
      // Same-origin requests (and non-browser clients) send no Origin header and need no CORS.
      if (origin === undefined || origin === "") return callback(null, true);
      callback(null, config.allowedOrigins.includes(origin));
    },
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Authorization", "Content-Type", "Cache-Control", "Last-Event-ID", "X-Aster-Client"],
    maxAge: 600,
  });
  // The route config enables the limiter; the shared error handler turns its 429 into the API's
  // own `{ error: { code, message } }` envelope.
  await app.register(rateLimit, { global: false });

  // No password, no bearer token (spec 02): the transport boundary is the loopback bind plus
  // EasyTier network membership (network_name + network_secret). There is no credential to steal,
  // but a malicious page open in the owner's browser can still fire simple bodyless POSTs at the
  // local forward URL. Browsers always attach Origin to cross-site POSTs,
  // so a mutating request carrying an untrusted one is rejected; non-browser clients send none
  // and are unaffected. Reads stay open: they are CSRF-safe by method.
  app.addHook("preHandler", async (request, reply) => {
    if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") return;
    const origin = request.headers.origin;
    if (origin === undefined || origin === "") return;
    // Same-origin browser traffic (the hosted web UI at whatever tailnet name the operator uses)
    // carries an Origin whose host matches the request's Host; anything else must be explicitly
    // allowlisted (capacitor/tauri WebView origins) or it is cross-site by definition. "null"
    // origins come from sandboxed frames — a classic CSRF vector — so they are NOT exempt.
    let sameOrigin = false;
    try {
      const host = request.headers.host ?? "";
      sameOrigin = host !== "" && new URL(origin).host === host;
    } catch {
      sameOrigin = false;
    }
    if (!sameOrigin && !config.allowedOrigins.includes(origin)) {
      return reply.code(403).send(errorBody("FORBIDDEN", "跨站来源被拒绝"));
    }
  });

  // Custom-header proof (spec 02 hardening): mutating requests must carry X-Aster-Client. Browsers
  // cannot attach custom headers to cross-site simple requests, and the CORS preflight only passes
  // for allowlisted origins — so even a DNS-rebinding origin whose Host matches (slipping the
  // same-origin check above) cannot mutate. Non-browser clients add the header trivially. Reads
  // stay open: they are CSRF-safe by method.
  app.addHook("preHandler", async (request, reply) => {
    if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") return;
    const marker = request.headers["x-aster-client"];
    if (typeof marker !== "string" || marker === "") {
      return reply.code(403).send(errorBody("FORBIDDEN", "缺少客户端标记"));
    }
  });

  app.setErrorHandler((error, _request, reply) => {
    const typed = error as { statusCode?: number; code?: unknown; validation?: unknown };
    const status = typed.statusCode ?? 500;
    const code = typed.code;
    if (status === 429 || code === "FST_ERR_RATE_LIMIT") {
      return reply.code(429).send(errorBody("RATE_LIMITED", "尝试过于频繁，请稍后再试"));
    }
    if (status === 413) return reply.code(413).send(errorBody("PAYLOAD_TOO_LARGE", "请求体过大"));
    if (typed.validation !== undefined || status === 400) {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "请求参数不合法"));
    }
    log(`HTTP ${status}: ${code === undefined ? "request failed" : String(code)}`);
    return reply.code(500).send(errorBody("INTERNAL_ERROR", "服务内部错误"));
  });

  // ---------------------------------------------------------------- health
  app.get("/api/v1/health", async () => ({ ok: true, version: options.version, serverTime: new Date().toISOString(), latestEventId: hub.latestEventId() }));

  // -------------------------------------------------------------- messages
  app.post("/api/v1/messages", async (request, reply) => {
    const body = request.body as { clientMessageId?: unknown; text?: unknown } | undefined;
    const clientMessageId = body?.clientMessageId;
    const text = body?.text;
    if (typeof clientMessageId !== "string" || clientMessageId.length < 1 || clientMessageId.length > 200) {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "请求参数不合法"));
    }
    if (typeof text !== "string" || text.trim() === "") {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "请求参数不合法"));
    }
    if (text.length > 32_000) {
      return reply.code(400).send(errorBody("TEXT_TOO_LONG", "消息过长，最多 32000 个字符"));
    }
    const { row, created } = store.enqueue(clientMessageId, text);
    if (created) {
      hub.broadcast("request.queued", { requestId: row.request_id, clientMessageId });
      hub.broadcast("queue.changed", { items: store.listQueued() });
      worker.notify();
    }
    return reply.code(202).send({ requestId: row.request_id, status: row.status });
  });

  app.get("/api/v1/queue", async () => ({ items: store.listQueued() }));

  app.get("/api/v1/messages", async (request, reply) => {
    const query = request.query as { before?: unknown; limit?: unknown };
    const limit = query.limit === undefined ? 30 : readLimit(query.limit);
    if (limit === undefined) return reply.code(400).send(errorBody("INVALID_REQUEST", "请求参数不合法"));
    let before: string | undefined;
    if (query.before !== undefined) {
      if (typeof query.before !== "string" || !/^[1-9]\d*$/.test(query.before)) {
        return reply.code(400).send(errorBody("INVALID_REQUEST", "请求参数不合法"));
      }
      before = query.before;
    }
    try {
      const page = await agent.history({ ...(before === undefined ? {} : { before }), limit });
      return {
        ...page,
        messages: page.messages.map((message) => message.requestId === null
          ? message
          : { ...message, clientMessageId: store.clientMessageId(message.requestId) ?? null }),
      };
    } catch (error) {
      if ((error as { code?: unknown }).code === "INVALID_REQUEST") {
        return reply.code(400).send(errorBody("INVALID_REQUEST", "请求参数不合法"));
      }
      throw error;
    }
  });

  app.post("/api/v1/requests/:requestId/abort", async (request, reply) => {
    const { requestId } = request.params as { requestId: string };
    const result = worker.abort(requestId);
    if (!result.ok) {
      return result.reason === "not_found"
        ? reply.code(404).send(errorBody("REQUEST_NOT_FOUND", "没有找到该请求"))
        : reply.code(409).send(errorBody("REQUEST_NOT_ACTIVE", "请求已结束"));
    }
    return { requestId, status: "aborted" };
  });

  app.post("/api/v1/requests/:requestId/steer", async (request, reply) => {
    const { requestId } = request.params as { requestId: string };
    const body = request.body as { clientMessageId?: unknown; text?: unknown } | undefined;
    const clientMessageId = body?.clientMessageId;
    const text = body?.text;
    if (typeof clientMessageId !== "string" || clientMessageId.length < 1 || clientMessageId.length > 200) {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "请求参数不合法"));
    }
    if (typeof text !== "string" || text.trim() === "") {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "请求参数不合法"));
    }
    if (text.length > 32_000) {
      return reply.code(400).send(errorBody("TEXT_TOO_LONG", "消息过长，最多 32000 个字符"));
    }
    const result = await worker.steer(requestId, clientMessageId, text);
    if (!result.ok) {
      return result.reason === "no_active_request"
        ? reply.code(409).send(errorBody("NO_ACTIVE_REQUEST", "没有正在运行的请求"))
        : reply.code(409).send(errorBody("REQUEST_NOT_ACTIVE", "请求不是当前运行的请求"));
    }
    return reply.code(202).send({ steerId: result.steerId, requestId, status: "accepted" });
  });

  app.post("/api/v1/requests/:requestId/promote", async (request, reply) => {
    const { requestId } = request.params as { requestId: string };
    if (!REQUEST_ID.test(requestId)) {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "请求参数不合法"));
    }
    const result = await worker.promote(requestId);
    if (!result.ok) {
      return reply.code(409).send({
        error: {
          code: "QUEUE_ITEM_NOT_QUEUED",
          message: "消息已不在队列中，请刷新队列",
          requestStatus: result.requestStatus,
        },
      });
    }
    return reply.code(202).send(result.mode === "steered"
      ? { requestId, mode: "steered", steerId: result.steerId }
      : { requestId, mode: "started" });
  });

  // ---------------------------------------------------------------- models
  app.get("/api/v1/models", async () => modelService.catalog());

  app.post("/api/v1/models/select", async (request, reply) => {
    const body = request.body as { action?: unknown; modelId?: unknown; provider?: unknown } | undefined;
    const action = body?.action;
    if (action !== "select" && action !== "primary") {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "请求参数不合法"));
    }
    try {
      if (action === "select") {
        if (typeof body?.modelId !== "string" || body.modelId === "") {
          return reply.code(400).send(errorBody("INVALID_REQUEST", "请求参数不合法"));
        }
        // Dynamic-provider selections carry their provider id; the legacy scope omits it.
        const provider = typeof body?.provider === "string" && body.provider !== "" ? body.provider : undefined;
        modelService.select(body.modelId, provider);
      } else {
        modelService.primary();
      }
    } catch (error) {
      if (error instanceof ModelSelectionError) {
        const mapping: Record<typeof error.code, readonly [number, string]> = {
          MODEL_NOT_FOUND: [404, "没有找到该模型"],
          MODEL_OUT_OF_SCOPE: [422, "该模型不在可切换范围内"],
          MODEL_SWITCH_DISABLED: [409, "当前配置未启用模型切换"],
          SELECTION_WRITE_FAILED: [500, "模型选择保存失败"],
        };
        const [status, message] = mapping[error.code];
        return reply.code(status).send(errorBody(error.code, message));
      }
      throw error;
    }
    const running = store.active() !== undefined;
    return { ...modelService.catalog(), effective: running ? "next_request" : "immediate" };
  });

  // ------------------------------------------------------ provider config
  // The multi-vendor registry owns these routes; its typed errors carry their HTTP status and
  // everything else is one generic 500 — provider internals and credentials never leave the log.
  const modelConfig = options.modelConfig;
  const modelConfigUnavailable = (reply: FastifyReply) =>
    reply.code(404).send(errorBody("MODEL_CONFIG_UNAVAILABLE", "model configuration is not available"));
  const modelConfigReply = (error: unknown, reply: FastifyReply) => {
    if (error instanceof ModelConfigError) {
      return reply.code(error.statusCode).send(errorBody(error.code, error.message));
    }
    log(`Model config request failed: ${error instanceof Error ? error.message : String(error)}`);
    return reply.code(500).send(errorBody("MODEL_CONFIG_FAILED", "模型配置操作失败"));
  };
  const isBodyObject = (body: unknown): body is Record<string, unknown> =>
    typeof body === "object" && body !== null && !Array.isArray(body);

  app.get("/api/v1/provider-presets", async (_request, reply) => {
    if (modelConfig === undefined) return modelConfigUnavailable(reply);
    return { presets: modelConfig.presets() };
  });

  app.get("/api/v1/providers", async (_request, reply) => {
    if (modelConfig === undefined) return modelConfigUnavailable(reply);
    // ProviderRecordView already masks credentials; views leave the service, never raw records.
    return { items: modelConfig.listProviders() };
  });

  app.post("/api/v1/providers", async (request, reply) => {
    if (modelConfig === undefined) return modelConfigUnavailable(reply);
    if (!isBodyObject(request.body)) {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "请求参数不合法"));
    }
    try {
      const provider = await modelConfig.createProvider(request.body as ProviderCreateInput);
      return reply.code(201).send({ provider });
    } catch (error) {
      return modelConfigReply(error, reply);
    }
  });

  app.patch("/api/v1/providers/:id", async (request, reply) => {
    if (modelConfig === undefined) return modelConfigUnavailable(reply);
    if (!isBodyObject(request.body)) {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "请求参数不合法"));
    }
    const { id } = request.params as { id: string };
    try {
      const provider = await modelConfig.updateProvider(id, request.body as ProviderUpdateInput);
      return { provider };
    } catch (error) {
      return modelConfigReply(error, reply);
    }
  });

  app.delete("/api/v1/providers/:id", async (request, reply) => {
    if (modelConfig === undefined) return modelConfigUnavailable(reply);
    const { id } = request.params as { id: string };
    try {
      await modelConfig.deleteProvider(id);
      return reply.code(204).send();
    } catch (error) {
      return modelConfigReply(error, reply);
    }
  });

  // Dry-run connectivity probe of a draft: nothing is persisted, diagnostics stay 200.
  app.post("/api/v1/providers/test", async (request, reply) => {
    if (modelConfig === undefined) return modelConfigUnavailable(reply);
    if (!isBodyObject(request.body)) {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "请求参数不合法"));
    }
    try {
      return await modelConfig.testProvider(request.body as ProviderTestInput);
    } catch (error) {
      return modelConfigReply(error, reply);
    }
  });

  // Connectivity probe of a saved provider, using its stored credential server-side only.
  app.post("/api/v1/providers/:id/test", async (request, reply) => {
    if (modelConfig === undefined) return modelConfigUnavailable(reply);
    const { id } = request.params as { id: string };
    const body = request.body as { modelId?: unknown } | undefined;
    const modelId = typeof body?.modelId === "string" && body.modelId !== "" ? body.modelId : undefined;
    try {
      return await modelConfig.testSavedProvider(id, modelId);
    } catch (error) {
      return modelConfigReply(error, reply);
    }
  });

  app.post("/api/v1/providers/:id/models/refresh", async (request, reply) => {
    if (modelConfig === undefined) return modelConfigUnavailable(reply);
    const { id } = request.params as { id: string };
    try {
      return await modelConfig.refreshProviderModels(id);
    } catch (error) {
      return modelConfigReply(error, reply);
    }
  });

  app.get("/api/v1/model-routing", async (_request, reply) => {
    if (modelConfig === undefined) return modelConfigUnavailable(reply);
    return modelConfig.routing();
  });

  app.put("/api/v1/model-routing", async (request, reply) => {
    if (modelConfig === undefined) return modelConfigUnavailable(reply);
    if (!isBodyObject(request.body)) {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "请求参数不合法"));
    }
    try {
      const update = await modelConfig.setRouting(request.body as ModelRoutingConfig);
      // Same running-state rule as /models/select: a request in flight keeps its model; the
      // new routing takes effect on the next request.
      const running = store.active() !== undefined;
      return { ...update, effective: running ? "next_request" : "immediate" };
    } catch (error) {
      return modelConfigReply(error, reply);
    }
  });

  // ------------------------------------------------------------- connectors
  const connectorView = (connection: {
    readonly id: string; readonly provider: string; readonly slug: string; readonly status: string;
    readonly accountLabel: string | null; readonly scopes: readonly string[];
    readonly createdAt: string; readonly updatedAt: string; readonly lastErrorCode: string | null;
  }) => ({
    id: connection.id,
    provider: connection.provider,
    slug: connection.slug,
    status: connection.status,
    accountLabel: connection.accountLabel,
    scopes: connection.scopes,
    createdAt: connection.createdAt,
    updatedAt: connection.updatedAt,
    lastErrorCode: connection.lastErrorCode,
  });

  app.get("/api/v1/connectors", async (_request, reply) => {
    if (options.connectors === undefined) {
      return reply.code(503).send(errorBody("CONNECTORS_DISABLED", "connectors are not enabled"));
    }
    const { definitions, connections } = options.connectors.list();
    return { providers: definitions, connections: connections.map(connectorView) };
  });

  app.post("/api/v1/connectors", async (request, reply) => {
    if (options.connectors === undefined) {
      return reply.code(503).send(errorBody("CONNECTORS_DISABLED", "connectors are not enabled"));
    }
    const body = request.body as { provider?: unknown; slug?: unknown; command?: unknown; args?: unknown } | undefined;
    try {
      const result = options.connectors.create({
        provider: body?.provider,
        slug: body?.slug,
        ...(body?.command === undefined ? {} : { command: body.command }),
        ...(body?.args === undefined ? {} : { args: body.args }),
      });
      return reply.code(result.created ? 201 : 200).send({
        connection: connectorView(result.connection),
        created: result.created,
      });
    } catch (error) {
      return connectorReply(error, reply);
    }
  });

  app.delete("/api/v1/connectors/:slug", async (request, reply) => {
    if (options.connectors === undefined) {
      return reply.code(503).send(errorBody("CONNECTORS_DISABLED", "connectors are not enabled"));
    }
    const { slug } = request.params as { slug: string };
    try {
      await options.connectors.disconnect(slug);
      return reply.code(204).send();
    } catch (error) {
      return connectorReply(error, reply);
    }
  });

  app.post("/api/v1/connectors/:slug/oauth/start", async (request, reply) => {
    if (options.connectors === undefined) {
      return reply.code(503).send(errorBody("CONNECTORS_DISABLED", "connectors are not enabled"));
    }
    const { slug } = request.params as { slug: string };
    try {
      return await options.connectors.startOAuth(slug);
    } catch (error) {
      return connectorReply(error, reply);
    }
  });

  // Public by necessity: the provider redirects the browser here. The state row is one-time and
  // owner-bound; a replayed or unknown state is refused without revealing which one it was.
  app.get("/api/v1/connectors/oauth/callback", async (request, reply) => {
    reply.type("text/html; charset=utf-8");
    if (options.connectors === undefined) {
      return reply.code(503).send(htmlPage("连接器未启用", "服务器未启用连接器功能。"));
    }
    const query = request.query as { code?: unknown; state?: unknown; error?: unknown };
    if (typeof query.error === "string" && query.error !== "") {
      return reply.code(400).send(htmlPage("授权未完成", "授权被取消或被服务方拒绝，请重新发起授权。"));
    }
    if (typeof query.code !== "string" || typeof query.state !== "string") {
      return reply.code(400).send(htmlPage("授权未完成", "缺少必要的授权参数，请重新发起授权。"));
    }
    try {
      const connection = await options.connectors.completeOAuth(query.state, query.code);
      return reply.send(oauthSuccessPage(options.connectors.oauthReturnUrl, connection.slug, connection.provider));
    } catch (error) {
      const code = connectorCode(error);
      log(`Connector callback failed (${code})`);
      const message = error instanceof ConnectorError ? error.message : safeConnectorMessage(code);
      return reply.code(connectorStatus(code) === 502 ? 502 : 400)
        .send(htmlPage("授权未完成", `${code}: ${message}`));
    }
  });

  // ------------------------------------------------------------------ mcp oauth
  app.get("/api/v1/mcp/servers", async () => ({
    items: options.mcpOAuth === undefined ? [] : await options.mcpOAuth.listServers(),
  }));

  app.post("/api/v1/mcp/servers/:name/oauth/start", async (request, reply) => {
    if (options.mcpOAuth === undefined) {
      return reply.code(503).send(errorBody("MCP_OAUTH_DISABLED", "MCP OAuth 服务未启用"));
    }
    const { name } = request.params as { name: string };
    const body = request.body as { mode?: unknown; redirectUrl?: unknown } | undefined;
    const mode = body?.mode;
    if (mode !== undefined && mode !== "web" && mode !== "loopback") {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "无效的 OAuth 模式，仅支持 web 或 loopback"));
    }
    try {
      const server = options.mcpOAuth.getOAuthServer(name);
      let redirectUrl: string;
      if (typeof body?.redirectUrl === "string" && body.redirectUrl.trim() !== "") {
        const candidate = body.redirectUrl.trim();
        if (!isSafeRedirectUrl(candidate)) {
          return reply.code(400).send(errorBody("INVALID_REQUEST", "redirectUrl 必须为 https 或本机 loopback 地址"));
        }
        redirectUrl = candidate;
      } else if (mode === "loopback") {
        redirectUrl = server.auth.callbackUrl ?? `http://127.0.0.1:${server.auth.redirectPort}/callback`;
      } else if (server.auth.callbackUrl !== undefined) {
        redirectUrl = server.auth.callbackUrl;
      } else {
        const host = typeof request.headers.host === "string" && request.headers.host !== ""
          ? request.headers.host
          : `${config.host}:${config.port}`;
        const proto = request.protocol === "https" ? "https" : "http";
        redirectUrl = `${proto}://${host}/api/v1/mcp/oauth/callback`;
      }
      return await options.mcpOAuth.startSignIn(name, { redirectUrl });
    } catch (error) {
      return mcpOAuthReply(error, reply);
    }
  });

  app.get("/api/v1/mcp/oauth/callback", async (request, reply) => {
    reply.type("text/html; charset=utf-8");
    if (options.mcpOAuth === undefined) {
      return reply.code(503).send(htmlPage("MCP OAuth 未启用", "服务器未启用 MCP OAuth 功能。"));
    }
    const query = request.query as { code?: unknown; state?: unknown; iss?: unknown; error?: unknown };
    if (typeof query.error === "string" && query.error !== "") {
      return reply.code(400).send(htmlPage("MCP 授权未完成", "授权被取消或被服务方拒绝，请重新发起授权。"));
    }
    if (typeof query.code !== "string" || query.code === "" || typeof query.state !== "string" || query.state === "") {
      return reply.code(400).send(htmlPage("MCP 授权未完成", "缺少必要的授权参数，请重新发起授权。"));
    }
    try {
      const result = await options.mcpOAuth.completeCallback({
        state: query.state,
        code: query.code,
        ...(typeof query.iss === "string" && query.iss !== "" ? { iss: query.iss } : {}),
      });
      const detail = result.reconnected
        ? `MCP 服务 ${result.serverName} 授权成功并已重新连接（${result.toolCount} 个工具可用），可以关闭此页面并返回 Aster。`
        : `MCP 服务 ${result.serverName} 令牌已保存，可以关闭此页面并返回 Aster。`;
      return reply.send(htmlPage("MCP 授权成功", detail));
    } catch (error) {
      const code = error instanceof McpOAuthServiceError ? error.code : "MCP_OAUTH_FAILED";
      const status = error instanceof McpOAuthServiceError ? error.httpStatus : 502;
      log(`MCP OAuth callback failed (${code})`);
      const message = error instanceof McpOAuthServiceError ? error.message : "MCP 授权交换失败";
      return reply.code(status >= 500 ? 502 : 400).send(htmlPage("MCP 授权未完成", `${code}: ${message}`));
    }
  });

  app.post("/api/v1/mcp/servers/:name/oauth/complete", async (request, reply) => {
    if (options.mcpOAuth === undefined) {
      return reply.code(503).send(errorBody("MCP_OAUTH_DISABLED", "MCP OAuth 服务未启用"));
    }
    const { name } = request.params as { name: string };
    const body = request.body as { state?: unknown; redirectUrl?: unknown } | undefined;
    if (typeof body?.state !== "string" || body.state === ""
      || typeof body?.redirectUrl !== "string" || body.redirectUrl.trim() === "") {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "缺少 state 或 redirectUrl 参数"));
    }
    try {
      return await options.mcpOAuth.completePastedUrl({
        serverName: name,
        state: body.state,
        pastedUrl: body.redirectUrl.trim(),
      });
    } catch (error) {
      return mcpOAuthReply(error, reply);
    }
  });

  // ------------------------------------------------------------------ approvals
  app.get("/api/v1/approvals", async () => ({
    items: options.approvals?.listPending() ?? [],
  }));

  app.post("/api/v1/approvals/:approvalId/resolve", async (request, reply) => {
    if (options.approvals === undefined) {
      return reply.code(503).send(errorBody("APPROVALS_DISABLED", "审批服务未启用"));
    }
    const { approvalId } = request.params as { approvalId: string };
    const body = request.body as { decision?: unknown; reason?: unknown } | undefined;
    const decision = body?.decision;
    if (decision !== "approve_once" && decision !== "approve_similar" && decision !== "deny") {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "无效的审批决定"));
    }
    if (body?.reason !== undefined && (typeof body.reason !== "string" || body.reason.length > 1_000)) {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "审批说明不合法"));
    }
    const outcome = options.approvals.resolve(approvalId, {
      decision: decision as ApprovalDecision,
      ...(typeof body?.reason === "string" ? { reason: body.reason } : {}),
    });
    if (!outcome.ok) {
      return outcome.reason === "not_found"
        ? reply.code(404).send(errorBody("APPROVAL_NOT_FOUND", "没有找到该审批请求"))
        : reply.code(409).send(errorBody("APPROVAL_ALREADY_RESOLVED", "该审批请求已处理"));
    }
    return { approval: outcome.approval };
  });

  // ------------------------------------------------------------------ subagents
  app.get("/api/v1/subagents", async () => ({
    items: options.subagents?.listSnapshots() ?? [],
  }));

  app.post("/api/v1/subagents/:subagentId/cancel", async (request, reply) => {
    if (options.subagents === undefined) {
      return reply.code(503).send(errorBody("SUBAGENTS_DISABLED", "子任务服务未启用"));
    }
    const { subagentId } = request.params as { subagentId: string };
    const outcome = await options.subagents.cancel(subagentId);
    if (!outcome.ok) {
      return outcome.status === "not_found"
        ? reply.code(404).send(errorBody("SUBAGENT_NOT_FOUND", "没有找到该子任务"))
        : reply.code(409).send(errorBody("SUBAGENT_NOT_ACTIVE", "该子任务已结束"));
    }
    return { id: subagentId, status: outcome.status };
  });

  // ------------------------------------------------------------------ usage
  const VALID_USAGE_SOURCES = new Set<UsageSource>(["main", "subagent", "dreaming", "routine", "compaction"]);
  app.get("/api/v1/usage", async (request, reply) => {
    if (options.usageLedger === undefined) {
      return reply.code(503).send(errorBody("USAGE_DISABLED", "用量统计服务未启用"));
    }
    const query = request.query as { range?: unknown; model?: unknown; source?: unknown };
    const rawRange = query.range === undefined || query.range === "" ? "7d" : query.range;
    if (rawRange !== "1d" && rawRange !== "7d" && rawRange !== "30d") {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "无效的时间范围，仅支持 1d、7d 或 30d"));
    }
    const range: UsageRange = rawRange;
    const rawSource = query.source === undefined || query.source === "" ? undefined : query.source;
    if (rawSource !== undefined && (typeof rawSource !== "string" || !VALID_USAGE_SOURCES.has(rawSource as UsageSource))) {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "无效的来源筛选参数"));
    }
    const rawModel = query.model === undefined || query.model === "" ? undefined : query.model;
    if (rawModel !== undefined && (typeof rawModel !== "string" || rawModel.length > 200)) {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "无效的模型筛选参数"));
    }
    const ctxInfo = options.usageContextInfo?.();
    return options.usageLedger.querySummary(range, {
      ...(ctxInfo === undefined ? {} : ctxInfo),
      ...(rawModel === undefined ? {} : { model: rawModel }),
      ...(rawSource === undefined ? {} : { source: rawSource as UsageSource }),
    });
  });

  app.post("/api/v1/usage/budget", async (request, reply) => {
    if (options.usageLedger === undefined) {
      return reply.code(503).send(errorBody("USAGE_DISABLED", "用量统计服务未启用"));
    }
    const body = request.body as { dailyTokenBudget?: unknown } | undefined;
    const raw = body?.dailyTokenBudget;
    let normalized: number | null;
    if (raw === null || raw === 0) {
      normalized = null;
    } else if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0 && raw <= 1_000_000_000) {
      normalized = raw;
    } else {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "每日预警阈值必须为正整数或 null"));
    }
    return { budget: options.usageLedger.setDailyTokenBudget(normalized) };
  });

  // ------------------------------------------------------------------ automations
  const parsePositiveIntId = (raw: string): number | null => {
    if (!/^[1-9]\d*$/.test(raw)) return null;
    const value = Number(raw);
    return Number.isSafeInteger(value) ? value : null;
  };

  app.get("/api/v1/automations", async () => {
    const routineItems = options.routines === undefined
      ? []
      : options.routines.store.list(options.ownerId).map((item) => ({
          ...item,
          recentRuns: options.routines!.store.runs(item.id, 5),
        }));
    const watchersConfig = options.watchers?.config;
    const watcherItems = options.watchers === undefined
      ? []
      : options.watchers.store.list(options.ownerId);
    const digestItems = options.watchers === undefined
      ? []
      : options.watchers.store.queuedDigest(options.ownerId, 50);
    const reminderItems = options.reminders === undefined
      ? []
      : options.reminders.list(options.ownerId, { includeFinished: false, limit: 100 });
    return {
      routines: {
        enabled: options.routines !== undefined,
        paused: options.routines?.paused === true,
        items: routineItems,
      },
      watchers: {
        enabled: options.watchers !== undefined,
        quietHours: watchersConfig === undefined
          ? DEFAULT_WATCH_QUIET_HOURS
          : (watchersConfig.quietHours === undefined ? DEFAULT_WATCH_QUIET_HOURS : watchersConfig.quietHours),
        digestTime: watchersConfig?.digestTime ?? DEFAULT_WATCH_DIGEST_TIME,
        timezone: watchersConfig?.timezone ?? DEFAULT_WATCH_TIMEZONE,
        items: watcherItems,
        digest: {
          items: digestItems,
        },
      },
      reminders: {
        enabled: options.reminders !== undefined,
        items: reminderItems,
      },
    };
  });

  app.post("/api/v1/routines/:id/pause", async (request, reply) => {
    if (options.routines === undefined) {
      return reply.code(503).send(errorBody("ROUTINES_DISABLED", "定时任务服务未启用"));
    }
    const id = parsePositiveIntId((request.params as { id: string }).id);
    if (id === null) {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "无效的定时任务 ID"));
    }
    const existing = options.routines.store.get(id);
    if (existing === undefined || existing.chatId !== options.ownerId || existing.status === "stopped") {
      return reply.code(404).send(errorBody("ROUTINE_NOT_FOUND", "没有找到该定时任务"));
    }
    const updated = options.routines.store.setStatus(id, "paused");
    return { routine: { ...updated, recentRuns: options.routines.store.runs(id, 5) } };
  });

  app.post("/api/v1/routines/:id/resume", async (request, reply) => {
    if (options.routines === undefined) {
      return reply.code(503).send(errorBody("ROUTINES_DISABLED", "定时任务服务未启用"));
    }
    const id = parsePositiveIntId((request.params as { id: string }).id);
    if (id === null) {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "无效的定时任务 ID"));
    }
    const existing = options.routines.store.get(id);
    if (existing === undefined || existing.chatId !== options.ownerId || existing.status === "stopped") {
      return reply.code(404).send(errorBody("ROUTINE_NOT_FOUND", "没有找到该定时任务"));
    }
    const updated = options.routines.store.setStatus(id, "active");
    return { routine: { ...updated, recentRuns: options.routines.store.runs(id, 5) } };
  });

  app.post("/api/v1/routines/:id/run-now", async (request, reply) => {
    if (options.routines === undefined) {
      return reply.code(503).send(errorBody("ROUTINES_DISABLED", "定时任务服务未启用"));
    }
    const id = parsePositiveIntId((request.params as { id: string }).id);
    if (id === null) {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "无效的定时任务 ID"));
    }
    const existing = options.routines.store.get(id);
    if (existing === undefined || existing.chatId !== options.ownerId || existing.status === "stopped") {
      return reply.code(404).send(errorBody("ROUTINE_NOT_FOUND", "没有找到该定时任务"));
    }
    if (options.routines.paused === true) {
      return reply.code(409).send(errorBody("ROUTINE_PAUSED", "定时任务服务当前处于全局暂停状态"));
    }
    if (existing.status !== "active") {
      return reply.code(409).send(errorBody("ROUTINE_PAUSED", "该定时任务已暂停，请先恢复后再运行"));
    }
    const run = options.routines.store.enqueueManual(id, new Date());
    return { run };
  });

  app.delete("/api/v1/routines/:id", async (request, reply) => {
    if (options.routines === undefined) {
      return reply.code(503).send(errorBody("ROUTINES_DISABLED", "定时任务服务未启用"));
    }
    const id = parsePositiveIntId((request.params as { id: string }).id);
    if (id === null) {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "无效的定时任务 ID"));
    }
    const existing = options.routines.store.get(id);
    if (existing === undefined || existing.chatId !== options.ownerId) {
      return reply.code(404).send(errorBody("ROUTINE_NOT_FOUND", "没有找到该定时任务"));
    }
    options.routines.store.delete(id);
    return { deleted: true, id };
  });

  app.post("/api/v1/watchers/:id/stop", async (request, reply) => {
    if (options.watchers === undefined) {
      return reply.code(503).send(errorBody("WATCHERS_DISABLED", "监控任务服务未启用"));
    }
    const id = parsePositiveIntId((request.params as { id: string }).id);
    if (id === null) {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "无效的监控任务 ID"));
    }
    const stopped = options.watchers.store.stop(options.ownerId, id, new Date().toISOString());
    if (!stopped) {
      return reply.code(404).send(errorBody("WATCHER_NOT_FOUND", "没有找到运行中的监控任务"));
    }
    return { stopped: true, id };
  });

  app.post("/api/v1/watchers/digest/flush", async (_request, reply) => {
    if (options.watchers?.runtime === undefined) {
      return reply.code(503).send(errorBody("WATCHERS_DISABLED", "监控任务服务未启用"));
    }
    const result = await options.watchers.runtime.flushDigest(options.ownerId);
    return { count: result.count, text: result.text };
  });

  app.post("/api/v1/reminders/:id/cancel", async (request, reply) => {
    if (options.reminders === undefined) {
      return reply.code(503).send(errorBody("REMINDERS_DISABLED", "提醒服务未启用"));
    }
    const id = parsePositiveIntId((request.params as { id: string }).id);
    if (id === null) {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "无效的提醒 ID"));
    }
    try {
      const reminder = options.reminders.cancel(options.ownerId, id);
      return { reminder };
    } catch (error) {
      if (error instanceof ReminderError) {
        if (error.code === "REMINDER_NOT_FOUND") {
          return reply.code(404).send(errorBody(error.code, "没有找到该提醒"));
        }
        if (error.code === "REMINDER_NOT_CANCELLABLE") {
          return reply.code(409).send(errorBody(error.code, "该提醒已触发或无法取消"));
        }
      }
      throw error;
    }
  });

  // ------------------------------------------------------------------ SSE
  app.get("/api/v1/events", async (request, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
      ...hijackCorsHeaders(request.headers.origin, config.allowedOrigins),
    });
    res.flushHeaders?.();
    const active = store.active();
    // Cursor resume (spec 02 §3.2): Last-Event-ID header or ?after= picks up where the client
    // dropped. First-time clients carry no cursor and initialize from snapshot.latestEventId,
    // so they never get a backlog of stale notifications.
    const query = request.query as { after?: unknown };
    const headerCursor = request.headers["last-event-id"];
    const rawCursor = typeof query.after === "string" && /^\d+$/.test(query.after)
      ? query.after
      : (typeof headerCursor === "string" && /^\d+$/.test(headerCursor) ? headerCursor : undefined);
    const cursor = rawCursor === undefined ? undefined : Number(rawCursor);
    hub.add(res, [{
      event: "snapshot",
      data: {
        activeRequest: active === undefined ? null : {
          requestId: active.request_id,
          clientMessageId: active.client_message_id,
          status: "running",
          startedAt: active.started_at ?? active.created_at,
        },
        modelVersion: options.modelVersion(),
        queue: store.listQueued(),
        pendingApprovals: options.approvals?.listPending() ?? [],
        activeSubagents: options.subagents?.listSnapshots() ?? [],
        live: agent.liveSnapshot?.() ?? null,
        latestEventId: hub.latestEventId(),
      },
    }]);
    if (cursor !== undefined && cursor < hub.latestEventId()) {
      hub.replayAfter(res, cursor);
    }
  });

  // Zero-connection incremental poll (spec 02 §3.2): Android WorkManager fallback and desktop
  // recovery probes pull missed notification events without holding a long connection.
  app.get("/api/v1/events/poll", async (request, reply) => {
    const query = request.query as { after?: unknown };
    if (typeof query.after !== "string" || !/^\d+$/.test(query.after)) {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "请求参数不合法"));
    }
    const events = hub.storeEventsAfter(Number(query.after));
    return { latestEventId: hub.latestEventId(), events };
  });

  // --------------------------------------------------------------- static
  const staticRoot = resolve(config.staticDir);
  const hasStatic = existsSync(resolve(staticRoot, "index.html"));
  if (hasStatic) {
    await app.register(fastifyStatic, { root: staticRoot, prefix: "/" });
    log(`Static frontend: ${staticRoot}`);
  } else {
    log(`Static frontend not found at ${staticRoot}; API only. Run the web build to serve the UI.`);
  }

  app.setNotFoundHandler((request, reply) => {
    const path = request.url.split("?", 1)[0] ?? "";
    if (path.startsWith("/api/")) {
      return reply.code(404).send(errorBody("NOT_FOUND", "没有找到该接口"));
    }
    // SPA fallback: every non-API GET renders the one app.
    if (request.method === "GET" && hasStatic) {
      return reply.sendFile("index.html");
    }
    return reply.code(404).send(errorBody("NOT_FOUND", "没有找到该资源"));
  });

  return app;
}
