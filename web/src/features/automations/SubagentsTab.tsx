import { useEffect, useState } from "react";
import { Check, ChevronDown, ChevronLeft, ChevronRight, Cpu } from "lucide-react";
import { toast } from "sonner";
import type { ApprovalRequestView } from "@/api/approvals";
import { errorText, toApiError } from "@/api/errors";
import { cancelSubagent, type SubagentSnapshot } from "@/api/subagents";
import { Spinner } from "@/components/ui/spinner";
import { ApprovalActionBody, useCountdownClock } from "@/features/approvals/ApprovalActionCard";
import { cn } from "@/lib/utils";
import { useApprovalStore } from "@/store/approvals";
import { isSubagentActive, useSubagentStore } from "@/store/subagents";

function formatElapsed(startedAt: number, finishedAt: number | null, now: number): string {
  const end = finishedAt ?? now;
  const totalSeconds = Math.max(0, Math.floor((end - startedAt) / 1000));
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function statusMeta(item: SubagentSnapshot): { label: string; dotClass: string } {
  switch (item.status) {
    case "waiting_approval":
      return { label: "待审批", dotClass: "bg-attention animate-pulse" };
    case "completed":
      return { label: "已完成", dotClass: "bg-online" };
    case "cancelled":
      return { label: "已中止", dotClass: "bg-text-muted" };
    case "failed":
      return { label: "失败", dotClass: "bg-destructive" };
    default:
      return { label: "运行中", dotClass: "bg-foreground animate-pulse" };
  }
}

function SubagentInlineApproval({
  approvals,
  onResolved,
}: {
  approvals: ApprovalRequestView[];
  onResolved: () => void;
}) {
  const [idx, setIdx] = useState(0);
  const safeIdx = approvals.length === 0 ? 0 : Math.min(idx, approvals.length - 1);
  const current = approvals[safeIdx] ?? null;
  const { clock, urgent } = useCountdownClock(current?.expiresAt ?? null);

  if (!current) return null;

  return (
    <div className="mt-2.5 rounded-xl border border-attention-border bg-attention-bg/70 p-2.5">
      <div className="mb-2 flex items-center justify-between gap-2 text-[11px]">
        <span className="font-medium text-attention">待确认敏感操作</span>
        <div className="flex items-center gap-1.5">
          {approvals.length > 1 && (
            <span className="inline-flex items-center gap-0.5 rounded-full border border-border bg-card px-1.5 py-0.5 font-mono tabular-nums text-text-secondary">
              <button
                type="button"
                aria-label="上一条审批"
                onClick={() => setIdx((prev) => (prev - 1 + approvals.length) % approvals.length)}
                className="rounded-full p-0.5 hover:bg-selected hover:text-foreground"
              >
                <ChevronLeft className="size-3" />
              </button>
              <span>
                {safeIdx + 1}/{approvals.length}
              </span>
              <button
                type="button"
                aria-label="下一条审批"
                onClick={() => setIdx((prev) => (prev + 1) % approvals.length)}
                className="rounded-full p-0.5 hover:bg-selected hover:text-foreground"
              >
                <ChevronRight className="size-3" />
              </button>
            </span>
          )}
          <span
            className={cn(
              "font-mono tabular-nums",
              urgent ? "font-medium text-destructive" : "text-attention",
            )}
          >
            剩余 {clock}
          </span>
        </div>
      </div>
      <ApprovalActionBody approval={current} onResolved={onResolved} />
    </div>
  );
}

/** 汇总当前子代理列表与待审批状态，供右侧边栏 Tab 角标与内容共用。 */
export function useSubagentsOverview() {
  const storeItems = useSubagentStore((state) => state.items);
  const pendingApprovals = useApprovalStore((state) => state.pending);

  const approvalsBySubId = new Map<string, ApprovalRequestView[]>();
  for (const apr of pendingApprovals) {
    if (apr.caller.kind !== "subagent") continue;
    const list = approvalsBySubId.get(apr.caller.subagentId) ?? [];
    list.push(apr);
    approvalsBySubId.set(apr.caller.subagentId, list);
  }

  const mergedItems: SubagentSnapshot[] = storeItems.map((item) => {
    const hasPendingApr = (approvalsBySubId.get(item.id)?.length ?? 0) > 0;
    if (hasPendingApr && item.status === "running") {
      return { ...item, status: "waiting_approval" };
    }
    return item;
  });

  const knownIds = new Set(mergedItems.map((item) => item.id));
  for (const [subagentId, aprs] of approvalsBySubId.entries()) {
    if (knownIds.has(subagentId)) continue;
    const first = aprs[0]!;
    if (first.caller.kind !== "subagent") continue;
    mergedItems.push({
      id: subagentId,
      task: first.caller.task,
      status: "waiting_approval",
      currentTool: first.toolName,
      startedAt: Date.parse(first.createdAt) || Date.now(),
      finishedAt: null,
    });
  }

  const activeItems = mergedItems.filter(isSubagentActive);
  const approvalCount = [...approvalsBySubId.values()].reduce(
    (sum, list) => sum + list.length,
    0,
  );

  return {
    items: mergedItems,
    activeCount: activeItems.length,
    approvalCount,
    approvalsBySubId,
  };
}

export function SubagentsTab() {
  const { items, activeCount, approvalCount, approvalsBySubId } = useSubagentsOverview();
  const [collapsedApprovalIds, setCollapsedApprovalIds] = useState<Record<string, boolean>>({});
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const hasActive = activeCount > 0;

  useEffect(() => {
    if (!hasActive) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasActive]);

  const handleCancel = async (item: SubagentSnapshot) => {
    if (cancellingId !== null) return;
    setCancellingId(item.id);
    try {
      await cancelSubagent(item.id);
      toast.info("已中止子任务");
    } catch (error) {
      const apiErr = toApiError(error);
      if (apiErr.status !== 404 && apiErr.status !== 409) {
        toast.error(errorText(apiErr.code, apiErr.message));
      }
    } finally {
      setCancellingId(null);
    }
  };

  if (items.length === 0) {
    return (
      <div className="flex h-full min-h-0 flex-col items-center justify-center px-5 py-12 text-center">
        <div className="mb-3 flex size-10 items-center justify-center rounded-xl border border-border bg-card text-text-muted">
          <Cpu className="size-4" />
        </div>
        <p className="text-[13px] font-medium text-foreground">暂无运行中的子代理</p>
        <p className="mt-1.5 max-w-[230px] text-[12px] leading-relaxed text-text-secondary">
          当 Piko 并行委派调研或执行任务时，实时进度、工具调用与敏感审批会显示在这里。
        </p>
      </div>
    );
  }

  const earliestStart = Math.min(...items.map((item) => item.startedAt));
  const latestFinish = hasActive
    ? null
    : Math.max(...items.map((item) => item.finishedAt ?? now));

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto px-3 pb-3">
      {/* Compact telemetry strip */}
      <div className="mb-2.5 flex items-center justify-between gap-2 rounded-xl border border-hairline bg-card/60 px-3 py-2 text-[11.5px]">
        <div className="flex min-w-0 items-center gap-2">
          <span className="font-medium text-foreground">
            {hasActive ? `${activeCount} 运行中` : `${items.length} 已结束`}
          </span>
          {approvalCount > 0 && (
            <>
              <span className="text-border">·</span>
              <span className="inline-flex items-center gap-1 font-medium text-attention">
                <span className="size-1.5 rounded-full bg-attention" />
                {approvalCount} 待审批
              </span>
            </>
          )}
        </div>
        <span className="font-mono text-[11px] tabular-nums text-text-muted">
          {formatElapsed(earliestStart, latestFinish, now)}
        </span>
      </div>

      {/* Sub-agent cards */}
      <ul className="space-y-2.5">
        {items.map((item) => {
          const meta = statusMeta(item);
          const active = isSubagentActive(item);
          const cancelling = cancellingId === item.id;
          const rowApprovals = approvalsBySubId.get(item.id) ?? [];
          const hasRowApproval = rowApprovals.length > 0;
          // 待审批默认直接展开，便于用户在右侧栏一眼完成确认
          const approvalOpen = hasRowApproval && !collapsedApprovalIds[item.id];

          return (
            <li
              key={item.id}
              className="rounded-xl border border-border bg-card p-3 text-xs transition-colors"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 flex-1 items-start gap-2">
                  {item.status === "completed" ? (
                    <Check className="mt-0.5 size-3.5 shrink-0 text-online" aria-hidden />
                  ) : (
                    <span
                      className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", meta.dotClass)}
                      aria-hidden
                    />
                  )}
                  <p
                    className="min-w-0 flex-1 text-[13px] font-medium leading-snug text-foreground"
                    title={item.task}
                  >
                    {item.task}
                  </p>
                </div>

                <span className="shrink-0 font-mono text-[11px] tabular-nums text-text-muted">
                  {formatElapsed(item.startedAt, item.finishedAt, now)}
                </span>
              </div>

              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 pl-3.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  {hasRowApproval ? (
                    <button
                      type="button"
                      onClick={() =>
                        setCollapsedApprovalIds((prev) => ({
                          ...prev,
                          [item.id]: !prev[item.id],
                        }))
                      }
                      aria-expanded={approvalOpen}
                      className="inline-flex items-center gap-1 rounded-md border border-attention-border bg-attention-bg px-2 py-0.5 text-[11px] font-medium text-attention transition-opacity hover:opacity-90"
                    >
                      <span>
                        {rowApprovals.length > 1
                          ? `待审批 (${rowApprovals.length})`
                          : "待审批"}
                      </span>
                      <ChevronDown
                        className={cn(
                          "size-3 transition-transform duration-150",
                          approvalOpen && "rotate-180",
                        )}
                      />
                    </button>
                  ) : item.status === "waiting_approval" ? (
                    <span className="rounded-md border border-attention-border bg-attention-bg px-2 py-0.5 text-[11px] font-medium text-attention">
                      待审批
                    </span>
                  ) : item.currentTool ? (
                    <span className="rounded-md border border-hairline bg-shell px-2 py-0.5 font-mono text-[11px] text-text-secondary">
                      {item.currentTool}
                    </span>
                  ) : (
                    <span className="text-[11px] text-text-muted">{meta.label}</span>
                  )}
                </div>

                {active && (
                  <button
                    type="button"
                    disabled={cancellingId !== null}
                    onClick={() => void handleCancel(item)}
                    className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-text-muted transition-colors hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
                  >
                    {cancelling && <Spinner className="size-3" />}
                    中止
                  </button>
                )}
              </div>

              {approvalOpen && (
                <SubagentInlineApproval
                  approvals={rowApprovals}
                  onResolved={() =>
                    setCollapsedApprovalIds((prev) => {
                      const next = { ...prev };
                      delete next[item.id];
                      return next;
                    })
                  }
                />
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
