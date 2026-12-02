import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { EventHub } from "../http/events.js";
import type { ApprovalCaller, ApprovalEvaluation, ApprovalRuleId } from "./policy.js";

export type ApprovalDecision = "approve_once" | "approve_similar" | "deny";

export type ApprovalStatus =
  | "pending"
  | "approved_once"
  | "approved_similar"
  | "denied"
  | "expired"
  | "aborted"
  | "interrupted";

export type ApprovalRequestView = {
  readonly id: string;
  readonly status: ApprovalStatus;
  readonly caller: ApprovalCaller;
  readonly toolName: string;
  readonly args: unknown;
  readonly rule: ApprovalRuleId;
  readonly reason: string;
  readonly categoryKey: string;
  readonly summary: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly resolvedAt: string | null;
  readonly decisionReason: string | null;
};

export type RequestApprovalInput = {
  readonly runScopeId: string;
  readonly caller: ApprovalCaller;
  readonly toolName: string;
  readonly args: unknown;
  readonly evaluation: Extract<ApprovalEvaluation, { readonly sensitive: true }>;
};

export type ApprovalOutcome =
  | { readonly allowed: true; readonly cached?: boolean; readonly approvalId?: string }
  | { readonly allowed: false; readonly reason: string; readonly approvalId?: string };

export type DurableApprovalSignalPayload = {
  readonly allowed: boolean;
  readonly approvalId: string;
  readonly reason?: string;
};

export type DurableSignalDeliverer = (
  taskId: number,
  signalKey: string,
  payload: DurableApprovalSignalPayload,
) => Promise<void>;

export type RegisterDurableApprovalInput = RequestApprovalInput & {
  readonly id: string;
  readonly taskId: number;
  readonly signalKey: string;
  readonly expiresAtMs: number;
};

export type RegisterDurableApprovalResult =
  | { readonly state: "pending"; readonly view: ApprovalRequestView }
  | { readonly state: "resolved"; readonly allowed: boolean; readonly reason?: string };

export type ApprovalServiceOptions = {
  /** SQLite file path (or `:memory:` for tests). */
  readonly dbPath: string;
  /** Optional SSE hub for broadcasting `approval.requested` / `approval.resolved`. */
  readonly hub?: EventHub;
  /** Default pending timeout in milliseconds. Defaults to 30 minutes. */
  readonly defaultTimeoutMs?: number;
  /** Notified whenever the count of active approval waits transitions 0 <-> >0. */
  readonly onWaitActiveChange?: (waiting: boolean) => void;
  /** Process shutdown signal: aborts occurring after shutdown starts are recorded as `interrupted`. */
  readonly shutdownSignal?: AbortSignal;
  readonly log?: (line: string) => void;
};

type PendingWaiter = {
  readonly view: ApprovalRequestView;
  readonly runScopeId: string;
  readonly timer: NodeJS.Timeout;
  readonly cleanupAbort: () => void;
  readonly resolve: (outcome: ApprovalOutcome) => void;
  readonly reject: (error: unknown) => void;
};

type DurablePendingEntry = {
  readonly view: ApprovalRequestView;
  readonly runScopeId: string;
  readonly taskId: number;
  readonly signalKey: string;
};

type ApprovalRow = {
  readonly id: string;
  readonly status: ApprovalStatus;
  readonly run_scope_id: string;
  readonly caller_json: string;
  readonly tool_name: string;
  readonly args_json: string;
  readonly rule: ApprovalRuleId;
  readonly reason: string;
  readonly category_key: string;
  readonly summary: string;
  readonly created_at: string;
  readonly expires_at: string;
  readonly resolved_at: string | null;
  readonly decision_reason: string | null;
  readonly durable_task_id?: number | null;
  readonly signal_key?: string | null;
};

const DEFAULT_APPROVAL_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_ARGS_JSON_BYTES = 32_768;

function serializeArgs(args: unknown): string {
  try {
    const raw = JSON.stringify(args ?? {});
    if (Buffer.byteLength(raw, "utf8") <= MAX_ARGS_JSON_BYTES) return raw;
    return JSON.stringify({ _truncated: true, preview: raw.slice(0, 4_000) });
  } catch {
    return JSON.stringify({ _unserializable: true });
  }
}

function parseJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function rowToView(row: ApprovalRow): ApprovalRequestView {
  return {
    id: row.id,
    status: row.status,
    caller: parseJsonSafe(row.caller_json) as ApprovalCaller,
    toolName: row.tool_name,
    args: parseJsonSafe(row.args_json),
    rule: row.rule,
    reason: row.reason,
    categoryKey: row.category_key,
    summary: row.summary,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    resolvedAt: row.resolved_at,
    decisionReason: row.decision_reason,
  };
}

function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error("Approval wait aborted");
  err.name = "AbortError";
  return err;
}

/**
 * Durable runtime approval engine (ADR-0006 + pi-durable 1.7.0 Gate Sleep / Signals).
 *
 * Persists approval requests in SQLite and routes them to the owner's single web entry via SSE.
 * - Main-agent calls park durably in `beforeTool` via `defineSignal` + `GateSleep` and survive
 *   process restarts (`durable_task_id` + `signal_key`).
 * - Disposable sub-agent calls suspend in memory and fail safe as `interrupted` on restart.
 */
export class ApprovalService {
  private readonly db: DatabaseSync;
  private readonly hub: EventHub | undefined;
  private readonly defaultTimeoutMs: number;
  private readonly onWaitActiveChange: ((waiting: boolean) => void) | undefined;
  private readonly shutdownSignal: AbortSignal | undefined;
  private readonly log: (line: string) => void;
  private readonly pending = new Map<string, PendingWaiter>();
  private readonly durablePending = new Map<string, DurablePendingEntry>();
  private durableDeliverer: DurableSignalDeliverer | undefined;
  private readonly runAllowlists = new Map<string, Set<string>>();
  private readonly waitListeners = new Set<(waiting: boolean) => void>();
  private closed = false;

  constructor(options: ApprovalServiceOptions) {
    if (options.dbPath !== ":memory:") {
      mkdirSync(dirname(options.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(options.dbPath);
    this.hub = options.hub;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
    this.onWaitActiveChange = options.onWaitActiveChange;
    this.shutdownSignal = options.shutdownSignal;
    this.log = options.log ?? ((line) => console.error(line));
    this.initSchema();
    this.markStalePendingInterrupted();
    this.hydrateDurablePending();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS approval_requests (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        run_scope_id TEXT NOT NULL,
        caller_json TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        args_json TEXT NOT NULL,
        rule TEXT NOT NULL,
        reason TEXT NOT NULL,
        category_key TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        resolved_at TEXT,
        decision_reason TEXT,
        durable_task_id INTEGER,
        signal_key TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_approval_requests_status ON approval_requests(status, created_at);
    `);
    const columns = new Set(
      (this.db.prepare("PRAGMA table_info(approval_requests)").all() as { name: string }[]).map((col) => col.name),
    );
    if (!columns.has("durable_task_id")) {
      this.db.exec("ALTER TABLE approval_requests ADD COLUMN durable_task_id INTEGER");
    }
    if (!columns.has("signal_key")) {
      this.db.exec("ALTER TABLE approval_requests ADD COLUMN signal_key TEXT");
    }
  }

  private markStalePendingInterrupted(): void {
    const now = new Date().toISOString();
    // Only non-durable (in-memory waiter / disposable sub-agent) pending rows die across restarts.
    // Durable gate-sleep rows keep `pending` status so the reopened Harness can resume them.
    this.db.prepare(`
      UPDATE approval_requests
      SET status = 'interrupted', resolved_at = ?, decision_reason = 'Process restarted before approval was resolved'
      WHERE status = 'pending' AND durable_task_id IS NULL
    `).run(now);
  }

  private hydrateDurablePending(): void {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const rows = this.db.prepare(`
      SELECT * FROM approval_requests
      WHERE status = 'pending' AND durable_task_id IS NOT NULL AND signal_key IS NOT NULL
      ORDER BY created_at ASC
    `).all() as unknown as ApprovalRow[];
    for (const row of rows) {
      const expiresMs = Date.parse(row.expires_at);
      if (Number.isFinite(expiresMs) && expiresMs <= nowMs) {
        this.db.prepare(`
          UPDATE approval_requests
          SET status = 'expired', resolved_at = ?, decision_reason = 'Approval request expired while offline'
          WHERE id = ? AND status = 'pending'
        `).run(nowIso, row.id);
        continue;
      }
      this.durablePending.set(row.id, {
        view: rowToView(row),
        runScopeId: row.run_scope_id,
        taskId: row.durable_task_id!,
        signalKey: row.signal_key!,
      });
    }
  }

  /** Default pending timeout in milliseconds. */
  get timeoutMs(): number {
    return this.defaultTimeoutMs;
  }

  /** Whether a category has been approved for the remainder of `runScopeId`. */
  isCategoryAllowed(runScopeId: string, categoryKey: string): boolean {
    return this.runAllowlists.get(runScopeId)?.has(categoryKey) === true;
  }

  /**
   * Bind the durable Harness signal deliverer and reconcile hydrated pending approvals against
   * live tasks. Any durable pending row whose task is already terminal or missing is settled as
   * `interrupted` so stale cards never linger in the UI.
   */
  async attachDurableDeliverer(
    deliverer: DurableSignalDeliverer,
    isTaskLive?: (taskId: number) => Promise<boolean>,
  ): Promise<void> {
    this.durableDeliverer = deliverer;
    if (isTaskLive !== undefined && this.durablePending.size > 0) {
      const nowIso = new Date().toISOString();
      for (const [id, entry] of [...this.durablePending.entries()]) {
        let live = false;
        try {
          live = await isTaskLive(entry.taskId);
        } catch {
          live = false;
        }
        if (!live) {
          this.durablePending.delete(id);
          this.db.prepare(`
            UPDATE approval_requests
            SET status = 'interrupted', resolved_at = ?, decision_reason = 'Durable task ended before approval was resolved'
            WHERE id = ? AND status = 'pending'
          `).run(nowIso, id);
          this.hub?.broadcast("approval.resolved", {
            ...entry.view,
            status: "interrupted",
            resolvedAt: nowIso,
            decisionReason: "Durable task ended before approval was resolved",
          });
        }
      }
    }
    if (this.pendingCount > 0) this.notifyWaitActive(true);
  }

  /**
   * Idempotently register a durable gate-sleep approval for `beforeTool`.
   * Re-running after a wake or restart returns the stored pending view without duplicating rows,
   * or returns the already-settled outcome if the owner resolved it before the signal landed.
   */
  registerDurablePending(input: RegisterDurableApprovalInput): RegisterDurableApprovalResult {
    if (this.closed) {
      return { state: "resolved", allowed: false, reason: "Approval service is closed" };
    }
    const existing = this.db.prepare("SELECT * FROM approval_requests WHERE id = ?").get(input.id) as ApprovalRow | undefined;
    if (existing !== undefined) {
      if (existing.status === "approved_once" || existing.status === "approved_similar") {
        if (existing.status === "approved_similar") {
          this.allowCategory(existing.run_scope_id, existing.category_key);
        }
        return { state: "resolved", allowed: true };
      }
      if (existing.status !== "pending") {
        const reason = existing.status === "expired"
          ? "审批请求已超时，操作已自动拒绝"
          : (existing.decision_reason !== null
              ? `Owner 拒绝了该敏感操作：${existing.decision_reason}`
              : "Owner 拒绝了该敏感操作，请改用安全方案或向 Owner 说明。");
        return { state: "resolved", allowed: false, reason };
      }
      const view = rowToView(existing);
      if (!this.durablePending.has(existing.id)) {
        const wasEmpty = this.pendingCount === 0;
        this.durablePending.set(existing.id, {
          view,
          runScopeId: existing.run_scope_id,
          taskId: existing.durable_task_id ?? input.taskId,
          signalKey: existing.signal_key ?? input.signalKey,
        });
        if (wasEmpty) this.notifyWaitActive(true);
      }
      return { state: "pending", view };
    }

    const createdAt = new Date().toISOString();
    const expiresAt = new Date(input.expiresAtMs).toISOString();
    const argsJson = serializeArgs(input.args);
    const parsedArgs = parseJsonSafe(argsJson);

    this.db.prepare(`
      INSERT INTO approval_requests (
        id, status, run_scope_id, caller_json, tool_name, args_json,
        rule, reason, category_key, summary, created_at, expires_at, resolved_at, decision_reason,
        durable_task_id, signal_key
      ) VALUES (?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
    `).run(
      input.id,
      input.runScopeId,
      JSON.stringify(input.caller),
      input.toolName,
      argsJson,
      input.evaluation.rule,
      input.evaluation.reason,
      input.evaluation.categoryKey,
      input.evaluation.summary,
      createdAt,
      expiresAt,
      input.taskId,
      input.signalKey,
    );

    const view: ApprovalRequestView = {
      id: input.id,
      status: "pending",
      caller: input.caller,
      toolName: input.toolName,
      args: parsedArgs,
      rule: input.evaluation.rule,
      reason: input.evaluation.reason,
      categoryKey: input.evaluation.categoryKey,
      summary: input.evaluation.summary,
      createdAt,
      expiresAt,
      resolvedAt: null,
      decisionReason: null,
    };

    const wasEmpty = this.pendingCount === 0;
    this.durablePending.set(input.id, {
      view,
      runScopeId: input.runScopeId,
      taskId: input.taskId,
      signalKey: input.signalKey,
    });
    if (wasEmpty) this.notifyWaitActive(true);
    this.hub?.broadcast("approval.requested", view);
    return { state: "pending", view };
  }

  /** Settle any still-pending durable approval associated with `taskId` (e.g. on expiry or abort). */
  settleDurableByTask(taskId: number, status: "expired" | "aborted" | "interrupted", reason: string): void {
    if (this.closed) return;
    const nowIso = new Date().toISOString();
    for (const [id, entry] of [...this.durablePending.entries()]) {
      if (entry.taskId !== taskId) continue;
      this.durablePending.delete(id);
      try {
        this.db.prepare(`
          UPDATE approval_requests
          SET status = ?, resolved_at = ?, decision_reason = ?
          WHERE id = ? AND status = 'pending'
        `).run(status, nowIso, reason, id);
      } catch (error) {
        this.log(`Durable approval settle failed (${id}): ${error instanceof Error ? error.message : String(error)}`);
      }
      this.hub?.broadcast("approval.resolved", {
        ...entry.view,
        status,
        resolvedAt: nowIso,
        decisionReason: reason,
      });
    }
    if (this.pendingCount === 0) this.notifyWaitActive(false);
  }

  private allowCategory(runScopeId: string, categoryKey: string): void {
    let set = this.runAllowlists.get(runScopeId);
    if (set === undefined) {
      set = new Set<string>();
      this.runAllowlists.set(runScopeId, set);
    }
    set.add(categoryKey);
  }

  /** Subscribe to transitions between 0 active waits and >0 active waits (used to pause turn timers). */
  subscribeWaitActive(listener: (waiting: boolean) => void): () => void {
    this.waitListeners.add(listener);
    return () => {
      this.waitListeners.delete(listener);
    };
  }

  private notifyWaitActive(waiting: boolean): void {
    this.onWaitActiveChange?.(waiting);
    for (const listener of [...this.waitListeners]) listener(waiting);
  }

  /** Number of currently suspended approval waits (in-memory + durable gate sleep). */
  get pendingCount(): number {
    return this.pending.size + this.durablePending.size;
  }

  /** Currently pending approval requests (in creation order) for SSE snapshots & HTTP polling. */
  listPending(): ApprovalRequestView[] {
    const items = [
      ...[...this.pending.values()].map((entry) => entry.view),
      ...[...this.durablePending.values()].map((entry) => entry.view),
    ];
    items.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
    return items;
  }

  /** Lookup a persisted approval request by id (pending or historical). */
  get(id: string): ApprovalRequestView | undefined {
    const row = this.db.prepare("SELECT * FROM approval_requests WHERE id = ?").get(id) as ApprovalRow | undefined;
    return row === undefined ? undefined : rowToView(row);
  }

  /** Clear cached "approve similar" allowances when a turn or sub-agent run finishes. */
  clearRunScope(runScopeId: string): void {
    this.runAllowlists.delete(runScopeId);
  }

  /**
   * Persist and await owner approval for a sensitive operation.
   * Observes `signal` so conversation abort or process shutdown never hangs.
   */
  requestApproval(input: RequestApprovalInput, signal?: AbortSignal): Promise<ApprovalOutcome> {
    if (this.closed) {
      return Promise.resolve({ allowed: false, reason: "Approval service is closed" });
    }
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal));
    }

    const allowedCategories = this.runAllowlists.get(input.runScopeId);
    if (allowedCategories?.has(input.evaluation.categoryKey)) {
      return Promise.resolve({ allowed: true, cached: true });
    }

    const id = `apr_${randomBytes(12).toString("hex")}`;
    const createdAtMs = Date.now();
    const createdAt = new Date(createdAtMs).toISOString();
    const expiresAt = new Date(createdAtMs + this.defaultTimeoutMs).toISOString();
    const argsJson = serializeArgs(input.args);
    const parsedArgs = parseJsonSafe(argsJson);

    this.db.prepare(`
      INSERT INTO approval_requests (
        id, status, run_scope_id, caller_json, tool_name, args_json,
        rule, reason, category_key, summary, created_at, expires_at, resolved_at, decision_reason
      ) VALUES (?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
    `).run(
      id,
      input.runScopeId,
      JSON.stringify(input.caller),
      input.toolName,
      argsJson,
      input.evaluation.rule,
      input.evaluation.reason,
      input.evaluation.categoryKey,
      input.evaluation.summary,
      createdAt,
      expiresAt,
    );

    const view: ApprovalRequestView = {
      id,
      status: "pending",
      caller: input.caller,
      toolName: input.toolName,
      args: parsedArgs,
      rule: input.evaluation.rule,
      reason: input.evaluation.reason,
      categoryKey: input.evaluation.categoryKey,
      summary: input.evaluation.summary,
      createdAt,
      expiresAt,
      resolvedAt: null,
      decisionReason: null,
    };

    const wasEmpty = this.pendingCount === 0;

    return new Promise<ApprovalOutcome>((resolvePromise, rejectPromise) => {
      const finalize = (
        status: Exclude<ApprovalStatus, "pending">,
        decisionReason: string | null,
      ): ApprovalRequestView => {
        const waiter = this.pending.get(id);
        if (waiter !== undefined) {
          clearTimeout(waiter.timer);
          waiter.cleanupAbort();
          this.pending.delete(id);
        }
        const resolvedAt = new Date().toISOString();
        try {
          this.db.prepare(`
            UPDATE approval_requests
            SET status = ?, resolved_at = ?, decision_reason = ?
            WHERE id = ? AND status = 'pending'
          `).run(status, resolvedAt, decisionReason, id);
        } catch (error) {
          this.log(`Approval update failed (${id}): ${error instanceof Error ? error.message : String(error)}`);
        }
        const updated: ApprovalRequestView = {
          ...view,
          status,
          resolvedAt,
          decisionReason,
        };
        this.hub?.broadcast("approval.resolved", updated);
        if (this.pendingCount === 0) this.notifyWaitActive(false);
        return updated;
      };

      const onAbort = () => {
        if (!this.pending.has(id)) return;
        const shuttingDown = this.closed || this.shutdownSignal?.aborted === true;
        finalize(
          shuttingDown ? "interrupted" : "aborted",
          shuttingDown ? "Process shutting down before approval was resolved" : "Execution aborted before approval",
        );
        rejectPromise(createAbortError(signal));
      };

      let cleanupAbort = () => {};
      if (signal !== undefined) {
        signal.addEventListener("abort", onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener("abort", onAbort);
      }

      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        finalize("expired", "Approval request timed out");
        resolvePromise({
          allowed: false,
          approvalId: id,
          reason: "审批请求已超时，操作已自动拒绝",
        });
      }, this.defaultTimeoutMs);
      timer.unref();

      this.pending.set(id, {
        view,
        runScopeId: input.runScopeId,
        timer,
        cleanupAbort,
        resolve: resolvePromise,
        reject: rejectPromise,
      });

      if (wasEmpty) this.notifyWaitActive(true);
      this.hub?.broadcast("approval.requested", view);
    });
  }

  /** Resolve a pending approval request from the owner's HTTP action. */
  resolve(
    id: string,
    input: { readonly decision: ApprovalDecision; readonly reason?: string },
  ):
    | { readonly ok: true; readonly approval: ApprovalRequestView }
    | { readonly ok: false; readonly reason: "not_found" | "already_resolved" } {
    const waiter = this.pending.get(id);
    const durable = waiter === undefined ? this.durablePending.get(id) : undefined;
    if (waiter === undefined && durable === undefined) {
      const existing = this.get(id);
      return { ok: false, reason: existing === undefined ? "not_found" : "already_resolved" };
    }

    const status: Exclude<ApprovalStatus, "pending"> =
      input.decision === "approve_once"
        ? "approved_once"
        : input.decision === "approve_similar"
          ? "approved_similar"
          : "denied";
    const trimmedReason = input.reason?.trim() || null;
    const resolvedAt = new Date().toISOString();
    const denyMessage = trimmedReason !== null
      ? `Owner 拒绝了该敏感操作：${trimmedReason}`
      : "Owner 拒绝了该敏感操作，请改用安全方案或向 Owner 说明。";

    if (waiter !== undefined) {
      clearTimeout(waiter.timer);
      waiter.cleanupAbort();
      this.pending.delete(id);

      this.db.prepare(`
        UPDATE approval_requests
        SET status = ?, resolved_at = ?, decision_reason = ?
        WHERE id = ? AND status = 'pending'
      `).run(status, resolvedAt, trimmedReason, id);

      if (input.decision === "approve_similar") {
        this.allowCategory(waiter.runScopeId, waiter.view.categoryKey);
      }

      const updated: ApprovalRequestView = {
        ...waiter.view,
        status,
        resolvedAt,
        decisionReason: trimmedReason,
      };

      this.hub?.broadcast("approval.resolved", updated);
      if (this.pendingCount === 0) this.notifyWaitActive(false);

      if (input.decision === "deny") {
        waiter.resolve({ allowed: false, approvalId: id, reason: denyMessage });
      } else {
        waiter.resolve({ allowed: true, approvalId: id });
      }

      return { ok: true, approval: updated };
    }

    // Durable gate-sleep approval: persist status and wake the parked ToolTask via signal.
    const entry = durable!;
    this.durablePending.delete(id);

    this.db.prepare(`
      UPDATE approval_requests
      SET status = ?, resolved_at = ?, decision_reason = ?
      WHERE id = ? AND status = 'pending'
    `).run(status, resolvedAt, trimmedReason, id);

    if (input.decision === "approve_similar") {
      this.allowCategory(entry.runScopeId, entry.view.categoryKey);
    }

    const updated: ApprovalRequestView = {
      ...entry.view,
      status,
      resolvedAt,
      decisionReason: trimmedReason,
    };

    this.hub?.broadcast("approval.resolved", updated);
    if (this.pendingCount === 0) this.notifyWaitActive(false);

    const payload: DurableApprovalSignalPayload = input.decision === "deny"
      ? { allowed: false, approvalId: id, reason: denyMessage }
      : { allowed: true, approvalId: id };
    if (this.durableDeliverer !== undefined) {
      void this.durableDeliverer(entry.taskId, entry.signalKey, payload).catch((error: unknown) => {
        this.log(`Durable approval signal delivery failed (${id}): ${error instanceof Error ? error.message : String(error)}`);
      });
    }

    return { ok: true, approval: updated };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const now = new Date().toISOString();
    for (const [id, waiter] of [...this.pending.entries()]) {
      clearTimeout(waiter.timer);
      waiter.cleanupAbort();
      this.pending.delete(id);
      try {
        this.db.prepare(`
          UPDATE approval_requests
          SET status = 'interrupted', resolved_at = ?, decision_reason = 'Service shutting down'
          WHERE id = ? AND status = 'pending'
        `).run(now, id);
      } catch {
        // Best-effort during shutdown.
      }
      waiter.reject(createAbortError());
    }
    // Durable gate-sleep approvals stay `pending` in SQLite across restarts so the reopened
    // Harness resumes them transparently; only clear our in-memory tracking structures here.
    this.durablePending.clear();
    this.durableDeliverer = undefined;
    this.runAllowlists.clear();
    this.waitListeners.clear();
    this.db.close();
  }
}
