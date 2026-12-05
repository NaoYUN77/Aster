import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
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
import { McpManagerError, type McpManager } from "../mcp-manager.js";
import { SkillError, type SkillIndex } from "../skills.js";
import type { BrowserSessionManager, ScreencastFrame } from "../browser/session-manager.js";
import type { BrowserCursorTelemetry, BrowserHandoffResolveInput, BrowserHandoffView, BrowserInputEvent, BrowserStatusSnapshot } from "../browser/types.js";
import { acceptWebSocketUpgrade, rejectUpgrade, type WsConnection } from "../browser/ws-stream.js";
import type { SecretInjectionVault } from "../secrets/injection-vault.js";
import { ModelConfigError } from "../model-config/index.js";
import type {
  ModelConfigApi,
  ModelRoutingConfig,
  ProviderCreateInput,
  ProviderTestInput,
  ProviderUpdateInput,
} from "../model-config/types.js";
import {
  EVENT_KINDS,
  RuntimeError,
  type EventKind,
  type JsonValue,
  type RuntimeHost,
} from "../runtime/index.js";
import {
  ArtifactError,
  CheckpointError,
  TriggerRuleError,
  type CreateTriggerRuleInput,
  type UpdateTriggerRuleInput,
} from "../runtime/oneshot/index.js";
import {
  EVAL_FEEDBACK_TAGS,
  type EvalCaptureInput,
  type EvalCaptureStore,
  type EvalFeedbackTag,
} from "../evals/capture-store.js";

import type { EventHub } from "./events.js";

type BrowserScreenshotFn = () => Promise<{
  readonly mimeType: string;
  readonly data: string;
  readonly url: string;
  readonly title: string;
  readonly width: number;
  readonly height: number;
} | null>;
type BrowserSessionsLike = Pick<
  BrowserSessionManager,
  "status" | "dispatchInput" | "setMode" | "resetSession" | "addViewer" | "subscribe"
> & Partial<Pick<BrowserSessionManager, "addCursorListener" | "updateViewerWidth" | "navigateAction" | "stop" | "refreshFrame">>;
type BrowserHandoffsLike = {
  pendingHandoff(): BrowserHandoffView | null;
  resolve(handoffId: string, input: BrowserHandoffResolveInput): BrowserHandoffView;
  abortAll(reason?: string): void;
};
/** Canonical injection shape: the session manager and the handoff service as separate members. */
type BrowserServiceBundle = {
  readonly sessions: BrowserSessionsLike;
  readonly handoffs: BrowserHandoffsLike;
  readonly screenshot?: BrowserScreenshotFn;
};
/** Flat double shape: every member lives on one object (handoff ops optional). */
type FlatBrowserRuntime = BrowserSessionsLike & {
  readonly pendingHandoff?: () => BrowserHandoffView | null;
  readonly resolveHandoff?: (handoffId: string, input: BrowserHandoffResolveInput) => BrowserHandoffView;
  readonly abort?: () => void;
  readonly screenshot?: BrowserScreenshotFn;
};
import type { UiMessage } from "./projection.js";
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
  /** Runtime MCP server CRUD + hot reload; when absent the list route falls back to mcpOAuth. */
  readonly mcpManager?: McpManager;
  /** Installed skills index + its on/off flag; display and management routes. */
  readonly skills?: { readonly index: SkillIndex; readonly enabled: boolean };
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
  /**
   * Assembled browser feature; absent when AGENT_BROWSER_CDP is unset. Read routes answer with a
   * `{configured:false}` snapshot and mutating routes with 503 BROWSER_NOT_CONFIGURED.
   * The canonical shape is `{sessions, handoffs, screenshot?}`; a flat session-manager-like object
   * (sessions + handoff methods merged on one surface) is accepted for test doubles.
   */
  readonly browser?: BrowserServiceBundle | FlatBrowserRuntime;
  /** Blind secret injection vault; registered independently of the browser. */
  readonly secrets?: { readonly vault: SecretInjectionVault };
  /** v7 durable runtime host; when absent every /api/v1/runtime/* route answers 503. */
  readonly runtime?: RuntimeHost;
  /**
   * One-click eval capture (bad cases & golden set). `memoryDir` is the MemFS repository root;
   * `MEMORY.md` under it is read to enrich captures with a memory snapshot. When absent every
   * /api/v1/evals/* route answers 503.
   */
  readonly evals?: {
    readonly store: EvalCaptureStore;
    readonly memoryDir?: string;
  };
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

function mcpManagerReply(error: unknown, reply: FastifyReply) {
  if (error instanceof McpManagerError) {
    return reply.code(error.status).send(errorBody(error.code, error.message));
  }
  return reply.code(500).send(errorBody("MCP_FAILED", "MCP operation failed"));
}

function skillReply(error: unknown, reply: FastifyReply) {
  if (error instanceof SkillError) {
    const status = error.code === "SKILL_NOT_FOUND" ? 404 : error.code === "SKILL_TOO_LARGE" ? 413 : 400;
    return reply.code(status).send(errorBody(error.code, error.message));
  }
  return reply.code(500).send(errorBody("SKILL_FAILED", "skill operation failed"));
}

/** Map every runtime failure class onto the API's error envelope; foreign errors stay opaque. */
function runtimeReply(error: unknown, reply: FastifyReply) {
  if (error instanceof ArtifactError) {
    const status = error.code === "ARTIFACT_NOT_FOUND" ? 404
      : error.code === "ARTIFACT_PATH_INVALID" ? 400
      : error.code === "ARTIFACT_TOO_LARGE" ? 413 : 500;
    return reply.code(status).send(errorBody(error.code, error.message));
  }
  if (error instanceof CheckpointError) {
    const status = error.code === "CHECKPOINT_NOT_FOUND" ? 404
      : error.code === "CHECKPOINT_CONSUMED" || error.code === "CHECKPOINT_EXISTS" ? 409
      : error.code === "CHECKPOINT_PATH_INVALID" ? 400 : 500;
    return reply.code(status).send(errorBody(error.code, error.message));
  }
  if (error instanceof TriggerRuleError) {
    const status = error.code === "TRIGGER_RULE_NOT_FOUND" ? 404
      : error.code === "TRIGGER_RULE_EXISTS" ? 409
      : error.code === "TRIGGER_RULE_INVALID" ? 400 : 500;
    return reply.code(status).send(errorBody(error.code, error.message));
  }
  if (error instanceof RuntimeError) {
    const status = error.code.endsWith("_INPUT_INVALID") ? 400
      : error.code.endsWith("_NOT_FOUND") || error.code === "LEASE_NOT_HELD" ? 404
      : error.code.endsWith("_STATE_CONFLICT") || error.code === "FENCING_TOKEN_STALE" ? 409 : 500;
    return reply.code(status).send(errorBody(error.code, error.message));
  }
  return reply.code(500).send(errorBody("RUNTIME_FAILED", "runtime operation failed"));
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

  /** Masked OAuth-app view for one provider; the client secret never leaves the server. */
  app.get("/api/v1/connectors/:provider/oauth-config", async (request, reply) => {
    if (options.connectors === undefined) {
      return reply.code(503).send(errorBody("CONNECTORS_DISABLED", "connectors are not enabled"));
    }
    const { provider } = request.params as { provider: string };
    try {
      return await options.connectors.oauthConfig(provider);
    } catch (error) {
      return connectorReply(error, reply);
    }
  });

  /** Store a provider's OAuth app credentials; stored values win over provisioned secret files. */
  app.put("/api/v1/connectors/:provider/oauth-config", async (request, reply) => {
    if (options.connectors === undefined) {
      return reply.code(503).send(errorBody("CONNECTORS_DISABLED", "connectors are not enabled"));
    }
    const { provider } = request.params as { provider: string };
    try {
      return await options.connectors.setOAuthConfig(provider, request.body);
    } catch (error) {
      return connectorReply(error, reply);
    }
  });

  /**
   * Manual completion for installs without a public callback: the user pastes the URL the
   * provider redirected to (or code/state directly) and the session lookup + exchange run exactly
   * as the redirect route does.
   */
  app.post("/api/v1/connectors/:provider/oauth/complete", async (request, reply) => {
    if (options.connectors === undefined) {
      return reply.code(503).send(errorBody("CONNECTORS_DISABLED", "connectors are not enabled"));
    }
    const { provider } = request.params as { provider: string };
    try {
      const connection = await options.connectors.completeOAuthUrl(provider, request.body);
      return { connection: connectorView(connection) };
    } catch (error) {
      return connectorReply(error, reply);
    }
  });

  // ------------------------------------------------------------------ mcp servers
  app.get("/api/v1/mcp/servers", async (request, reply) => {
    if (options.mcpManager !== undefined) {
      try {
        return await options.mcpManager.list();
      } catch (error) {
        return mcpManagerReply(error, reply);
      }
    }
    return { items: options.mcpOAuth === undefined ? [] : await options.mcpOAuth.listServers() };
  });

  app.post("/api/v1/mcp/servers", async (request, reply) => {
    if (options.mcpManager === undefined) {
      return reply.code(503).send(errorBody("MCP_DISABLED", "MCP 管理未启用"));
    }
    try {
      const result = await options.mcpManager.create(request.body);
      return reply.code(201).send(result);
    } catch (error) {
      return mcpManagerReply(error, reply);
    }
  });

  app.patch("/api/v1/mcp/servers/:name", async (request, reply) => {
    if (options.mcpManager === undefined) {
      return reply.code(503).send(errorBody("MCP_DISABLED", "MCP 管理未启用"));
    }
    const { name } = request.params as { name: string };
    try {
      return await options.mcpManager.update(name, request.body);
    } catch (error) {
      return mcpManagerReply(error, reply);
    }
  });

  app.delete("/api/v1/mcp/servers/:name", async (request, reply) => {
    if (options.mcpManager === undefined) {
      return reply.code(503).send(errorBody("MCP_DISABLED", "MCP 管理未启用"));
    }
    const { name } = request.params as { name: string };
    try {
      return await options.mcpManager.remove(name);
    } catch (error) {
      return mcpManagerReply(error, reply);
    }
  });

  app.post("/api/v1/mcp/servers/import", async (request, reply) => {
    if (options.mcpManager === undefined) {
      return reply.code(503).send(errorBody("MCP_DISABLED", "MCP 管理未启用"));
    }
    const body = request.body as { rawJson?: unknown } | undefined;
    try {
      return await options.mcpManager.importServers(body?.rawJson);
    } catch (error) {
      return mcpManagerReply(error, reply);
    }
  });

  /** Dry-run connectivity probe; validates and probes without touching mcp.json or the host. */
  app.post("/api/v1/mcp/servers/test", async (request, reply) => {
    if (options.mcpManager === undefined) {
      return reply.code(503).send(errorBody("MCP_DISABLED", "MCP 管理未启用"));
    }
    try {
      return await options.mcpManager.test(request.body);
    } catch (error) {
      return mcpManagerReply(error, reply);
    }
  });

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

  // ------------------------------------------------------------------ skills
  const skillsView = async () => {
    const skills = options.skills;
    if (skills === undefined) {
      return { enabled: false, dir: "", items: [] as const };
    }
    return { enabled: skills.enabled, dir: skills.index.root, items: await skills.index.items() };
  };

  app.get("/api/v1/skills", async (_request, reply) => {
    try {
      return await skillsView();
    } catch (error) {
      return skillReply(error, reply);
    }
  });

  /** One skill's full SKILL.md body plus bundled-file list; name lookup and confinement live in the index. */
  app.get("/api/v1/skills/:name", async (request, reply) => {
    if (options.skills === undefined) {
      return reply.code(404).send(errorBody("SKILL_NOT_FOUND", "no skill has that name"));
    }
    const { name } = request.params as { name: string };
    try {
      const skill = await options.skills.index.load(name);
      return {
        name: skill.name,
        description: skill.description,
        body: skill.body,
        files: skill.files,
        updatedAt: skill.updatedAt,
      };
    } catch (error) {
      return skillReply(error, reply);
    }
  });

  app.post("/api/v1/skills/reload", async (_request, reply) => {
    if (options.skills === undefined) {
      return reply.code(503).send(errorBody("SKILLS_DISABLED", "skills are not enabled"));
    }
    try {
      await options.skills.index.reload();
      hub.broadcast("skills.changed", {});
      return await skillsView();
    } catch (error) {
      return skillReply(error, reply);
    }
  });

  app.delete("/api/v1/skills/:name", async (request, reply) => {
    if (options.skills === undefined) {
      return reply.code(503).send(errorBody("SKILLS_DISABLED", "skills are not enabled"));
    }
    const { name } = request.params as { name: string };
    try {
      await options.skills.index.remove(name);
      hub.broadcast("skills.changed", { deleted: name });
      const view = await skillsView();
      return { deleted: true, name, items: view.items };
    } catch (error) {
      return skillReply(error, reply);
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

  // ------------------------------------------------------------------ browser
  const unconfiguredBrowserStatus = (): BrowserStatusSnapshot => ({
    configured: false,
    connected: false,
    running: false,
    mode: "idle",
    url: "",
    title: "",
    viewport: { width: 0, height: 0 },
    activeSubagentId: null,
    steps: [],
    pendingHandoff: null,
    updatedAt: Date.now(),
  });
  /** Accepts both the canonical {sessions, handoffs} bundle and a flat session-manager-like double. */
  const browserBundle = (): BrowserServiceBundle | undefined => {
    const injected = options.browser;
    if (injected === undefined) return undefined;
    if ("sessions" in injected && injected.sessions !== undefined && injected.sessions !== null) {
      return injected;
    }
    const flat = injected as FlatBrowserRuntime;
    return {
      sessions: flat,
      handoffs: {
        pendingHandoff: () => flat.pendingHandoff?.() ?? null,
        resolve: (handoffId, input) => {
          if (flat.resolveHandoff === undefined) {
            throw Object.assign(new Error(`Unknown or already resolved handoff: ${handoffId}`), { code: "HANDOFF_NOT_FOUND" });
          }
          return flat.resolveHandoff(handoffId, input);
        },
        abortAll: () => flat.abort?.(),
      },
      ...(flat.screenshot === undefined ? {} : { screenshot: flat.screenshot }),
    };
  };
  const browserStatus = (): BrowserStatusSnapshot => {
    const browser = browserBundle();
    if (browser === undefined) return unconfiguredBrowserStatus();
    const status = browser.sessions.status();
    // The session snapshot carries the handoff mirror; the service is the source of truth when the
    // mirror has not been wired (e.g. a bare session manager in tests).
    return { ...status, pendingHandoff: status.pendingHandoff ?? browser.handoffs.pendingHandoff() };
  };
  /** Mutating browser routes 503 when AGENT_BROWSER_CDP is unset; reads answer `{configured:false}`. */
  const browserConfigured = (reply: FastifyReply): boolean => {
    if (browserBundle() !== undefined) return true;
    void reply.code(503).send(errorBody("BROWSER_NOT_CONFIGURED", "浏览器未配置"));
    return false;
  };
  /** Human-facing error text never carries secret material; only the code and a safe message leave. */
  const secretErrorReply = (error: unknown, reply: FastifyReply) => {
    const code = typeof (error as { code?: unknown })?.code === "string" ? String((error as { code?: unknown }).code) : "SECRET_FAILED";
    const status = code.endsWith("NOT_FOUND") ? 404
      : code.includes("EXPIRED") || code.includes("TIMEOUT") ? 410
      : code.startsWith("INVALID") || code === "VALIDATION_FAILED" ? 400
      : 409;
    const message = error instanceof Error ? error.message.replace(/[^\x20-\x7E]/g, "?") : "secret operation failed";
    return reply.code(status).send(errorBody(code, message));
  };

  app.get("/api/v1/browser/status", async () => browserStatus());

  app.get("/api/v1/browser/screenshot", async (_request, reply) => {
    const browser = browserBundle();
    if (browser === undefined) return { configured: false };
    if (browser.screenshot === undefined) {
      return reply.code(503).send(errorBody("BROWSER_NOT_CONNECTED", "浏览器尚未连接"));
    }
    const shot = await browser.screenshot().catch(() => null);
    if (shot === null) {
      return reply.code(503).send(errorBody("BROWSER_NOT_CONNECTED", "浏览器尚未连接"));
    }
    return { ...shot, capturedAt: Date.now() };
  });

  const parseViewerWidth = (raw: unknown): number | undefined => {
    if (typeof raw !== "string" || !/^\d+$/.test(raw)) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 320 && n <= 1920 ? n : undefined;
  };

  // Live screencast channel (SSE fallback): frames on demand via sessions.addViewer (ref-counted
  // screencast lifecycle), status updates via sessions.subscribe, cursor telemetry via
  // sessions.addCursorListener. No large frames ride the main SSE hub.
  app.get("/api/v1/browser/stream", async (request, reply) => {
    const browser = browserBundle();
    if (browser === undefined) {
      return reply.code(503).send(errorBody("BROWSER_NOT_CONFIGURED", "浏览器未配置"));
    }
    const query = request.query as { maxWidth?: unknown } | undefined;
    const maxWidth = parseViewerWidth(query?.maxWidth);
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
    const send = (event: string, data: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      } catch (error) {
        log(`Browser stream write failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    send("status", browserStatus());
    const removeViewer = browser.sessions.addViewer(
      (frame: ScreencastFrame) => send("frame", frame),
      maxWidth === undefined ? {} : { maxWidth },
    );
    const unsubscribe = browser.sessions.subscribe((snapshot: BrowserStatusSnapshot) => send("status", snapshot));
    const unsubscribeCursor = browser.sessions.addCursorListener?.((cursor: BrowserCursorTelemetry) => send("cursor", cursor)) ?? (() => {});
    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      try {
        res.write(`: heartbeat ${Date.now()}\n\n`);
      } catch {
        // The client is gone; close cleanup handles it.
      }
    }, 15_000);
    heartbeat.unref?.();
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(heartbeat);
      removeViewer();
      unsubscribe();
      unsubscribeCursor();
    };
    res.on("close", cleanup);
    res.on("error", cleanup);
  });

  // High-throughput binary WebSocket screencast endpoint (/api/v1/browser/ws and Upgrade on
  // /api/v1/browser/stream): sends raw JPEG Buffer frames (opcode 0x2) + JSON status/cursor
  // messages (opcode 0x1), with same-origin / allowlisted-origin enforcement against CSWSH.
  const activeWsConnections = new Set<WsConnection>();
  app.server.on("upgrade", (req, socket, head) => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    } catch {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }
    if (parsedUrl.pathname !== "/api/v1/browser/ws" && parsedUrl.pathname !== "/api/v1/browser/stream") {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }
    // Same-origin / allowlist guard (same trust boundary as mutating HTTP routes).
    const origin = req.headers.origin;
    if (origin !== undefined && origin !== "") {
      let sameOrigin = false;
      try {
        const host = req.headers.host ?? "";
        sameOrigin = host !== "" && new URL(origin).host === host;
      } catch {
        sameOrigin = false;
      }
      if (!sameOrigin && !config.allowedOrigins.includes(origin)) {
        rejectUpgrade(socket, 403, "Forbidden");
        return;
      }
    }
    const browser = browserBundle();
    if (browser === undefined) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return;
    }
    const ws = acceptWebSocketUpgrade(req, socket, head);
    if (ws === null) {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }
    activeWsConnections.add(ws);
    const initialMaxWidth = parseViewerWidth(parsedUrl.searchParams.get("maxWidth") ?? undefined);
    ws.sendJson({ type: "status", data: browserStatus() });

    let lastMetaW = 0;
    let lastMetaH = 0;
    const onFrame = (frame: ScreencastFrame) => {
      if (ws.isClosed()) return;
      if (frame.width !== lastMetaW || frame.height !== lastMetaH) {
        lastMetaW = frame.width;
        lastMetaH = frame.height;
        ws.sendJson({
          type: "frame_meta",
          data: { width: frame.width, height: frame.height, mimeType: frame.mimeType, timestamp: frame.timestamp },
        });
      }
      if (frame.data !== "") {
        ws.sendBinary(Buffer.from(frame.data, "base64"));
      }
    };
    const removeViewer = browser.sessions.addViewer(
      onFrame,
      initialMaxWidth === undefined ? {} : { maxWidth: initialMaxWidth },
    );
    const unsubscribeStatus = browser.sessions.subscribe((snapshot: BrowserStatusSnapshot) => {
      ws.sendJson({ type: "status", data: snapshot });
    });
    const unsubscribeCursor = browser.sessions.addCursorListener?.((cursor: BrowserCursorTelemetry) => {
      ws.sendJson({ type: "cursor", data: cursor });
    }) ?? (() => {});

    ws.onText = (text) => {
      try {
        const msg = JSON.parse(text) as { type?: unknown; maxWidth?: unknown };
        if (msg.type === "ping") {
          ws.sendJson({ type: "pong", timestamp: Date.now() });
        } else if (msg.type === "resize" && typeof msg.maxWidth === "number") {
          browser.sessions.updateViewerWidth?.(onFrame, msg.maxWidth);
        }
      } catch {
        // Ignore malformed control frames.
      }
    };

    const heartbeat = setInterval(() => ws.sendPing(), 20_000);
    heartbeat.unref?.();
    let cleaned = false;
    ws.onClose = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(heartbeat);
      activeWsConnections.delete(ws);
      removeViewer();
      unsubscribeStatus();
      unsubscribeCursor();
    };
  });
  app.addHook("preClose", async () => {
    for (const ws of [...activeWsConnections]) ws.close(1001);
    activeWsConnections.clear();
  });

  app.post("/api/v1/browser/navigate", async (request, reply) => {
    if (!browserConfigured(reply)) return;
    const body = request.body as { action?: unknown } | undefined;
    const action = body?.action;
    if (action !== "back" && action !== "forward" && action !== "reload") {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "无效的导航操作"));
    }
    try {
      await browserBundle()!.sessions.navigateAction?.(action);
      return browserStatus();
    } catch (error) {
      const code = typeof (error as { code?: unknown })?.code === "string" ? String((error as { code?: unknown }).code) : "BROWSER_NAVIGATE_FAILED";
      return reply.code(409).send(errorBody(code, error instanceof Error ? error.message : "导航失败"));
    }
  });

  app.post("/api/v1/browser/takeover", async (request, reply) => {
    if (!browserConfigured(reply)) return;
    const browser = browserBundle()!;
    const body = request.body as { active?: unknown } | undefined;
    if (typeof body?.active !== "boolean") {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "请求参数不合法"));
    }
    try {
      if (body.active) {
        browser.sessions.setMode("human_takeover");
      } else {
        const status = browser.sessions.status();
        browser.sessions.setMode(
          status.pendingHandoff !== null
            ? "awaiting_human"
            : status.activeSubagentId !== null
              ? "agent_running"
              : "idle",
        );
      }
      return browserStatus();
    } catch (error) {
      const code = typeof (error as { code?: unknown })?.code === "string" ? String((error as { code?: unknown }).code) : "BROWSER_MODE_FAILED";
      return reply.code(409).send(errorBody(code, error instanceof Error ? error.message : "无法切换接管状态"));
    }
  });

  app.post("/api/v1/browser/input", async (request, reply) => {
    if (!browserConfigured(reply)) return;
    const body = request.body as { type?: unknown } | undefined;
    if (body === undefined || typeof body.type !== "string") {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "请求参数不合法"));
    }
    try {
      await browserBundle()!.sessions.dispatchInput(body as BrowserInputEvent);
      return { ok: true };
    } catch (error) {
      const code = typeof (error as { code?: unknown })?.code === "string" ? String((error as { code?: unknown }).code) : "BROWSER_INPUT_FAILED";
      const status = code === "BROWSER_NOT_INTERACTIVE" ? 409 : 400;
      return reply.code(status).send(errorBody(code, error instanceof Error ? error.message : "输入透传失败"));
    }
  });

  app.post("/api/v1/browser/handoffs/:id/resolve", async (request, reply) => {
    if (!browserConfigured(reply)) return;
    const { id } = request.params as { id: string };
    const body = request.body as { action?: unknown; code?: unknown; reason?: unknown } | undefined;
    const action = body?.action;
    if (action !== "continue" && action !== "submit_code" && action !== "abort") {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "无效的接管动作"));
    }
    if (action === "submit_code" && (typeof body?.code !== "string" || body.code === "")) {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "缺少验证码"));
    }
    const input: BrowserHandoffResolveInput = action === "submit_code"
      ? { action, code: body!.code as string }
      : action === "abort"
        ? { action, ...(typeof body?.reason === "string" ? { reason: body.reason } : {}) }
        : { action };
    try {
      const handoff = browserBundle()!.handoffs.resolve(id, input);
      return { handoff };
    } catch (error) {
      const code = typeof (error as { code?: unknown })?.code === "string" ? String((error as { code?: unknown }).code) : "HANDOFF_FAILED";
      const status = code.endsWith("NOT_FOUND") ? 404 : 409;
      return reply.code(status).send(errorBody(code, error instanceof Error ? error.message : "接管请求处理失败"));
    }
  });

  app.post("/api/v1/browser/session/reset", async (_request, reply) => {
    if (!browserConfigured(reply)) return;
    const browser = browserBundle()!;
    const status = browser.sessions.status();
    if (status.activeSubagentId !== null || status.mode === "agent_running" || status.mode === "awaiting_human") {
      return reply.code(409).send(errorBody("BROWSER_BUSY", "浏览器任务正在运行，无法重置"));
    }
    try {
      await browser.sessions.resetSession();
    } catch (error) {
      const code = typeof (error as { code?: unknown })?.code === "string" ? String((error as { code?: unknown }).code) : "BROWSER_BUSY";
      return reply.code(409).send(errorBody(code, error instanceof Error ? error.message : "会话重置失败"));
    }
    return { ok: true, status: browserStatus() };
  });

  app.post("/api/v1/browser/abort", async (_request, reply) => {
    if (!browserConfigured(reply)) return;
    const browser = browserBundle()!;
    const status = browser.sessions.status();
    if (status.activeSubagentId !== null && options.subagents !== undefined) {
      await options.subagents.cancel(status.activeSubagentId).catch(() => undefined);
    }
    browser.handoffs.abortAll("Aborted by owner from the browser console");
    // setMode tolerates invalid transitions; the lease release restores idle on its own anyway.
    browser.sessions.setMode("idle");
    return { ok: true, status: browserStatus() };
  });

  app.post("/api/v1/browser/close", async (_request, reply) => {
    if (!browserConfigured(reply)) return;
    const browser = browserBundle()!;
    const status = browser.sessions.status();
    if (status.activeSubagentId !== null && options.subagents !== undefined) {
      await options.subagents.cancel(status.activeSubagentId).catch(() => undefined);
    }
    browser.handoffs.abortAll("Closed by owner from the browser window");
    if (browser.sessions.stop !== undefined) {
      await browser.sessions.stop();
    } else {
      browser.sessions.setMode("idle");
    }
    return { ok: true, status: browserStatus() };
  });

  // ------------------------------------------------------------ secret injections
  app.get("/api/v1/secret-injections/pending", async (_request, reply) => {
    if (options.secrets === undefined) {
      return reply.code(503).send(errorBody("SECRETS_DISABLED", "凭据注入服务未启用"));
    }
    return { pending: options.secrets.vault.pendingRequests() };
  });

  app.post("/api/v1/secret-injections/:id/submit", async (request, reply) => {
    if (options.secrets === undefined) {
      return reply.code(503).send(errorBody("SECRETS_DISABLED", "凭据注入服务未启用"));
    }
    const { id } = request.params as { id: string };
    const body = request.body as { values?: unknown; persist?: unknown } | undefined;
    if (body?.values === null || typeof body?.values !== "object" || Array.isArray(body.values)) {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "缺少 values 字段"));
    }
    const values = body.values as Record<string, unknown>;
    for (const value of Object.values(values)) {
      if (typeof value !== "string") {
        return reply.code(400).send(errorBody("INVALID_REQUEST", "values 必须为字符串字段映射"));
      }
    }
    if (body.persist !== undefined && typeof body.persist !== "boolean") {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "persist 必须为布尔值"));
    }
    try {
      const secret = options.secrets.vault.submit(id, {
        values: values as Record<string, string>,
        ...(body.persist === undefined ? {} : { persist: body.persist }),
      });
      // Belt-and-braces with the tool-side broadcast: if the originating tool call was aborted
      // while parked, this still clears the UI's pending injection card.
      hub.broadcast("secret.injection.resolved", { requestId: id, status: "submitted" });
      return { ok: true, secret };
    } catch (error) {
      return secretErrorReply(error, reply);
    }
  });

  app.post("/api/v1/secret-injections/:id/cancel", async (request, reply) => {
    if (options.secrets === undefined) {
      return reply.code(503).send(errorBody("SECRETS_DISABLED", "凭据注入服务未启用"));
    }
    const { id } = request.params as { id: string };
    const body = request.body as { reason?: unknown } | undefined;
    const reason = body?.reason;
    if (reason !== undefined && reason !== "denied" && reason !== "cancelled" && reason !== "timeout") {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "无效的取消原因"));
    }
    try {
      options.secrets.vault.cancel(id, { ...(reason === undefined ? {} : { reason }) });
      hub.broadcast("secret.injection.resolved", { requestId: id, status: reason ?? "cancelled" });
      return { ok: true };
    } catch (error) {
      return secretErrorReply(error, reply);
    }
  });

  app.get("/api/v1/secrets", async (_request, reply) => {
    if (options.secrets === undefined) {
      return reply.code(503).send(errorBody("SECRETS_DISABLED", "凭据注入服务未启用"));
    }
    return { secrets: options.secrets.vault.listMetadata() };
  });

  app.delete("/api/v1/secrets/:id", async (request, reply) => {
    if (options.secrets === undefined) {
      return reply.code(503).send(errorBody("SECRETS_DISABLED", "凭据注入服务未启用"));
    }
    const { id } = request.params as { id: string };
    try {
      const removed = options.secrets.vault.revoke(id);
      if (!removed) {
        return reply.code(404).send(errorBody("SECRET_NOT_FOUND", "凭据不存在或已删除"));
      }
      return { ok: true, id };
    } catch (error) {
      return secretErrorReply(error, reply);
    }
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

  // ------------------------------------------------------------ eval captures
  // One-click bad-case / golden-set collection. The UI posts a verdict (+tags/note); when it
  // names a message or the conversation, the server enriches the capture from the durable
  // transcript and MEMORY.md. The store redacts every string before it reaches disk so an
  // exported capture can never carry a real credential into evals/cases/.
  const evalCaptures = options.evals;
  const evalsUnavailable = (reply: FastifyReply) =>
    reply.code(503).send(errorBody("EVALS_DISABLED", "eval capture is not enabled"));

  const readMemorySnapshot = async (): Promise<string | undefined> => {
    const dir = evalCaptures?.memoryDir;
    if (dir === undefined) return undefined;
    try {
      return await readFile(join(dir, "MEMORY.md"), "utf8");
    } catch {
      return undefined;
    }
  };

  /**
   * Fill the fields the caller left empty from the projected transcript. Best-effort: history
   * is advisory context for the exporter, so a lookup failure falls back to the payload as-is.
   */
  const enrichCapture = async (input: EvalCaptureInput): Promise<EvalCaptureInput> => {
    if (input.messageId === undefined && input.conversationId === undefined) return input;
    let messages: readonly UiMessage[] = [];
    try {
      messages = (await agent.history({ limit: 100 })).messages;
    } catch {
      messages = [];
    }
    const index = input.messageId === undefined ? -1
      : messages.findIndex((message) => message.id === input.messageId
        || (message.requestId !== null && message.requestId === input.messageId));
    const target = index >= 0 ? messages[index] : undefined;
    // The judged reply: the targeted assistant message, else the newest plain assistant text.
    const assistant = target?.role === "assistant" ? target
      : [...messages].reverse().find((message) => message.role === "assistant" && message.tool === null);
    // The prompt being judged: the user message at or before the target, else the newest one.
    const scope = index >= 0 ? messages.slice(0, index + 1) : messages;
    const user = [...scope].reverse().find((message) => message.role === "user");
    const window = messages.slice(-10);
    return {
      ...input,
      ...(input.userInput === undefined && user !== undefined ? { userInput: user.text } : {}),
      ...(input.assistantOutput === undefined && assistant !== undefined
        ? { assistantOutput: assistant.text }
        : {}),
      ...(input.model === undefined && assistant?.model != null ? { model: assistant.model.id } : {}),
      ...(input.recentMessages === undefined && window.length > 0
        ? {
            recentMessages: window.map((message) => ({
              role: message.role,
              text: message.tool === null
                ? message.text
                : `[tool:${message.tool.name}] ${message.tool.status}`,
            })),
          }
        : {}),
      ...(input.toolCalls === undefined
        ? {
            toolCalls: window
              .filter((message) => message.tool !== null)
              .map((message) => ({ name: message.tool!.name, status: message.tool!.status })),
          }
        : {}),
      ...(input.memorySnapshot === undefined ? { memorySnapshot: await readMemorySnapshot() } : {}),
    };
  };

  app.post("/api/v1/evals/captures", async (request, reply) => {
    if (evalCaptures === undefined) return evalsUnavailable(reply);
    const body = request.body as Record<string, unknown> | undefined;
    const verdict = body?.verdict;
    if (verdict !== "bad" && verdict !== "good") {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "verdict must be bad or good"));
    }
    const rawTags = body?.tags;
    const tags: EvalFeedbackTag[] = [];
    if (rawTags !== undefined) {
      if (!Array.isArray(rawTags)
        || rawTags.some((tag) => typeof tag !== "string" || !EVAL_FEEDBACK_TAGS.includes(tag as EvalFeedbackTag))) {
        return reply.code(400).send(errorBody("INVALID_REQUEST", "tags must be known feedback tags"));
      }
      tags.push(...(rawTags as EvalFeedbackTag[]));
    }
    const optionalString = (value: unknown): string | undefined | null =>
      value === undefined ? undefined : typeof value === "string" ? value : null;
    const strings: Record<string, string | undefined | null> = {
      note: optionalString(body?.note),
      messageId: optionalString(body?.messageId),
      conversationId: optionalString(body?.conversationId),
      model: optionalString(body?.model),
      userInput: optionalString(body?.userInput),
      assistantOutput: optionalString(body?.assistantOutput),
      memorySnapshot: optionalString(body?.memorySnapshot),
    };
    if (Object.values(strings).some((value) => value === null)) {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "请求参数不合法"));
    }
    const fields: Record<string, string> = {};
    for (const [key, value] of Object.entries(strings)) {
      if (typeof value === "string") fields[key] = value;
    }
    const rawRecent = body?.recentMessages;
    let recentMessages: EvalCaptureInput["recentMessages"];
    if (rawRecent !== undefined) {
      if (!Array.isArray(rawRecent) || rawRecent.some((item) =>
        typeof item !== "object" || item === null
        || !["user", "assistant", "system"].includes((item as { role?: unknown }).role as string)
        || typeof (item as { text?: unknown }).text !== "string")) {
        return reply.code(400).send(errorBody("INVALID_REQUEST", "recentMessages must be {role,text} entries"));
      }
      recentMessages = rawRecent as EvalCaptureInput["recentMessages"];
    }
    const rawCalls = body?.toolCalls;
    let toolCalls: EvalCaptureInput["toolCalls"];
    if (rawCalls !== undefined) {
      if (!Array.isArray(rawCalls) || rawCalls.some((item) =>
        typeof item !== "object" || item === null
        || typeof (item as { name?: unknown }).name !== "string"
        || ((item as { status?: unknown }).status !== undefined
          && !["done", "failed"].includes((item as { status?: unknown }).status as string)))) {
        return reply.code(400).send(errorBody("INVALID_REQUEST", "toolCalls must be {name,args?,status?} entries"));
      }
      toolCalls = rawCalls as EvalCaptureInput["toolCalls"];
    }
    const rawMetrics = body?.metrics;
    let metrics: EvalCaptureInput["metrics"];
    if (rawMetrics !== undefined) {
      if (typeof rawMetrics !== "object" || rawMetrics === null || Array.isArray(rawMetrics)
        || Object.values(rawMetrics).some((value) => typeof value !== "number" || !Number.isFinite(value))) {
        return reply.code(400).send(errorBody("INVALID_REQUEST", "metrics must contain finite numbers"));
      }
      metrics = rawMetrics as EvalCaptureInput["metrics"];
    }
    const capture = await evalCaptures.store.save(await enrichCapture({
      ...fields,
      verdict,
      ...(tags.length === 0 ? {} : { tags }),
      ...(recentMessages === undefined ? {} : { recentMessages }),
      ...(toolCalls === undefined ? {} : { toolCalls }),
      ...(metrics === undefined ? {} : { metrics }),
    }));
    return reply.code(201).send({ capture });
  });

  app.get("/api/v1/evals/captures", async (request, reply) => {
    if (evalCaptures === undefined) return evalsUnavailable(reply);
    const query = request.query as { verdict?: unknown; tag?: unknown };
    if (query.verdict !== undefined && query.verdict !== "bad" && query.verdict !== "good") {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "verdict must be bad or good"));
    }
    if (query.tag !== undefined
      && (typeof query.tag !== "string" || !EVAL_FEEDBACK_TAGS.includes(query.tag as EvalFeedbackTag))) {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "unknown feedback tag"));
    }
    return {
      items: await evalCaptures.store.list({
        ...(query.verdict === undefined ? {} : { verdict: query.verdict }),
        ...(query.tag === undefined ? {} : { tag: query.tag as EvalFeedbackTag }),
      }),
    };
  });

  app.delete("/api/v1/evals/captures/:id", async (request, reply) => {
    if (evalCaptures === undefined) return evalsUnavailable(reply);
    const { id } = request.params as { id: string };
    const removed = await evalCaptures.store.remove(id);
    if (!removed) {
      return reply.code(404).send(errorBody("CAPTURE_NOT_FOUND", "没有找到该捕获"));
    }
    return { ok: true };
  });

  // --------------------------------------------------------------- v7 runtime
  // The durable runtime surface: runs, artifacts, approvals, trigger rules and the event box.
  // Reads are bounded slices and listings; mutations go through the host's own validation, so a
  // malformed body surfaces as the store's typed error rather than a 500.
  const runtime = options.runtime;
  const runtimeUnavailable = (reply: FastifyReply) =>
    reply.code(503).send(errorBody("RUNTIME_NOT_CONFIGURED", "v7 runtime is not enabled"));

  app.get("/api/v1/runtime/overview", async (_request, reply) => {
    if (runtime === undefined) return runtimeUnavailable(reply);
    return runtime.overview();
  });

  app.get("/api/v1/runtime/runs", async (request, reply) => {
    if (runtime === undefined) return runtimeUnavailable(reply);
    const query = request.query as { limit?: unknown };
    return { runs: runtime.listRuns(readLimit(query.limit) ?? 50) };
  });

  app.get("/api/v1/runtime/runs/:runId/artifacts/:name", async (request, reply) => {
    if (runtime === undefined) return runtimeUnavailable(reply);
    const params = request.params as { runId: string; name: string };
    const query = request.query as { offsetLines?: unknown; maxLines?: unknown; maxChars?: unknown };
    const numeric = (raw: unknown): number | undefined => {
      if (typeof raw !== "string" || !/^\d+$/.test(raw)) return undefined;
      const value = Number(raw);
      return Number.isSafeInteger(value) ? value : undefined;
    };
    try {
      return runtime.readArtifactSlice(params.runId, params.name, {
        ...(numeric(query.offsetLines) === undefined ? {} : { offsetLines: numeric(query.offsetLines) }),
        ...(numeric(query.maxLines) === undefined ? {} : { maxLines: numeric(query.maxLines) }),
        ...(numeric(query.maxChars) === undefined ? {} : { maxChars: numeric(query.maxChars) }),
      });
    } catch (error) {
      return runtimeReply(error, reply);
    }
  });

  app.post("/api/v1/runtime/runs/:runId/cancel", async (request, reply) => {
    if (runtime === undefined) return runtimeUnavailable(reply);
    const params = request.params as { runId: string };
    try {
      return { envelope: await runtime.cancelRun(params.runId) };
    } catch (error) {
      return runtimeReply(error, reply);
    }
  });

  app.post("/api/v1/runtime/approvals/:approvalId/resolve", async (request, reply) => {
    if (runtime === undefined) return runtimeUnavailable(reply);
    const params = request.params as { approvalId: string };
    const body = request.body as { decision?: unknown } | undefined;
    if (body?.decision !== "approve" && body?.decision !== "reject") {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "decision must be approve or reject"));
    }
    try {
      return await runtime.resolveApproval(
        params.approvalId,
        body.decision === "approve" ? "approved" : "denied",
      );
    } catch (error) {
      return runtimeReply(error, reply);
    }
  });

  app.get("/api/v1/runtime/triggers", async (_request, reply) => {
    if (runtime === undefined) return runtimeUnavailable(reply);
    return { rules: runtime.triggerRules.listRules() };
  });

  app.post("/api/v1/runtime/triggers", async (request, reply) => {
    if (runtime === undefined) return runtimeUnavailable(reply);
    const body = request.body as Partial<CreateTriggerRuleInput> | undefined;
    if (body === null || typeof body !== "object"
      || typeof body.name !== "string" || typeof body.eventKind !== "string"
      || typeof body.objectiveTemplate !== "string") {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "name, eventKind and objectiveTemplate are required strings"));
    }
    try {
      return reply.code(201).send({ rule: runtime.createTriggerRule(body as CreateTriggerRuleInput) });
    } catch (error) {
      return runtimeReply(error, reply);
    }
  });

  app.patch("/api/v1/runtime/triggers/:ruleId", async (request, reply) => {
    if (runtime === undefined) return runtimeUnavailable(reply);
    const params = request.params as { ruleId: string };
    const body = request.body as UpdateTriggerRuleInput | undefined;
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "a trigger-rule patch object is required"));
    }
    try {
      return { rule: runtime.updateTriggerRule(params.ruleId, body) };
    } catch (error) {
      return runtimeReply(error, reply);
    }
  });

  app.delete("/api/v1/runtime/triggers/:ruleId", async (request, reply) => {
    if (runtime === undefined) return runtimeUnavailable(reply);
    const params = request.params as { ruleId: string };
    if (!runtime.deleteTriggerRule(params.ruleId)) {
      return reply.code(404).send(errorBody("TRIGGER_RULE_NOT_FOUND", `trigger rule ${params.ruleId} does not exist`));
    }
    return { deleted: true };
  });

  app.post("/api/v1/runtime/triggers/:ruleId/run-now", async (request, reply) => {
    if (runtime === undefined) return runtimeUnavailable(reply);
    const params = request.params as { ruleId: string };
    const query = request.query as { waitMs?: unknown };
    const waitMs = typeof query.waitMs === "string" && /^\d+$/.test(query.waitMs)
      ? Math.min(Number(query.waitMs), 120_000)
      : 0;
    try {
      const { runId } = runtime.triggerRuleNow(params.ruleId);
      if (waitMs <= 0) return { runId };
      const waited = await runtime.waitRun(runId, waitMs);
      if (waited === undefined) return { runId };
      return waited.timedOut ? { runId, timedOut: true } : { runId, envelope: waited.envelope };
    } catch (error) {
      return runtimeReply(error, reply);
    }
  });

  app.post("/api/v1/runtime/events", async (request, reply) => {
    if (runtime === undefined) return runtimeUnavailable(reply);
    const body = request.body as {
      kind?: unknown; source?: unknown; dedupeKey?: unknown; payload?: unknown;
      priority?: unknown; maxAttempts?: unknown; notBefore?: unknown;
    } | undefined;
    if (body === null || typeof body !== "object"
      || typeof body.kind !== "string" || !(EVENT_KINDS as readonly string[]).includes(body.kind)
      || typeof body.source !== "string" || body.source.trim() === "") {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "kind (a known event kind) and source are required"));
    }
    const priority = Number.isInteger(body.priority) ? Number(body.priority) : undefined;
    if (priority !== undefined && (priority < 0 || priority > 2)) {
      return reply.code(400).send(errorBody("INVALID_REQUEST", "priority must be 0, 1 or 2"));
    }
    try {
      return runtime.ingestEvent({
        kind: body.kind as EventKind,
        source: body.source,
        ...(typeof body.dedupeKey === "string" && body.dedupeKey.trim() !== ""
          ? { dedupeKey: body.dedupeKey } : {}),
        ...(body.payload === undefined ? {} : { payload: body.payload as JsonValue }),
        ...(priority === undefined ? {} : { priority: priority as 0 | 1 | 2 }),
        ...(Number.isInteger(body.maxAttempts) ? { maxAttempts: Number(body.maxAttempts) } : {}),
        ...(typeof body.notBefore === "number" ? { notBefore: body.notBefore } : {}),
      });
    } catch (error) {
      return runtimeReply(error, reply);
    }
  });

  app.post("/api/v1/runtime/events/:eventId/requeue", async (request, reply) => {
    if (runtime === undefined) return runtimeUnavailable(reply);
    const params = request.params as { eventId: string };
    try {
      return { event: runtime.requeueDeadLetter(params.eventId) };
    } catch (error) {
      return runtimeReply(error, reply);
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
        browser: browserStatus(),
        pendingSecretInjections: options.secrets?.vault.pendingRequests() ?? [],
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
