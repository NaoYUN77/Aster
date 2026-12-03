import { Globe, PanelRight } from "lucide-react";
import { apiRequest } from "@/api/browser";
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
      className="pointer-events-auto inline-flex max-w-full items-center gap-2 rounded-full border border-hairline bg-stage/80 px-2.5 py-1 font-mono text-[11px] font-medium tabular-nums text-text-secondary backdrop-blur-md"
      title={windowLabel ? `上下文已用 ${usedLabel} / ${windowLabel}` : `上下文已用 ${usedLabel}`}
    >
      <span className="truncate whitespace-nowrap">
        {usedLabel}
        {windowLabel ? ` / ${windowLabel}` : ""}
      </span>
      {windowLabel && (
        <span
          className="relative hidden h-1 w-8 shrink-0 overflow-hidden rounded-full bg-border xl:inline-block"
          aria-hidden
        >
          <span
            className="absolute inset-y-0 left-0 rounded-full bg-foreground/85"
            style={{ width: `${Math.max(5, ratio * 100)}%` }}
          />
        </span>
      )}
    </div>
  );
}

export function WorkbenchPill({
  alertCount,
  activeCount,
  subagentCount = 0,
  onClick,
  pressed = false,
}: {
  alertCount: number;
  activeCount: number;
  subagentCount?: number;
  onClick: () => void;
  pressed?: boolean;
}) {
  const badgeCount = subagentCount > 0 ? subagentCount : activeCount;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={taskPillAriaLabel(alertCount, activeCount, subagentCount)}
      aria-pressed={pressed}
      className={cn(
        "pointer-events-auto relative inline-flex h-8 items-center justify-center gap-1.5 rounded-full border border-border bg-card/85 px-3 text-[12px] font-medium text-foreground backdrop-blur-md transition-colors hover:bg-selected",
      )}
    >
      <PanelRight className="size-3.5 text-text-secondary" aria-hidden />
      <span>工作台</span>
      {badgeCount > 0 && (
        <span className="font-mono text-[11px] tabular-nums text-text-secondary">
          {badgeCount}
        </span>
      )}
      {alertCount > 0 && (
        <span
          className="inline-flex size-1.5 rounded-full bg-attention"
          aria-hidden
        />
      )}
    </button>
  );
}

/**
 * Grok 风格顶部居中悬浮磨砂胶囊：
 * - 无生硬通栏顶栏分割线，消息流从底部平滑滚入柔化遮罩；
 * - 居中放动态 Piko 呼吸光环矢量 Logo + 名称 + 状态圆点；
 * - 桌面右上角仅静默展示 Context Token 进度；移动端右上角展示「工作台」入口。
 */
export function ChatHeader({
  companionMode,
  sseOpen,
  occupancy,
  alertCount,
  activeCount,
  subagentCount = 0,
  mobileInspectorOpen,
  onOpenMobileInspector,
}: {
  companionMode: CompanionMode;
  sseOpen: boolean;
  occupancy: ContextOccupancySnapshot | null | undefined;
  alertCount: number;
  activeCount: number;
  subagentCount?: number;
  mobileInspectorOpen: boolean;
  onOpenMobileInspector: () => void;
}) {
  const statusDotClass =
    companionMode === "approval"
      ? "bg-attention animate-pulse"
      : !sseOpen
        ? "bg-warning"
        : companionMode === "working" || companionMode === "busy"
          ? "bg-online animate-pulse"
          : "bg-online";

  const statusText =
    companionMode === "approval"
      ? "待审批"
      : !sseOpen
        ? "离线"
        : companionMode === "busy"
          ? "并行中"
          : companionMode === "working"
            ? "思考中"
            : "在线";

  return (
    <header className="pointer-events-none absolute inset-x-0 top-0 z-20 piko-top-fade px-3 pb-3 pt-2 safe-top sm:px-4 md:px-5 md:pt-2.5">
      <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          {USE_MOCK && (
            <>
              <span className="pointer-events-auto hidden shrink-0 rounded-full border border-hairline bg-card/70 px-2 py-0.5 font-mono text-[10px] font-medium text-text-muted backdrop-blur-sm sm:inline-flex">
                Mock
              </span>
              <button
                type="button"
                onClick={() => void apiRequest("/api/v1/mock/browser/demo", { method: "POST" }).catch(() => undefined)}
                className="pointer-events-auto inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-card/85 px-2.5 py-0.5 text-[11px] font-medium text-text-secondary backdrop-blur-sm transition-colors hover:bg-selected hover:text-foreground"
                title="一键模拟 Agent 按需启动浏览器窗口"
              >
                <Globe className="size-3" aria-hidden />
                <span>演示浏览器</span>
              </button>
            </>
          )}
        </div>

        {/* Centered floating frosted Piko bot capsule */}
        <div
          className="pointer-events-auto inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full border border-border bg-card/85 px-3 py-1 backdrop-blur-md sm:px-3.5 sm:py-1.5"
          title={`Piko · ${statusText}`}
        >
          <CompanionSprite mode={companionMode} size={22} />
          <span className="text-[13.5px] font-semibold tracking-tight text-foreground">
            Piko
          </span>
          <span
            className={cn("size-1.5 shrink-0 rounded-full", statusDotClass)}
            aria-label={statusText}
          />
        </div>

        {/* Top-right lightweight telemetry (>=1024px pinned) / workbench trigger (<1024px zoomed & mobile) */}
        <div className="flex min-w-0 items-center justify-end gap-2">
          <div className="hidden min-w-0 lg:flex">
            <UsageChip occupancy={occupancy} />
          </div>
          <div className="flex shrink-0 lg:hidden">
            <WorkbenchPill
              alertCount={alertCount}
              activeCount={activeCount}
              subagentCount={subagentCount}
              onClick={onOpenMobileInspector}
              pressed={mobileInspectorOpen}
            />
          </div>
        </div>
      </div>
    </header>
  );
}
