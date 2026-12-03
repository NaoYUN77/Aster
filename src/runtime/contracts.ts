/**
 * Shared contracts for the v7 durable runtime: a persistent event box with lease-based delivery,
 * exclusive resource leases with fencing tokens, and side-effect receipts that keep retried
 * one-shot worker runs from repeating external writes. Everything is plain SQLite state — no
 * broker, no model calls on this path.
 *
 * Timestamps are epoch milliseconds. Every store takes `now` explicitly instead of reading the
 * clock, so callers and tests decide what "now" means and a crashed worker's leftovers are judged
 * by the same clock the rest of the fleet uses.
 */

/** JSON subset that survives a round-trip through a `*_json` column. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** The unified event taxonomy; the prefix is the producing subsystem. */
export const EVENT_KINDS = [
  "time.cron",
  "time.reminder",
  "time.calendar_upcoming",
  "poll.feed",
  "poll.webpage_diff",
  "poll.connector_delta",
  "poll.threshold",
  "push.webhook",
  "push.socket_stream",
  "local.fs_change",
  "local.health_alert",
  "local.browser_handoff",
  "agent.chat_spawn",
  "agent.approval_resolved",
  "agent.run_completed",
  "agent.run_failed",
  "agent.memory_compacted",
  "worker.needs_approval",
] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export type EventCategory = "time" | "poll" | "push" | "local" | "agent" | "worker";

export function eventCategory(kind: EventKind): EventCategory {
  return kind.split(".", 1)[0] as EventCategory;
}

/** 0 = user-originated, 1 = worker/agent receipts, 2 = external events. Lower claims first. */
export const EVENT_PRIORITIES = [0, 1, 2] as const;
export type EventPriority = (typeof EVENT_PRIORITIES)[number];

export const EVENT_STATUSES = ["queued", "leased", "completed", "dead_letter", "dropped"] as const;
export type EventStatus = (typeof EVENT_STATUSES)[number];

/** Sinks a claimed event is delivered to. */
export const ROUTE_TARGETS = ["worker_direct", "main_inbox", "digest"] as const;
export type RouteTarget = (typeof ROUTE_TARGETS)[number];

/**
 * Router output. "drop" is not a sink: it is recorded in `route_target` for audit on rows whose
 * status is "dropped", and such rows are never claimable.
 */
export const ROUTE_ACTIONS = [...ROUTE_TARGETS, "drop"] as const;
export type RouteAction = (typeof ROUTE_ACTIONS)[number];

/** The deterministic router's verdict for one raw event. */
export interface RouteDecision {
  readonly action: RouteAction;
  /** The rule that produced the decision; null when the fallback applied. */
  readonly ruleId: string | null;
  readonly reason: string;
}

export interface RuntimeEvent {
  readonly eventId: string;
  readonly kind: EventKind;
  /** Free-form producer label, e.g. "watcher:feed-3" or "web:http". */
  readonly source: string;
  /** Producer-chosen idempotency key; a second enqueue with the same key is a no-op. */
  readonly dedupeKey: string;
  readonly priority: EventPriority;
  readonly payload: JsonValue;
  /** The router action recorded at enqueue time; "drop" rows exist only for audit. */
  readonly routeTarget: RouteAction;
  readonly status: EventStatus;
  /** Worker holding the delivery lease; null unless status is "leased". */
  readonly leaseOwner: string | null;
  /** Epoch ms after which an unreleased lease is orphaned and any worker may take over. */
  readonly leaseUntil: number | null;
  /** Monotonic per-event token bumped on every claim; stale holders lose every guarded write. */
  readonly fencingToken: number;
  /** Number of delivery leases granted so far. */
  readonly attempts: number;
  readonly maxAttempts: number;
  /** Epoch ms before which the event must not be claimed. */
  readonly notBefore: number;
  readonly lastError: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ResourceLease {
  readonly resourceKey: string;
  readonly ownerRunId: string;
  /** Monotonic per-resource token bumped on every acquisition. */
  readonly fencingToken: number;
  readonly metadata: JsonValue | null;
  readonly acquiredAt: number;
  readonly expiresAt: number;
}

export const TOOL_RECEIPT_STATUSES = ["in_flight", "succeeded", "uncertain", "failed"] as const;
export type ToolReceiptStatus = (typeof TOOL_RECEIPT_STATUSES)[number];

/**
 * One recorded side-effect attempt. "uncertain" means the worker lost contact after the call may
 * have landed; replaying it without human confirmation could double the effect.
 */
export interface ToolReceipt {
  readonly idempotencyKey: string;
  readonly jobId: string;
  readonly runId: string;
  readonly toolName: string;
  readonly replaySafe: boolean;
  readonly status: ToolReceiptStatus;
  readonly result: JsonValue | null;
  readonly errorCode: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export const RUNTIME_ERROR_CODES = [
  "EVENT_INPUT_INVALID",
  "EVENT_NOT_FOUND",
  "EVENT_STATE_CONFLICT",
  "LEASE_INPUT_INVALID",
  "LEASE_NOT_HELD",
  "FENCING_TOKEN_STALE",
  "RECEIPT_INPUT_INVALID",
  "RECEIPT_NOT_FOUND",
  "RECEIPT_STATE_CONFLICT",
] as const;
export type RuntimeErrorCode = (typeof RUNTIME_ERROR_CODES)[number];

/** A host-written failure class; `code` is the stable contract, `message` is operator-facing. */
export class RuntimeError extends Error {
  constructor(readonly code: RuntimeErrorCode, message: string) {
    super(message);
    this.name = "RuntimeError";
  }
}

/** Failure code for logging: foreign errors collapse to the store fallback, never their message. */
export function runtimeErrorCode(error: unknown): string {
  if (error instanceof RuntimeError) return error.code;
  return "RUNTIME_STORE_ERROR";
}

/**
 * Priority assigned when a producer does not choose one: user actions (chat spawn, resolved
 * approvals) are P0, agent/worker receipts are P1, and everything the outside world raises is P2.
 */
export function defaultPriorityForKind(kind: EventKind): EventPriority {
  switch (kind) {
    case "agent.chat_spawn":
    case "agent.approval_resolved":
      return 0;
    case "agent.run_completed":
    case "agent.run_failed":
    case "agent.memory_compacted":
    case "worker.needs_approval":
      return 1;
    default:
      return 2;
  }
}
