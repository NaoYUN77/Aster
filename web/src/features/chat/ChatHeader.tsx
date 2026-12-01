import { CalendarClock } from "lucide-react";
import { USE_MOCK } from "@/lib/env";
import { cn } from "@/lib/utils";
import { formatCompactTokens } from "@/features/usage/format";
import type { ContextOccupancySnapshot } from "@/api/usage";
import { CompanionSprite, type CompanionMode } from "./CompanionSprite";
import { taskPillAriaLabel } from "./chat-layout";

export function UsageChip({
  occupancy,
}: {
  occupancy: ContextOccupancySnapshot | null | undefined;
}) {
  if (!occupancy) return null;
  const used = occupancy.usedTokens;
  const windowSize = occupancy.contextWindow;
  if ((used == null || used <= 0) && (windowSize == null || windowSize <= 0)) {
    return null;
  }
  const usedLabel = formatCompactTokens(used ?? 0);
  const windowLabel = windowSize != null ? formatCompactTokens(windowSize) : null;
  const ratio =
    windowSize != null && windowSize > 0
      ? Math.max(0, Math.min(1, used / windowSize))
      : 0;

  return (
    <div
      className="flex items-center gap-1.5 text-[12px] font-medium tabular-nums text-foreground"
      title={windowLabel ? `已用 ${usedLabel} / 窗口 ${windowLabel}` : `已用 ${usedLabel}`}
    >
      <span>
        {usedLabel}
        {windowLabel ? `/${windowLabel}` : ""}
      </span>
      {windowLabel && (
        <span
          className="relative h-1.5 w-8 overflow-hidden rounded-full bg-hairline"
          aria-hidden
        >
          <span
            className="absolute inset-y-0 left-0 rounded-full bg-primary"
            style={{ width: `${Math.max(4, ratio * 100)}%` }}
          />
        </span>
      )}
    </div>
  );
}

export function TaskPill({
  alertCount,
  activeCount,
  onClick,
  pressed = false,
}: {
  alertCount: number;
  activeCount: number;
  onClick: () => void;
  pressed?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={taskPillAriaLabel(alertCount, activeCount)}
      aria-pressed={pressed}
      className={cn(
        "relative inline-flex h-8 min-w-[108px] items-center justify-center gap-1 rounded-full border px-3 text-[12px] font-medium text-foreground transition-colors",
        "border-hairline bg-shell hover:bg-selected",
        "min-[2000px]:border-chip-border min-[2000px]:bg-chip",
      )}
    >
      <CalendarClock className="size-3.5 text-foreground" aria-hidden />
      <span>任务</span>
      {activeCount > 0 && (
        <span className="tabular-nums text-foreground">{activeCount}</span>
      )}
      {alertCount > 0 && (
        <span
          className="ml-0.5 inline-flex min-w-4 items-center justify-center rounded-full bg-attention-badge px-1 text-[10px] font-medium leading-4 text-attention"
          aria-hidden
        >
          {alertCount}
        </span>
      )}
    </button>
  );
}

export function ChatHeader({
  companionMode,
  sseOpen,
  occupancy,
  alertCount,
  activeCount,
  inspectorOpen,
  onOpenInspector,
  showSprite,
}: {
  companionMode: CompanionMode;
  sseOpen: boolean;
  occupancy: ContextOccupancySnapshot | null | undefined;
  alertCount: number;
  activeCount: number;
  inspectorOpen: boolean;
  onOpenInspector: () => void;
  showSprite: boolean;
}) {
  return (
    <header className="flex h-12 shrink-0 items-center justify-between gap-2 bg-stage px-3 pr-5 safe-top md:px-4 md:pr-5">
      <div className="flex min-w-0 items-center gap-2">
        {showSprite ? (
          <CompanionSprite mode={companionMode} size={32} />
        ) : (
          <span
            className={cn(
              "size-2 shrink-0 rounded-full",
              sseOpen ? "bg-online" : "bg-warning",
            )}
            aria-hidden
          />
        )}
        <span className="text-[15px] font-semibold tracking-tight text-foreground">
          Aster
        </span>
        {!showSprite && <span className="text-text-muted">·</span>}
        {showSprite && (
          <span
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              sseOpen ? "bg-online" : "bg-warning",
            )}
            aria-hidden
          />
        )}
        <span className="text-[13px] text-text-secondary">{sseOpen ? "在线" : "离线"}</span>
        {USE_MOCK && (
          <span className="rounded-full bg-chip px-1.5 py-0.5 text-[10px] font-medium text-foreground">
            Mock
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2.5">
        {showSprite && <UsageChip occupancy={occupancy} />}
        {!inspectorOpen && (
          <TaskPill
            alertCount={alertCount}
            activeCount={activeCount}
            onClick={onOpenInspector}
          />
        )}
        {inspectorOpen && (
          <span className="md:hidden">
            <TaskPill
              alertCount={alertCount}
              activeCount={activeCount}
              onClick={onOpenInspector}
              pressed
            />
          </span>
        )}
      </div>
    </header>
  );
}
