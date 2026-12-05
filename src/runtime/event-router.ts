import {
  defaultPriorityForKind,
  type EventKind,
  type EventPriority,
  type JsonValue,
  type RouteAction,
  type RouteDecision,
} from "./contracts.js";
import type { EnqueueResult, SqliteRuntimeEventStore } from "./events-store.js";

export interface RouteRule {
  readonly ruleId: string;
  readonly kinds?: readonly EventKind[];
  readonly kindPrefix?: string;
  readonly source?: string;
  readonly priority?: EventPriority;
  readonly action: RouteAction;
  readonly urgent?: boolean;
  readonly reason?: string;
}

export interface QuietHours {
  readonly startMinute: number;
  readonly endMinute: number;
  readonly offsetMinutes?: number;
}

export interface RouterConfig {
  readonly rules?: readonly RouteRule[];
  readonly quietHours?: QuietHours;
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

function downgrade(action: RouteAction, urgent: boolean, now: number, quiet: QuietHours | undefined): RouteAction {
  if (quiet === undefined || urgent || !inQuietHours(now, quiet)) return action;
  return action === "worker_direct" || action === "main_inbox" ? "digest" : action;
}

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
