import { HttpResponse, delay, http } from "msw";
import type { BrowserHandoffResolveInput } from "../browser";
import type { EvalCaptureInput, EvalVerdict } from "../evals";
import type { ReplyStylePreset } from "../style";
import type {
  ModelRoutingConfig,
  ProviderCreateInput,
  ProviderTestInput,
  ProviderUpdateInput,
} from "../providers";
import {
  mockAbort,
  mockActiveRequest,
  mockBrowserAbort,
  mockBrowserClose,
  mockBrowserCursor,
  mockBrowserFrame,
  mockBrowserInputOk,
  mockBrowserNavigate,
  mockBrowserReset,
  mockBrowserScreenshot,
  mockBrowserStatus,
  mockBrowserTakeover,
  mockTriggerBrowserDemo,
  mockCancelReminder,
  mockCancelSecretInjection,
  mockCancelSubagent,
  mockCompleteMcpOAuth,
  mockConnectors,
  mockCreateConnector,
  mockCreateEvalCapture,
  mockCreateProvider,
  mockDeleteConnector,
  mockDeleteEvalCapture,
  mockDeleteProvider,
  mockDeleteRoutine,
  mockFlushWatchDigest,
  mockGetAutomations,
  mockGetModelRouting,
  mockGetReplyStyle,
  mockListEvalCaptures,
  mockListMcpServers,
  mockListPendingInjections,
  mockListProviders,
  mockListSecrets,
  mockMessages,
  mockModels,
  mockProviderPresets,
  mockRefreshProviderModels,
  mockRequestCredential,
  mockResolveApproval,
  mockResolveBrowserHandoff,
  mockRevokeSecret,
  mockRunRoutineNow,
  mockSelectModel,
  mockSendMessage,
  mockSetRoutineStatus,
  mockSetRouting,
  mockSnapshot,
  mockTestProviderDraft,
  mockTestSavedProvider,
  mockStartConnectorOAuth,
  mockStartMcpOAuth,
  mockStopWatcher,
  mockSubmitSecretInjection,
  mockUpdateDailyTokenBudget,
  mockUpdateProvider,
  mockUpdateReplyStyle,
  mockUsageSummary,
  subscribeMockEvents,
} from "./store";

const API = "*/api/v1";

/** 与契约一致：错误统一包在 `{ error: { code, message } }` 里。 */
function apiError(code: string, message: string, status: number) {
  return HttpResponse.json({ error: { code, message } }, { status });
}



export const handlers = [
  http.get(`${API}/health`, async () => {
    await delay(120);
    return HttpResponse.json({ ok: true, version: "mock-0.1.0" });
  }),




  http.get(`${API}/messages`, async ({ request }) => {
    await delay(200);
    const url = new URL(request.url);
    const before = url.searchParams.get("before");
    const limitValue = Number(url.searchParams.get("limit") ?? "30");
    const limit = Number.isFinite(limitValue) ? Math.min(Math.max(Math.trunc(limitValue), 1), 100) : 30;
    return HttpResponse.json(mockMessages(before, limit));
  }),

  http.post(`${API}/messages`, async ({ request }) => {
    await delay(220);
    const body = (await request.json().catch(() => null)) as
      | { clientMessageId?: unknown; text?: unknown }
      | null;
    if (
      !body ||
      typeof body.clientMessageId !== "string" ||
      body.clientMessageId.trim() === "" ||
      typeof body.text !== "string"
    ) {
      return apiError("INVALID_REQUEST", "请求不合法", 400);
    }
    const result = mockSendMessage(body.clientMessageId, body.text);
    if ("error" in result) {
      const tooLong = result.error === "TEXT_TOO_LONG";
      return apiError(
        result.error,
        tooLong ? "消息过长，最多 32000 个字符" : "请求不合法",
        400,
      );
    }
    return HttpResponse.json(result, { status: 202 });
  }),

  http.post(`${API}/requests/:requestId/abort`, async ({ request, params }) => {
    await delay(150);
    const result = mockAbort(String(params.requestId));
    if (!result.ok) {
      return apiError(
        result.code ?? "CONFLICT",
        result.status === 404 ? "请求不存在" : "当前状态不能停止",
        result.status,
      );
    }
    return HttpResponse.json({ requestId: String(params.requestId), status: "aborted" });
  }),

  http.get(`${API}/models`, async ({ request }) => {
    await delay(180);
    return HttpResponse.json(mockModels());
  }),

  http.post(`${API}/models/select`, async ({ request }) => {
    await delay(220);
    const body = (await request.json().catch(() => null)) as
      | { action?: unknown; modelId?: unknown; provider?: unknown }
      | null;

    if (body?.action === "select" && typeof body.modelId === "string") {
      const result = mockSelectModel({
        action: "select",
        modelId: body.modelId,
        // 动态厂商模型必须带 provider 才能命中（与后端 select 语义一致）。
        ...(typeof body.provider === "string" ? { provider: body.provider } : {}),
      });
      if (!result.ok) {
        return apiError(result.code, result.message, result.status);
      }
      return HttpResponse.json({ ...result.models, effective: result.effective });
    }

    if (body?.action === "primary") {
      const result = mockSelectModel({ action: "primary" });
      if (!result.ok) {
        return apiError(result.code, result.message, result.status);
      }
      return HttpResponse.json({ ...result.models, effective: result.effective });
    }

    return apiError("INVALID_REQUEST", "action 不合法", 400);
  }),

  /* ---------------- 多厂商模型配置 ---------------- */

  http.get(`${API}/provider-presets`, async () => {
    await delay(120);
    return HttpResponse.json(mockProviderPresets());
  }),

  http.get(`${API}/providers`, async () => {
    await delay(140);
    return HttpResponse.json(mockListProviders());
  }),

  http.post(`${API}/providers`, async ({ request }) => {
    await delay(220);
    const body = (await request.json().catch(() => null)) as ProviderCreateInput | null;
    if (!body) return apiError("INVALID_REQUEST", "请求不合法", 400);
    const result = mockCreateProvider(body);
    if (!result.ok) return apiError(result.code, result.message, result.status);
    return HttpResponse.json({ provider: result.provider }, { status: 201 });
  }),

  // 注意：/providers/test 是一段子路径，不会被 /providers/:id/*（两段子路径）拦截。
  http.post(`${API}/providers/test`, async ({ request }) => {
    await delay(300);
    const body = (await request.json().catch(() => null)) as ProviderTestInput | null;
    if (!body) return apiError("INVALID_REQUEST", "请求不合法", 400);
    return HttpResponse.json(mockTestProviderDraft(body));
  }),

  http.patch(`${API}/providers/:id`, async ({ request, params }) => {
    await delay(200);
    const body = (await request.json().catch(() => null)) as ProviderUpdateInput | null;
    if (!body) return apiError("INVALID_REQUEST", "请求不合法", 400);
    const result = mockUpdateProvider(String(params.id), body);
    if (!result.ok) return apiError(result.code, result.message, result.status);
    return HttpResponse.json({ provider: result.provider });
  }),

  http.delete(`${API}/providers/:id`, async ({ params }) => {
    await delay(200);
    const result = mockDeleteProvider(String(params.id));
    if (!result.ok) return apiError(result.code, result.message, result.status);
    return new HttpResponse(null, { status: 204 });
  }),

  http.post(`${API}/providers/:id/test`, async ({ params }) => {
    await delay(280);
    const result = mockTestSavedProvider(String(params.id));
    if (!result.ok) return apiError(result.code, result.message, result.status);
    return HttpResponse.json(result.result);
  }),

  http.post(`${API}/providers/:id/models/refresh`, async ({ params }) => {
    await delay(320);
    const result = mockRefreshProviderModels(String(params.id));
    if (!result.ok) return apiError(result.code, result.message, result.status);
    return HttpResponse.json({
      provider: result.provider,
      added: result.added,
      skipped: result.skipped,
    });
  }),

  http.get(`${API}/model-routing`, async () => {
    await delay(120);
    return HttpResponse.json(mockGetModelRouting());
  }),

  http.put(`${API}/model-routing`, async ({ request }) => {
    await delay(240);
    const body = (await request.json().catch(() => null)) as ModelRoutingConfig | null;
    if (!body) return apiError("INVALID_REQUEST", "请求不合法", 400);
    const result = mockSetRouting(body);
    if (!result.ok) return apiError(result.code, result.message, result.status);
    return HttpResponse.json({ ...result.update, effective: result.effective });
  }),

  http.get(`${API}/connectors`, async ({ request }) => {
    await delay(160);
    return HttpResponse.json(mockConnectors());
  }),

  http.post(`${API}/connectors`, async ({ request }) => {
    await delay(260);
    const body = (await request.json().catch(() => null)) as
      | { provider?: unknown; slug?: unknown }
      | null;
    if (typeof body?.provider !== "string" || typeof body.slug !== "string") {
      return apiError("INVALID_REQUEST", "请求不合法", 400);
    }
    const result = mockCreateConnector(body.provider, body.slug);
    if (!result.ok) return apiError(result.code, result.message, result.status);
    return HttpResponse.json(
      { connection: result.connection, created: result.created },
      { status: result.created ? 201 : 200 },
    );
  }),

  http.post(`${API}/connectors/:slug/oauth/start`, async ({ request, params }) => {
    await delay(180);
    const result = mockStartConnectorOAuth(String(params.slug));
    if (!result.ok) return apiError(result.code, result.message, result.status);
    return HttpResponse.json({ url: result.url });
  }),

  http.delete(`${API}/connectors/:slug`, async ({ request, params }) => {
    await delay(220);
    mockDeleteConnector(String(params.slug));
    return new HttpResponse(null, { status: 204 });
  }),

  http.get(`${API}/mcp/servers`, async () => {
    await delay(140);
    return HttpResponse.json(mockListMcpServers());
  }),

  http.post(`${API}/mcp/servers/:name/oauth/start`, async ({ params }) => {
    await delay(180);
    const result = mockStartMcpOAuth(decodeURIComponent(String(params.name)));
    if (!result.ok) return apiError(result.code, result.message, result.status);
    return HttpResponse.json(result.data);
  }),

  http.post(`${API}/mcp/servers/:name/oauth/complete`, async ({ request, params }) => {
    await delay(220);
    const body = (await request.json().catch(() => null)) as
      | { state?: unknown; redirectUrl?: unknown }
      | null;
    if (typeof body?.state !== "string" || typeof body?.redirectUrl !== "string") {
      return apiError("INVALID_REQUEST", "缺少 state 或 redirectUrl 参数", 400);
    }
    const result = mockCompleteMcpOAuth(
      decodeURIComponent(String(params.name)),
      body.state,
      body.redirectUrl,
    );
    if (!result.ok) return apiError(result.code, result.message, result.status);
    return HttpResponse.json(result.data);
  }),

  http.post(`${API}/mock/credential-request`, async ({ request }) => {
    await delay(120);
    const body = (await request.json().catch(() => null)) as { connectorId?: unknown } | null;
    const connectorId = typeof body?.connectorId === "string" ? body.connectorId : "github";
    const result = mockRequestCredential(connectorId);
    if ("error" in result) return apiError(result.error, "连接器不存在", 404);
    return HttpResponse.json(result, { status: 202 });
  }),

  http.post(`${API}/subagents/:subagentId/cancel`, async ({ request, params }) => {
    await delay(120);
    const id = String(params.subagentId ?? "");
    const outcome = mockCancelSubagent(id);
    if (!outcome.ok) return apiError("SUBAGENT_NOT_FOUND", "没有找到该子任务", 404);
    return HttpResponse.json({ id, status: outcome.status });
  }),

  http.post(`${API}/approvals/:approvalId/resolve`, async ({ request, params }) => {
    await delay(120);
    const id = String(params.approvalId ?? "");
    const body = (await request.json().catch(() => null)) as {
      decision?: "approve_once" | "approve_similar" | "deny";
      reason?: string;
    } | null;
    if (!body?.decision) return apiError("INVALID_REQUEST", "无效的审批决定", 400);
    const outcome = mockResolveApproval(id, body.decision, body.reason);
    if (!outcome.ok) return apiError("APPROVAL_NOT_FOUND", "没有找到该审批请求", 404);
    return HttpResponse.json({ approval: outcome.approval });
  }),

  http.get(`${API}/usage`, async ({ request }) => {
    await delay(140);
    const url = new URL(request.url);
    const raw = url.searchParams.get("range") ?? "7d";
    if (raw !== "1d" && raw !== "7d" && raw !== "30d") {
      return apiError("INVALID_REQUEST", "无效的时间范围", 400);
    }
    const model = url.searchParams.get("model") || undefined;
    const sourceRaw = url.searchParams.get("source") || undefined;
    const validSources = new Set(["main", "subagent", "dreaming", "routine", "compaction"]);
    if (sourceRaw && !validSources.has(sourceRaw)) {
      return apiError("INVALID_REQUEST", "无效的来源筛选", 400);
    }
    return HttpResponse.json(
      mockUsageSummary(raw, {
        model,
        source: sourceRaw as "main" | "subagent" | "dreaming" | "routine" | "compaction" | undefined,
      }),
    );
  }),

  http.post(`${API}/usage/budget`, async ({ request }) => {
    await delay(140);
    const body = (await request.json().catch(() => null)) as {
      dailyTokenBudget?: unknown;
    } | null;
    const raw = body?.dailyTokenBudget;
    if (
      raw !== null &&
      raw !== 0 &&
      (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0 || raw > 1_000_000_000)
    ) {
      return apiError("INVALID_REQUEST", "每日预警阈值不合法", 400);
    }
    return HttpResponse.json(mockUpdateDailyTokenBudget(raw === 0 ? null : raw));
  }),

  http.get(`${API}/automations`, async ({ request }) => {
    await delay(140);
    return HttpResponse.json(mockGetAutomations());
  }),

  http.post(`${API}/routines/:id/pause`, async ({ request, params }) => {
    await delay(140);
    const res = mockSetRoutineStatus(Number(params.id), "paused");
    if (!res.ok) return apiError(res.code, res.message, res.status);
    return HttpResponse.json({ routine: res.routine });
  }),

  http.post(`${API}/routines/:id/resume`, async ({ request, params }) => {
    await delay(140);
    const res = mockSetRoutineStatus(Number(params.id), "active");
    if (!res.ok) return apiError(res.code, res.message, res.status);
    return HttpResponse.json({ routine: res.routine });
  }),

  http.post(`${API}/routines/:id/run-now`, async ({ request, params }) => {
    await delay(140);
    const res = mockRunRoutineNow(Number(params.id));
    if (!res.ok) return apiError(res.code, res.message, res.status);
    return HttpResponse.json({ run: res.run });
  }),

  http.delete(`${API}/routines/:id`, async ({ request, params }) => {
    await delay(140);
    const res = mockDeleteRoutine(Number(params.id));
    if (!res.ok) return apiError(res.code, res.message, res.status);
    return HttpResponse.json({ deleted: true, id: res.id });
  }),

  http.post(`${API}/watchers/:id/stop`, async ({ request, params }) => {
    await delay(140);
    const res = mockStopWatcher(Number(params.id));
    if (!res.ok) return apiError(res.code, res.message, res.status);
    return HttpResponse.json({ stopped: true, id: res.id });
  }),

  http.post(`${API}/watchers/digest/flush`, async ({ request }) => {
    await delay(180);
    return HttpResponse.json(mockFlushWatchDigest());
  }),

  /* ------------------ 评测捕获 ------------------ */

  http.get(`${API}/evals/captures`, async ({ request }) => {
    await delay(120);
    const url = new URL(request.url);
    const verdict = url.searchParams.get("verdict") ?? undefined;
    if (verdict !== undefined && verdict !== "bad" && verdict !== "good") {
      return apiError("INVALID_REQUEST", "verdict must be bad or good", 400);
    }
    const tag = url.searchParams.get("tag") ?? undefined;
    return HttpResponse.json(
      mockListEvalCaptures({
        ...(verdict === undefined ? {} : { verdict: verdict as EvalVerdict }),
        ...(tag === undefined ? {} : { tag }),
      }),
    );
  }),

  http.post(`${API}/evals/captures`, async ({ request }) => {
    await delay(160);
    const body = (await request.json().catch(() => null)) as EvalCaptureInput | null;
    if (!body) return apiError("INVALID_REQUEST", "请求不合法", 400);
    const result = mockCreateEvalCapture(body);
    if (!result.ok) return apiError(result.code, result.message, result.status);
    return HttpResponse.json({ capture: result.capture }, { status: 201 });
  }),

  http.delete(`${API}/evals/captures/:id`, async ({ params }) => {
    await delay(140);
    const result = mockDeleteEvalCapture(String(params.id));
    if (!result.ok) return apiError(result.code, result.message, result.status);
    return HttpResponse.json({ ok: true });
  }),

  /* ------------------ 回复风格设置 ------------------ */

  http.get(`${API}/settings/style`, async () => {
    await delay(120);
    return HttpResponse.json(mockGetReplyStyle());
  }),

  http.put(`${API}/settings/style`, async ({ request }) => {
    await delay(140);
    const body = (await request.json().catch(() => null)) as {
      preset?: ReplyStylePreset;
      customInstructions?: string;
    } | null;
    if (!body) return apiError("INVALID_REQUEST", "请求不合法", 400);
    const result = mockUpdateReplyStyle(body);
    if (!result.ok) return apiError(result.code, result.message, result.status);
    return HttpResponse.json(result.body);
  }),

  http.post(`${API}/reminders/:id/cancel`, async ({ request, params }) => {
    await delay(140);
    const res = mockCancelReminder(Number(params.id));
    if (!res.ok) return apiError(res.code, res.message, res.status);
    return HttpResponse.json({ reminder: res.reminder });
  }),

  /* ------------------ Browser Sub-Agent ------------------ */

  http.get(`${API}/browser/status`, async () => {
    await delay(120);
    return HttpResponse.json(mockBrowserStatus());
  }),

  http.get(`${API}/browser/screenshot`, async () => {
    await delay(180);
    const status = mockBrowserStatus();
    if (!status.connected) {
      return apiError("BROWSER_NOT_CONNECTED", "浏览器会话未连接", 409);
    }
    return HttpResponse.json(mockBrowserScreenshot());
  }),

  http.post(`${API}/browser/input`, async () => {
    await delay(20);
    const result = mockBrowserInputOk();
    if (!result.ok) {
      return apiError(result.code ?? "BROWSER_NOT_INTERACTIVE", "当前不可交互", result.status);
    }
    return HttpResponse.json({ ok: true });
  }),

  http.post(`${API}/browser/takeover`, async ({ request }) => {
    await delay(160);
    const body = (await request.json().catch(() => null)) as { active?: unknown } | null;
    return HttpResponse.json(mockBrowserTakeover(body?.active === true));
  }),

  http.post(`${API}/browser/navigate`, async ({ request }) => {
    await delay(120);
    const body = (await request.json().catch(() => null)) as { action?: unknown } | null;
    const action = body?.action;
    if (action !== "back" && action !== "forward" && action !== "reload") {
      return apiError("INVALID_REQUEST", "action 必须是 back / forward / reload", 400);
    }
    return HttpResponse.json(mockBrowserNavigate(action));
  }),

  http.post(`${API}/browser/session/reset`, async () => {
    await delay(260);
    return HttpResponse.json(mockBrowserReset());
  }),

  http.post(`${API}/browser/abort`, async () => {
    await delay(160);
    return HttpResponse.json(mockBrowserAbort());
  }),

  http.post(`${API}/browser/close`, async () => {
    await delay(140);
    return HttpResponse.json(mockBrowserClose());
  }),

  http.post(`${API}/mock/browser/demo`, async () => {
    await delay(100);
    mockTriggerBrowserDemo();
    return HttpResponse.json({ ok: true, status: mockBrowserStatus() });
  }),

  http.post(`${API}/browser/handoffs/:id/resolve`, async ({ request, params }) => {
    await delay(180);
    const body = (await request.json().catch(() => null)) as
      | { action?: unknown; code?: unknown; reason?: unknown }
      | null;
    const action = body?.action;
    if (action !== "continue" && action !== "submit_code" && action !== "abort") {
      return apiError("INVALID_REQUEST", "action 必须是 continue / submit_code / abort", 400);
    }
    let input: BrowserHandoffResolveInput;
    if (action === "submit_code") {
      if (typeof body?.code !== "string" || body.code.trim() === "") {
        return apiError("INVALID_REQUEST", "验证码不能为空", 400);
      }
      input = { action, code: body.code };
    } else if (action === "abort") {
      input = {
        action,
        ...(typeof body?.reason === "string" ? { reason: body.reason } : {}),
      };
    } else {
      input = { action };
    }
    const result = mockResolveBrowserHandoff(String(params.id), input);
    if (!result.ok) return apiError(result.code, result.message, result.status);
    return HttpResponse.json({ handoff: result.handoff });
  }),

  /** 浏览器实时推帧：status 事件走全局事件总线，frame 定时推送。 */
  http.get(`${API}/browser/stream`, async () => {
    let unsubscribe: (() => void) | undefined;
    let frameTimer: number | undefined;
    let closed = false;

    const cleanup = () => {
      closed = true;
      unsubscribe?.();
      if (frameTimer !== undefined) window.clearInterval(frameTimer);
    };

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (event: string, data: unknown) => {
          if (closed) return;
          try {
            controller.enqueue(
              encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
            );
          } catch {
            cleanup();
          }
        };

        send("status", mockBrowserStatus());
        if (mockBrowserStatus().connected) {
          send("frame", mockBrowserFrame());
          send("cursor", mockBrowserCursor());
        }
        unsubscribe = subscribeMockEvents(({ event, data }) => {
          if (event === "browser.status") send("status", data);
        });

        // mock 推帧与 AI 光标遥测：连接期间定时更新画面与光标轨迹。
        frameTimer = window.setInterval(() => {
          if (mockBrowserStatus().connected) {
            send("frame", mockBrowserFrame());
            send("cursor", mockBrowserCursor());
          }
        }, 1_000);
      },
      cancel() {
        cleanup();
      },
    });

    return new HttpResponse(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
      },
    });
  }),

  /* ------------------ 安全盲注 / 凭据管理 ------------------ */

  http.get(`${API}/secrets`, async () => {
    await delay(140);
    return HttpResponse.json(mockListSecrets());
  }),

  http.delete(`${API}/secrets/:id`, async ({ params }) => {
    await delay(180);
    const result = mockRevokeSecret(String(params.id));
    if (!result.ok) return apiError(result.code, result.message, result.status);
    return HttpResponse.json({ ok: true, id: result.id });
  }),

  http.get(`${API}/secret-injections/pending`, async () => {
    await delay(100);
    return HttpResponse.json(mockListPendingInjections());
  }),

  http.post(`${API}/secret-injections/:id/submit`, async ({ request, params }) => {
    await delay(220);
    const body = (await request.json().catch(() => null)) as
      | { values?: Record<string, string>; persist?: boolean }
      | null;
    const result = mockSubmitSecretInjection(String(params.id), {
      values: body?.values ?? {},
      persist: body?.persist === true,
    });
    if (!result.ok) return apiError(result.code, result.message, result.status);
    return HttpResponse.json({ ok: true, secret: result.secret });
  }),

  http.post(`${API}/secret-injections/:id/cancel`, async ({ request, params }) => {
    await delay(120);
    const body = (await request.json().catch(() => null)) as { reason?: unknown } | null;
    const reason =
      body?.reason === "denied" || body?.reason === "timeout" ? body.reason : "cancelled";
    const result = mockCancelSecretInjection(String(params.id), reason);
    if (!result.ok) return apiError(result.code, result.message, result.status);
    return HttpResponse.json({ ok: true });
  }),

  http.get(`${API}/events`, async ({ request }) => {

    let unsubscribe: (() => void) | undefined;
    let heartbeat: number | undefined;
    let closed = false;

    const cleanup = () => {
      closed = true;
      unsubscribe?.();
      if (heartbeat !== undefined) window.clearInterval(heartbeat);
    };

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (event: string, data: unknown) => {
          if (closed) return;
          try {
            controller.enqueue(
              encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
            );
          } catch {
            cleanup();
          }
        };

        send("snapshot", mockSnapshot());

        unsubscribe = subscribeMockEvents(({ event, data }) => send(event, data));

        // 若连接建立时已有活动请求，补一条便于 UI 立刻进入 running。
        const active = mockActiveRequest();
        if (active?.status === "running") {
          send("request.running", { requestId: active.requestId });
        }

        heartbeat = window.setInterval(() => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(": heartbeat\n\n"));
          } catch {
            cleanup();
          }
        }, 15_000);
      },
      cancel() {
        cleanup();
      },
    });

    return new HttpResponse(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
      },
    });
  }),
];
