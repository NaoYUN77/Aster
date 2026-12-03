import {
  defaultPriorityForKind,
  type EventKind,
  type EventPriority,
  type JsonValue,
  type RouteAction,
  type RouteDecision,
} from "./contracts.js";
import type { EnqueueResult, SqliteRuntimeEventStore } from "./events-store.js";

/**
 * Deterministic two-level pre-router — zero tokens per decision. Level 1 sends events that match an
 * explicit rule straight to a one-shot worker run (`worker_direct`) without occupying the main
 * agent; noise matched by a drop rule is recorded and discarded. Level 2 is everything the main
 * agent must judge: user-originated P0, worker receipts P1, and ambiguous P2 that matched nothing.
 * During quiet hours any non-urgent delivery downgrades to `digest`.
 */

export interface RouteRule {
  readonly ruleId: string;
  /** Match on kind: any of `kinds`, or every kind starting with `kindPrefix` (e.g. "poll."). */
  readonly kinds?: readonly EventKind[];
  readonly kindPrefix?: string;
  /** Exact source, or a trailing-* prefix like "watcher:*". */
  readonly source?: string;
  /** When set, the rule only fires for this priority. */
  readonly priority?: EventPriority;
  readonly action: RouteAction;
  /** Urgent rules bypass the quiet-hours digest downgrade; priority 0 is always urgent. */
  readonly urgent?: boolean;
  readonly reason?: string;
}

/** Daily quiet window in minutes after midnight; wraps past midnight when start > end. */
export interface QuietHours {
  readonly startMinute: number;
  readonly endMinute: number;
  /** Fixed offset from UTC in minutes (e.g. 480 for UTC+8). Defaults to 0 (UTC). */
  readonly offsetMinutes?: number;
}

export interface RouterConfig {
  readonly rules?: readonly RouteRule[];
  readonly quietHours?: QuietHours;
  /** Fallback when no rule matches; defaults to "main_inbox". */
  readonly defaultAction?: RouteAction;
}

export interface RouteInput {
  readonly kind: EventKind;
  readonly source: string;
  readonly priority: EventPriority;
  readonly now: number;
}

export interface IngestInput {
  readonly kind: EventKind;
  readonly source: string;
  readonly dedupeKey: string;
  readonly payload?: JsonValue;
  readonly priority?: EventPriority;
  readonly maxAttempts?: number;
  readonly notBefore?: number;
  readonly now: number;
}

export interface IngestResult extends EnqueueResult {
  /** The decision this call computed; on a dedupe hit the stored row keeps its original route. */
  readonly decision: RouteDecision;
}

export function inQuietHours(now: number, quiet: QuietHours): boolean {
  const offsetMs = (quiet.offsetMinutes ?? 0) * 60_000;
  const minute = ((Math.floor((now + offsetMs) / 60_000) % 1_440) + 1_440) % 1_440;
  return quiet.startMinute <= quiet.endMinute
    ? minute >= quiet.startMinute && minute < quiet.endMinute
    : minute >= quiet.startMinute || minute < quiet.endMinute;
}

function ruleMatches(rule: RouteRule, input: RouteInput): boolean {
  if (rule.kinds !== undefined || rule.kindPrefix !== undefined) {
    const kindOk = (rule.kinds?.includes(input.kind) ?? false)
      || (rule.kindPrefix !== undefined && input.kind.startsWith(rule.kindPrefix));
    if (!kindOk) return false;
  }
  if (rule.source !== undefined) {
    const sourceOk = rule.source.endsWith("*")
      ? input.source.startsWith(rule.source.slice(0, -1))
      : input.source === rule.source;
    if (!sourceOk) return false;
  }
  if (rule.priority !== undefined && rule.priority !== input.priority) return false;
  return true;
}

/** A deliverable action downgrades to digest during quiet hours; drops and digests stay as-is. */
function downgrade(action: RouteAction, urgent: boolean, now: number, quiet: QuietHours | undefined): RouteAction {
  if (quiet === undefined || urgent || !inQuietHours(now, quiet)) return action;
  return action === "worker_direct" || action === "main_inbox" ? "digest" : action;
}

/**
 * First matching rule wins. With no match the fallback is `defaultAction` — "main_inbox" keeps the
 * deployment open (ambiguous events reach the brain), "drop" makes it a whitelist. Priority 0 is
 * never digested or dropped by quiet hours.
 */
export function routeEvent(
  input: RouteInput,
  rules: readonly RouteRule[],
  config: RouterConfig = {},
): RouteDecision {
  for (const rule of rules) {
    if (!ruleMatches(rule, input)) continue;
    const urgent = input.priority === 0 || rule.urgent === true;
    return {
      action: downgrade(rule.action, urgent, input.now, config.quietHours),
      ruleId: rule.ruleId,
      reason: rule.reason ?? `matched rule ${rule.ruleId}`,
    };
  }
  const fallback = config.defaultAction ?? "main_inbox";
  return {
    action: downgrade(fallback, input.priority === 0, input.now, config.quietHours),
    ruleId: null,
    reason: "no matching rule",
  };
}

export class EventRouter {
  readonly #rules: readonly RouteRule[];
  readonly #config: RouterConfig;

  constructor(config: RouterConfig = {}) {
    this.#config = config;
    this.#rules = config.rules ?? [];
  }

  route(input: RouteInput): RouteDecision {
    return routeEvent(input, this.#rules, this.#config);
  }

  /**
   * Route then enqueue in one call: the producer supplies the raw event, the router supplies the
   * decision, the store supplies dedupe and persistence.
   */
  ingest(store: SqliteRuntimeEventStore, input: IngestInput): IngestResult {
    const priority = input.priority ?? defaultPriorityForKind(input.kind);
    const decision = this.route({
      kind: input.kind,
      source: input.source,
      priority,
      now: input.now,
    });
    const result = store.enqueue({
      kind: input.kind,
      source: input.source,
      dedupeKey: input.dedupeKey,
      priority,
      payload: input.payload,
      decision,
      maxAttempts: input.maxAttempts,
      notBefore: input.notBefore,
      now: input.now,
    });
    return { ...result, decision };
  }
}
