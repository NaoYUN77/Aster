import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { errorCode } from "../errors.js";
import {
  defaultPriorityForKind,
  RuntimeError,
  type EventKind,
  type JsonValue,
  type RouteDecision,
  type RuntimeEvent,
} from "./contracts.js";
import { EventRouter, type RouterConfig } from "./event-router.js";
import { SqliteRuntimeEventStore, type EventFilter } from "./events-store.js";
import { SqliteResourceLeaseStore } from "./resource-leases.js";
import { SqliteToolReceiptStore } from "./tool-receipts.js";
import {
  ArtifactStore,
  CheckpointStore,
  OneShotRunner,
  SqliteTriggerRuleStore,
  type ApprovalCheckpoint,
  type ArtifactSlice,
  type CreateTriggerRuleInput,
  type NeedsApprovalEvent,
  type OneShotLaunchInput,
  type OneShotWorker,
  type RunExitEnvelope,
  type SpillOptions,
  type SpillResult,
  type TriggerRule,
  type UpdateTriggerRuleInput,
} from "./oneshot/index.js";

/**
 * The v7 runtime host: one lightweight coordinator that owns every durable runtime store, the
 * one-shot runner, the deterministic event router and the orphan-lease reaper. HTTP routes and
 * the agent's tool-output spill hook call its high-level methods; the host never calls a model.
 *
 * Layout: stores share `<dataDir>/runtime.sqlite` (WAL, busy_timeout); every run's artifacts and
 * checkpoints live under `<workspaceDir>/runs/` so the owner agent can also reach them with its
 * ordinary file tools. Boot always reaps the previous process's leftover leases, then a timer
 * keeps expiring them while the process lives.
 */

/** Delivery-lease identity for the in-process worker_direct dispatcher. */
const HOST_WORKER_ID = "runtime-host";
/** Claim lease long enough to cover rule matching plus cold-starting a worker. */
const HOST_CLAIM_LEASE_MS = 60_000;
/** Default orphan-lease sweep cadence. */
const DEFAULT_REAPER_INTERVAL_MS = 30_000;
/** Receipts untouched for this long are presumed abandoned by a dead worker. */
const DEFAULT_RECEIPT_STALE_MS = 5 * 60_000;
/** Runs the host remembers `done` promises for; older entries drop out of `waitRun`. */
const RUN_TRACK_LIMIT = 512;
/** Fixed run id for tool-output spills produced by the main agent's tool wrapper. */
export const MAIN_AGENT_SPILL_RUN_ID = "main";

export type RuntimeHostOptions = {
  /** Directory holding `runtime.sqlite`. */
  readonly dataDir: string;
  /** Run artifacts/checkpoints root: `<workspaceDir>/runs`. */
  readonly workspaceDir: string;
  /**
   * Worker executed by every one-shot run (trigger dispatch, run-now, approval resume).
   * Resolved lazily so the host can open before the agent exists.
   */
  readonly worker?: () => OneShotWorker | undefined;
  /** Deterministic router configuration: generic rules, quiet hours, fallback action. */
  readonly router?: RouterConfig;
  readonly now?: () => number;
  readonly reaperIntervalMs?: number;
  readonly receiptStaleMs?: number;
  /** Abort signal: on abort the reaper stops and the host closes. */
  readonly signal?: AbortSignal;
  /** Observer fired after each ingest with the stored row and the route decision. */
  readonly onEvent?: (event: RuntimeEvent, decision: RouteDecision) => void;
  /** Observer fired when a worker exits for approval (after its checkpoint is durable). */
  readonly onNeedsApproval?: (event: NeedsApprovalEvent) => void;
  /** Observer fired once per settled run with its contract-valid envelope. */
  readonly onFinished?: (envelope: RunExitEnvelope) => void;
  readonly log?: (line: string) => void;
};

export type RuntimeEventIngestInput = {
  readonly kind: EventKind;
  readonly source: string;
  readonly dedupeKey?: string;
  readonly payload?: JsonValue;
  readonly priority?: 0 | 1 | 2;
  readonly maxAttempts?: number;
  readonly notBefore?: number;
};

export type DispatchedRun = {
  readonly ruleId: string;
  readonly runId: string;
};

export type RuntimeEventIngestResult = {
  readonly inserted: boolean;
  readonly event: RuntimeEvent;
  readonly decision: RouteDecision;
  /** Worker runs started for this event (worker_direct only). */
  readonly dispatched: readonly DispatchedRun[];
};

export type PendingApproval = {
  readonly approvalId: string;
  readonly runId: string;
  readonly jobId: string;
  readonly toolName: string;
  readonly summary: string;
  readonly checkpointPath: string;
  readonly createdAt: string;
};

export type RunDirectoryEntry = {
  readonly runId: string;
  readonly updatedAtMs: number;
  readonly artifacts: readonly { readonly name: string; readonly bytes: number }[];
  /** Present when a checkpoint file exists; `consumed` flips once a decision lands. */
  readonly checkpoint?: { readonly consumed: boolean; readonly approvalId: string };
};

export type RuntimeOverview = {
  readonly activeRuns: ReturnType<OneShotRunner["activeRuns"]>;
  readonly pendingApprovals: readonly PendingApproval[];
  readonly activeLeases: ReturnType<SqliteResourceLeaseStore["list"]>;
  readonly recentEvents: readonly RuntimeEvent[];
  readonly deadLetters: readonly RuntimeEvent[];
  readonly triggers: readonly TriggerRule[];
  readonly stats: Record<string, number>;
};

export type ApprovalResolution =
  | { readonly resolved: "approved"; readonly runId: string; readonly checkpointPath: string }
  | { readonly resolved: "denied"; readonly checkpointPath: string };

export type WaitRunResult =
  | { readonly timedOut: false; readonly envelope: RunExitEnvelope }
  | { readonly timedOut: true };

/** Scalar event attributes the trigger-rule matcher can compare against. */
function eventAttributes(event: Pick<RuntimeEvent, "kind" | "source" | "payload">): Record<string, unknown> {
  const out: Record<string, unknown> = { kind: event.kind, source: event.source };
  const payload = event.payload;
  if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
    for (const [key, value] of Object.entries(payload)) {
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        out[key] = value;
      }
    }
  }
  return out;
}

/** `{{key}}` placeholders resolve against event attributes; unknown keys stay literal. */
function renderObjective(template: string, attributes: Record<string, unknown>): string {
  return template.replace(/\{\{\s*([A-Za-z0-9_.-]{1,64})\s*\}\}/g, (match, key: string) =>
    attributes[key] === undefined ? match : String(attributes[key]));
}

export class RuntimeHost {
  readonly events: SqliteRuntimeEventStore;
  readonly leases: SqliteResourceLeaseStore;
  readonly receipts: SqliteToolReceiptStore;
  readonly triggerRules: SqliteTriggerRuleStore;
  readonly artifacts: ArtifactStore;
  readonly checkpoints: CheckpointStore;
  readonly runner: OneShotRunner;

  readonly #options: RuntimeHostOptions;
  readonly #router: EventRouter;
  readonly #log: (line: string) => void;
  readonly #runs = new Map<string, Promise<RunExitEnvelope>>();
  readonly #reaper: ReturnType<typeof setInterval> | undefined;
  #closed = false;

  constructor(options: RuntimeHostOptions) {
    this.#options = options;
    this.#log = options.log ?? ((line) => console.error(line));
    mkdirSync(options.dataDir, { recursive: true });
    mkdirSync(options.workspaceDir, { recursive: true });
    const dbPath = join(options.dataDir, "runtime.sqlite");
    this.events = new SqliteRuntimeEventStore(dbPath);
    this.leases = new SqliteResourceLeaseStore(dbPath);
    this.receipts = new SqliteToolReceiptStore(dbPath);
    this.triggerRules = new SqliteTriggerRuleStore(dbPath);
    this.artifacts = new ArtifactStore(options.workspaceDir);
    this.checkpoints = new CheckpointStore(options.workspaceDir);
    this.#router = new EventRouter(options.router ?? {});
    this.runner = new OneShotRunner({
      workspaceDir: options.workspaceDir,
      artifactStore: this.artifacts,
      checkpointStore: this.checkpoints,
      ...(options.now === undefined ? {} : { now: options.now }),
      revokeLease: (runId) => {
        const report = this.leases.revokeByRun(runId);
        for (const error of report.errors) {
          this.#log(`lease teardown ${error.resourceKey}: ${error.code}`);
        }
      },
      onNeedsApproval: (event) => {
        try {
          options.onNeedsApproval?.(event);
        } catch (error) {
          this.#log(`runtime onNeedsApproval observer failed: ${errorCode(error)}`);
        }
      },
      onFinished: (envelope) => {
        try {
          options.onFinished?.(envelope);
        } catch (error) {
          this.#log(`runtime onFinished observer failed: ${errorCode(error)}`);
        }
      },
      log: (line) => this.#log(line),
    });

    // Whatever the previous process left behind is orphaned by definition: tear it down before
    // the runtime accepts work, then keep sweeping on a timer while this process lives.
    const boot = this.leases.reapAllOnBoot();
    if (boot.reaped.length > 0) {
      this.#log(`runtime reaper: cleared ${boot.reaped.length} orphaned lease(s) from the previous process`);
    }
    const interval = options.reaperIntervalMs ?? DEFAULT_REAPER_INTERVAL_MS;
    if (interval > 0) {
      this.#reaper = setInterval(() => this.#sweep(), interval);
      this.#reaper.unref?.();
    }
    options.signal?.addEventListener("abort", () => {
      void this.close().catch((error: unknown) => {
        this.#log(`runtime host close failed: ${errorCode(error)}`);
      });
    }, { once: true });
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  #sweep(): void {
    if (this.#closed) return;
    const now = this.#now();
    try {
      const report = this.leases.reapExpired(now);
      for (const error of report.errors) {
        this.#log(`lease teardown ${error.resourceKey}: ${error.code}`);
      }
      const stale = this.receipts.markStaleInFlightAsUncertain(
        now - (this.#options.receiptStaleMs ?? DEFAULT_RECEIPT_STALE_MS),
        now,
      );
      if (report.reaped.length > 0 || stale > 0) {
        this.#log(`runtime reaper: reaped ${report.reaped.length} lease(s), marked ${stale} stale receipt(s) uncertain`);
      }
    } catch (error) {
      this.#log(`runtime reaper failed: ${errorCode(error)}`);
    }
  }

  #worker(): OneShotWorker {
    const worker = this.#options.worker?.();
    if (worker === undefined) {
      throw new RuntimeError("EVENT_STATE_CONFLICT", "no one-shot worker is configured");
    }
    return worker;
  }

  #track(started: { readonly runId: string; readonly done: Promise<RunExitEnvelope> }): void {
    this.#runs.set(started.runId, started.done);
    while (this.#runs.size > RUN_TRACK_LIMIT) {
      const oldest = this.#runs.keys().next().value;
      if (oldest === undefined) break;
      this.#runs.delete(oldest);
    }
    void started.done.catch(() => undefined);
  }

  /** Cold-start a run through the shared tracking path. */
  launch(input: OneShotLaunchInput): { readonly runId: string } {
    const started = this.runner.startRun(input, this.#worker());
    this.#track(started);
    return { runId: started.runId };
  }

  /**
   * Route then persist one event. Enabled trigger rules are the authoritative worker_direct
   * matcher — their `sourceFilter` compares event attributes the generic router never sees —
   * so a rule hit overrides the router's decision before enqueue. A worker_direct delivery is
   * then drained in-process: claimed, dispatched to every matching rule and completed.
   */
  ingestEvent(input: RuntimeEventIngestInput): RuntimeEventIngestResult {
    const now = this.#now();
    const attributes = eventAttributes({
      kind: input.kind,
      source: input.source,
      payload: input.payload ?? null,
    });
    const matched = this.triggerRules.matchRules({
      kind: input.kind,
      source: input.source,
      attributes,
    });
    const decision: RouteDecision = matched.length > 0
      ? {
          action: "worker_direct",
          ruleId: matched[0]!.ruleId,
          reason: `matched trigger rule ${matched[0]!.name}`,
        }
      : this.#router.route({
          kind: input.kind,
          source: input.source,
          priority: input.priority ?? defaultPriorityForKind(input.kind),
          now,
        });
    const result = this.events.enqueue({
      kind: input.kind,
      source: input.source,
      dedupeKey: input.dedupeKey ?? `http:${randomUUID()}`,
      priority: input.priority ?? defaultPriorityForKind(input.kind),
      ...(input.payload === undefined ? {} : { payload: input.payload }),
      decision,
      ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
      ...(input.notBefore === undefined ? {} : { notBefore: input.notBefore }),
      now,
    });
    try {
      this.#options.onEvent?.(result.event, decision);
    } catch (error) {
      this.#log(`runtime onEvent observer failed: ${errorCode(error)}`);
    }
    const dispatched = result.inserted && decision.action === "worker_direct"
      ? this.#drainWorkerDirect(now)
      : [];
    return { ...result, decision, dispatched };
  }

  /**
   * Claim every deliverable worker_direct event and hand it to the trigger rules it matches.
   * The claim/completion pair keeps at-least-once semantics: a host that dies between claim and
   * complete leaves an expiring lease another process can take over.
   */
  #drainWorkerDirect(now: number): DispatchedRun[] {
    const dispatched: DispatchedRun[] = [];
    for (;;) {
      const claimed = this.events.claimNext({
        routeTarget: "worker_direct",
        workerId: HOST_WORKER_ID,
        leaseMs: HOST_CLAIM_LEASE_MS,
        now,
      });
      if (claimed === undefined) return dispatched;
      try {
        const attributes = eventAttributes(claimed);
        const rules = this.triggerRules.matchRules({
          kind: claimed.kind,
          source: claimed.source,
          attributes,
        });
        if (rules.length === 0) {
          this.#log(`runtime event ${claimed.eventId}: worker_direct but no trigger rule matched`);
        }
        for (const rule of rules) {
          const { runId } = this.launch({
            jobId: `trigger:${rule.ruleId}`,
            eventId: claimed.eventId,
            objective: renderObjective(rule.objectiveTemplate, attributes),
            ...(rule.allowedTools.length === 0 ? {} : { allowedTools: rule.allowedTools }),
            ...(rule.modelHint === null ? {} : { modelHint: rule.modelHint }),
          });
          dispatched.push({ ruleId: rule.ruleId, runId });
        }
        this.events.complete(claimed.eventId, claimed.fencingToken, this.#now());
      } catch (error) {
        this.events.fail(claimed.eventId, claimed.fencingToken, errorCode(error), {}, this.#now());
      }
    }
  }

  /** Operator-fired run of one rule: works on enabled and disabled rules alike. */
  triggerRuleNow(ruleId: string): { readonly runId: string } {
    const rule = this.triggerRules.getRule(ruleId);
    if (rule === undefined) {
      throw new RuntimeError("EVENT_NOT_FOUND", `trigger rule ${ruleId} does not exist`);
    }
    return this.launch({
      jobId: `trigger:${rule.ruleId}`,
      objective: rule.objectiveTemplate,
      ...(rule.allowedTools.length === 0 ? {} : { allowedTools: rule.allowedTools }),
      ...(rule.modelHint === null ? {} : { modelHint: rule.modelHint }),
    });
  }

  /** Kill a live run: abort signal, lease revoke, then await teardown. */
  async cancelRun(runId: string): Promise<RunExitEnvelope> {
    const envelope = await this.runner.cancelRun(runId, "cancelled via API");
    if (envelope === undefined) {
      throw new RuntimeError("EVENT_NOT_FOUND", `run ${runId} is not active`);
    }
    return envelope;
  }

  /** Settle a pending approval: approve respawns a fresh worker on the checkpoint; deny consumes it. */
  async resolveApproval(approvalId: string, decision: "approved" | "denied"): Promise<ApprovalResolution> {
    const pending = this.#findCheckpoint(approvalId);
    if (pending === undefined) {
      throw new RuntimeError("EVENT_NOT_FOUND", `no pending approval ${approvalId}`);
    }
    if (decision === "denied") {
      this.checkpoints.markCheckpointConsumed(pending.path, "denied");
      return { resolved: "denied", checkpointPath: pending.path };
    }
    const { run, checkpoint } = await this.runner.resumeAfterApproval(
      pending.path,
      { approvalId, decision: "approved" },
      this.#worker(),
    );
    void checkpoint;
    this.#track(run);
    return { resolved: "approved", runId: run.runId, checkpointPath: pending.path };
  }

  /** The run's `done` promise when the host still tracks it, else undefined. */
  async waitRun(runId: string, timeoutMs: number): Promise<WaitRunResult | undefined> {
    const done = this.#runs.get(runId);
    if (done === undefined) return undefined;
    const bounded = Math.max(0, Math.min(timeoutMs, 120_000));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout("timeout"), bounded);
      timer.unref?.();
    });
    const outcome = await Promise.race([done.then(() => "done" as const), timeout]);
    if (timer !== undefined) clearTimeout(timer);
    return outcome === "done" ? { timedOut: false, envelope: await done } : { timedOut: true };
  }

  /** Bounded slice of `runs/<runId>/artifacts/<name>`; ids are validated path segments. */
  readArtifactSlice(
    runId: string,
    name: string,
    options: { offsetLines?: number; maxLines?: number; maxChars?: number } = {},
  ): ArtifactSlice {
    return this.artifacts.readArtifactSlice(
      join(this.artifacts.runsRoot, runId, "artifacts", name),
      options,
    );
  }

  /** Spill sink for the main agent's tool wrapper; shares the runs tree with workers. */
  spillToolOutput(toolName: string, rawText: string, options: SpillOptions = {}): SpillResult {
    return this.artifacts.spillOversizedToolOutput(MAIN_AGENT_SPILL_RUN_ID, toolName, rawText, options);
  }

  /** True when `path` (workspace-relative or absolute) lands inside the runs root. */
  isArtifactPath(path: string): boolean {
    return this.artifacts.isInsideRuns(resolve(this.artifacts.workspaceDir, path));
  }

  /** Unconsumed approval checkpoints on disk, newest first. Survives restarts by construction. */
  pendingApprovals(): PendingApproval[] {
    const out: PendingApproval[] = [];
    for (const runId of this.#runDirs()) {
      const path = this.checkpoints.checkpointPath(runId);
      const checkpoint = this.#readCheckpoint(path);
      if (checkpoint === undefined || checkpoint.consumedAt !== null) continue;
      out.push({
        approvalId: checkpoint.approvalId,
        runId: checkpoint.runId,
        jobId: checkpoint.jobId,
        toolName: checkpoint.pendingAction.toolName,
        summary: checkpoint.summary,
        checkpointPath: path,
        createdAt: checkpoint.createdAt,
      });
    }
    return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }

  /** Run directory listing for the workbench, newest first. */
  listRuns(limit = 50): RunDirectoryEntry[] {
    const rows: RunDirectoryEntry[] = [];
    for (const runId of this.#runDirs()) {
      const dir = this.artifacts.runDir(runId);
      let updatedAtMs = 0;
      try {
        updatedAtMs = statSync(dir).mtimeMs;
      } catch {
        continue;
      }
      const artifacts: { name: string; bytes: number }[] = [];
      try {
        for (const name of readdirSync(join(dir, "artifacts"))) {
          try {
            artifacts.push({ name, bytes: statSync(join(dir, "artifacts", name)).size });
          } catch {
            /* artifact vanished mid-listing */
          }
        }
      } catch {
        /* no artifacts directory yet */
      }
      const checkpoint = this.#readCheckpoint(this.checkpoints.checkpointPath(runId));
      rows.push({
        runId,
        updatedAtMs,
        artifacts: artifacts.sort((a, b) => (a.name < b.name ? -1 : 1)),
        ...(checkpoint === undefined
          ? {}
          : { checkpoint: { consumed: checkpoint.consumedAt !== null, approvalId: checkpoint.approvalId } }),
      });
    }
    return rows.sort((a, b) => b.updatedAtMs - a.updatedAtMs).slice(0, Math.max(1, limit));
  }

  /** Workbench overview: live workers, approvals, leases, queue tails and trigger rules. */
  overview(): RuntimeOverview {
    const recent = this.events.listEvents({ limit: 200 });
    return {
      activeRuns: this.runner.activeRuns(this.#now()),
      pendingApprovals: this.pendingApprovals(),
      activeLeases: this.leases.list(),
      recentEvents: recent.slice(-50).reverse(),
      deadLetters: this.events.listEvents({ status: "dead_letter", limit: 50 }),
      triggers: this.triggerRules.listRules(),
      stats: this.events.stats(),
    };
  }

  listEvents(filter: EventFilter = {}): readonly RuntimeEvent[] {
    return this.events.listEvents(filter);
  }

  /** Dead-letter workbench retry: fresh attempts, back in the queue. */
  requeueDeadLetter(eventId: string): RuntimeEvent {
    return this.events.requeueDeadLetter(eventId, this.#now());
  }

  createTriggerRule(input: CreateTriggerRuleInput): TriggerRule {
    return this.triggerRules.createRule(input);
  }

  updateTriggerRule(ruleId: string, patch: UpdateTriggerRuleInput): TriggerRule {
    return this.triggerRules.updateRule(ruleId, patch);
  }

  deleteTriggerRule(ruleId: string): boolean {
    return this.triggerRules.deleteRule(ruleId);
  }

  /**
   * Graceful close: stop the reaper, cancel live runs and wait for their teardown to settle,
   * then close every SQLite handle. Idempotent — the abort hook and the owner may both call it.
   */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#reaper !== undefined) clearInterval(this.#reaper);
    const active = this.runner.activeRuns().map((run) => run.runId);
    if (active.length > 0) {
      const settled = await Promise.all(
        active.map((runId) => this.runner.cancelRun(runId, "host shutdown")),
      );
      for (const [index, envelope] of settled.entries()) {
        if (envelope === undefined) {
          this.#log(`runtime close: run ${active[index]} settled before cancel landed`);
        }
      }
    }
    this.events.close();
    this.leases.close();
    this.receipts.close();
    this.triggerRules.close();
  }

  #runDirs(): string[] {
    try {
      return readdirSync(this.artifacts.runsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  }

  #readCheckpoint(path: string): ApprovalCheckpoint | undefined {
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      return parsed as ApprovalCheckpoint;
    } catch {
      return undefined;
    }
  }

  /** Locate the checkpoint file holding `approvalId`; consumed rows still resolve for conflict checks. */
  #findCheckpoint(approvalId: string): { readonly path: string; readonly checkpoint: ApprovalCheckpoint } | undefined {
    for (const runId of this.#runDirs()) {
      const path = this.checkpoints.checkpointPath(runId);
      const checkpoint = this.#readCheckpoint(path);
      if (checkpoint?.approvalId === approvalId) return { path, checkpoint };
    }
    return undefined;
  }
}

export function openRuntimeHost(options: RuntimeHostOptions): RuntimeHost {
  return new RuntimeHost(options);
}
