import type { AutomationsResponse } from "@/api/automations";
import { watchKindLabel } from "./format";
import {
  isRoutineUnhealthy,
  isWatcherUnhealthy,
  type AutomationsSummary,
} from "./use-automations";

function compactWatcherTarget(target: string, kind: string): string {
  const trimmed = target.trim();
  if (kind === "x") {
    const handle = trimmed
      .replace(/^https?:\/\/(www\.)?(x|twitter)\.com\//i, "")
      .replace(/^@/, "")
      .split(/[/?#]/)[0];
    return handle ? `@${handle}` : trimmed;
  }
  return trimmed;
}

/** 关注条文案，例如「1 项需关注 · X · @karpathy」。 */
export function attentionHeadline(
  data: AutomationsResponse | undefined,
  summary: AutomationsSummary,
): { count: number; label: string } | null {
  if (!data || summary.alertCount <= 0) return null;
  const count = summary.alertCount;
  const watcher = data.watchers.items.find(isWatcherUnhealthy);
  if (watcher) {
    const kind = watchKindLabel(watcher.kind);
    const target = compactWatcherTarget(watcher.target || watcher.label, watcher.kind);
    return { count, label: `${count} 项需关注 · ${kind} · ${target}` };
  }
  const routine = data.routines.items.find(isRoutineUnhealthy);
  if (routine) {
    return { count, label: `${count} 项需关注 · ${routine.title}` };
  }
  return { count, label: `${count} 项需关注` };
}

export function attentionCountLabel(count: number): string {
  return `${count} 项需关注`;
}
