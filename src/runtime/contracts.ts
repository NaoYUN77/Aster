export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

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

export const EVENT_PRIORITIES = [0, 1, 2] as const;
export type EventPriority = (typeof EVENT_PRIORITIES)[number];

export const EVENT_STATUSES = ["queued", "leased", "completed", "dead_letter", "dropped"] as const;
export type EventStatus = (typeof EVENT_STATUSES)[number];

export const ROUTE_TARGETS = ["worker_direct", "main_inbox", "digest"] as const;
export type RouteTarget = (typeof ROUTE_TARGETS)[number];

export const ROUTE_ACTIONS = [...ROUTE_TARGETS, "drop"] as const;
export type RouteAction = (typeof ROUTE_ACTIONS)[number];

export interface RouteDecision {
  readonly action: RouteAction;
  readonly ruleId: string | null;
  readonly reason: string;
}

export interface RuntimeEvent {
  readonly eventId: string;
  readonly kind: EventKind;
  readonly source: string;
  readonly dedupeKey: string;
  readonly priority: EventPriority;
  readonly payload: JsonValue;
  readonly routeTarget: RouteAction;
  readonly status: EventStatus;
  readonly leaseOwner: string | null;
  readonly leaseUntil: number | null;
  readonly fencingToken: number;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly notBefore: number;
  readonly lastError: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ResourceLease {
  readonly resourceKey: string;
  readonly ownerRunId: string;
  readonly fencingToken: number;
  readonly metadata: JsonValue | null;
  readonly acquiredAt: number;
  readonly expiresAt: number;
}

export const TOOL_RECEIPT_STATUSES = ["in_flight", "succeeded", "uncertain", "failed"] as const;
export type ToolReceiptStatus = (typeof TOOL_RECEIPT_STATUSES)[number];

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

export class RuntimeError extends Error {
  constructor(readonly code: RuntimeErrorCode, message: string) {
    super(message);
    this.name = "RuntimeError";
  }
}

export function runtimeErrorCode(error: unknown): string {
  if (error instanceof RuntimeError) return error.code;
  return "RUNTIME_STORE_ERROR";
}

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
