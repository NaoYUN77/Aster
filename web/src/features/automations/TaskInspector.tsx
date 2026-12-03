import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  Bell,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock,
  MoreHorizontal,
  Play,
  Radar,
  RefreshCw,
  Send,
  X,
} from "lucide-react";
import type {
  AutomationsResponse,
  ReminderItem,
  RoutineItem,
  WatchDigestItem,
  WatcherItem,
} from "@/api/automations";
import { userFacingMessage } from "@/api/errors";
import type { ContextOccupancySnapshot } from "@/api/usage";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import {
  INSPECTOR_DEFAULT_WIDTH_PX,
  INSPECTOR_FOOTER_COPY,
  INSPECTOR_MAX_WIDTH_PX,
  INSPECTOR_MIN_WIDTH_PX,
} from "@/features/chat/chat-layout";
import { attentionCountLabel, attentionHeadline } from "./attention";
import { ContextPanel } from "./ContextPanel";
import { SubagentsTab, useSubagentsOverview } from "./SubagentsTab";
import {
  formatErrorCode,
  formatIntervalSec,
  formatRelativeTime,
  formatSchedule,
  formatShortDateTime,
  runStatusMeta,
  watchKindLabel,
} from "./format";
import {
  isRoutineUnhealthy,
  isWatcherUnhealthy,
  summarizeAutomations,
  useAutomationMutations,
  useAutomationsQuery,
} from "./use-automations";

export type InspectorSection = "subagents" | "tasks" | "context";
export type TaskCategory = "routines" | "watchers" | "reminders";

function MoreMenu({
  label = "更多操作",
  children,
}: {
  label?: string;
  children: ReactNode;
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={label}
          className="flex size-7 items-center justify-center rounded-full text-text-muted hover:bg-selected hover:text-foreground"
        >
          <MoreHorizontal className="size-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-36 overflow-hidden p-1">{children}</PopoverContent>
    </Popover>
  );
}

function menuItemClass(danger = false) {
  return cn(
    "flex w-full items-center rounded-md px-2.5 py-1.5 text-left text-[12.5px]",
    danger
      ? "text-destructive hover:bg-destructive/10"
      : "text-foreground hover:bg-selected",
  );
}

function RoutineCard({
  item,
  globalPaused,
  onPause,
  onResume,
  onRunNow,
  onDelete,
  busy,
}: {
  item: RoutineItem;
  globalPaused: boolean;
  onPause: (id: number) => void;
  onResume: (id: number) => void;
  onRunNow: (id: number) => void;
  onDelete: (id: number) => void;
  busy: boolean;
}) {
  const [runsOpen, setRunsOpen] = useState(false);
  const lastRun = item.recentRuns[0] ?? null;
  const paused = item.status === "paused" || item.status === "stopped";
  const modeLabel = item.mode === "agent" ? "Agent" : "通知";

  return (
    <article className="rounded-xl border border-border bg-card px-3.5 py-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-baseline gap-1.5">
            <h3 className="text-[13.5px] font-semibold leading-snug text-foreground">
              {item.title}
            </h3>
            <span className="text-[11px] text-text-muted">
              {modeLabel}
              {paused ? " · 已暂停" : ""}
            </span>
          </div>
          <p className="mt-1 flex flex-wrap items-center gap-x-2 text-[12px] text-text-secondary">
            <span className="inline-flex items-center gap-1">
              <Clock className="size-3 text-text-muted" />
              {formatSchedule(item.schedule.spec)}
            </span>
            <span>下次 {formatRelativeTime(item.schedule.nextDueAt)}</span>
          </p>
        </div>
        <MoreMenu>
          {!paused ? (
            <button type="button" className={menuItemClass()} onClick={() => onPause(item.id)} disabled={busy}>
              暂停
            </button>
          ) : (
            <button type="button" className={menuItemClass()} onClick={() => onResume(item.id)} disabled={busy}>
              恢复
            </button>
          )}
          <button type="button" className={menuItemClass(true)} onClick={() => onDelete(item.id)} disabled={busy}>
            删除
          </button>
        </MoreMenu>
      </div>

      {item.brief && (
        <p className="mt-2 text-[12.5px] leading-relaxed text-foreground">{item.brief}</p>
      )}
      {item.text && !item.brief && (
        <p className="mt-2 text-[12.5px] leading-relaxed text-foreground">{item.text}</p>
      )}
      {lastRun?.reply && (
        <p className="mt-2 border-l-2 border-hairline pl-2 text-[12px] leading-relaxed text-text-secondary">
          最近结果：{lastRun.reply}
        </p>
      )}
      {isRoutineUnhealthy(item) && (item.lastError || lastRun?.errorCode) && (
        <p className="mt-2 text-[12px] text-destructive">
          {item.lastError || formatErrorCode(lastRun?.errorCode ?? null)}
        </p>
      )}

      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {paused ? (
            <button
              type="button"
              onClick={() => onResume(item.id)}
              disabled={busy}
              className="inline-flex items-center gap-1 text-[12.5px] font-medium text-primary disabled:opacity-50"
            >
              {busy ? <Spinner className="size-3" /> : <Play className="size-3" />}
              恢复
            </button>
          ) : (
            <button
              type="button"
              onClick={() => onRunNow(item.id)}
              disabled={busy || globalPaused}
              className="inline-flex items-center gap-1 text-[12.5px] font-medium text-primary disabled:opacity-50"
            >
              {busy ? <Spinner className="size-3" /> : <Play className="size-3" />}
              运行
            </button>
          )}
          {lastRun && (
            <span className="text-[11.5px] text-text-secondary">
              {runStatusMeta(lastRun.status).label} ·{" "}
              {formatRelativeTime(lastRun.finishedAt ?? lastRun.startedAt)}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => setRunsOpen((v) => !v)}
          className="inline-flex items-center gap-0.5 text-[11.5px] text-text-secondary"
        >
          记录 ({item.recentRuns.length})
          {runsOpen ? <ChevronUp className="size-3" /> : <ChevronDown className="size-3" />}
        </button>
      </div>

      {runsOpen && (
        <div className="mt-2 space-y-1.5 rounded-xl bg-inset p-2">
          {item.recentRuns.length === 0 ? (
            <p className="text-center text-[11px] text-text-muted">暂无执行记录</p>
          ) : (
            item.recentRuns.map((run) => {
              const meta = runStatusMeta(run.status);
              return (
                <div key={run.id} className="rounded-lg bg-stage px-2.5 py-1.5 text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5">
                      <span className={cn("size-1.5 rounded-full", meta.dotClass)} />
                      <span className={meta.textClass}>{meta.label}</span>
                    </span>
                    <span className="tabular-nums text-text-muted">
                      {formatRelativeTime(run.finishedAt ?? run.startedAt ?? run.createdAt)}
                    </span>
                  </div>
                  {run.errorCode && (
                    <p className="mt-0.5 text-destructive">{formatErrorCode(run.errorCode)}</p>
                  )}
                  {run.reply && (
                    <p className="mt-0.5 line-clamp-2 text-text-secondary">{run.reply}</p>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
    </article>
  );
}

function WatcherCard({
  item,
  onStop,
  busy,
}: {
  item: WatcherItem;
  timezone?: string;
  onStop: (id: number) => void;
  busy: boolean;
}) {
  const unhealthy = isWatcherUnhealthy(item);
  const healthLabel = unhealthy ? "迟滞需关注" : item.source.status === "active" ? "正常" : "已停止";

  return (
    <article className="rounded-xl border border-border bg-card px-3.5 py-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-baseline gap-1.5">
            <h3 className="text-[13.5px] font-semibold leading-snug text-foreground">
              {item.label}
            </h3>
            <span className={cn("text-[11px]", unhealthy ? "text-attention" : "text-online")}>
              {healthLabel}
            </span>
          </div>
          <p className="mt-0.5 truncate font-mono text-[11px] text-text-muted" title={item.target}>
            {item.target}
          </p>
        </div>
        <MoreMenu>
          <button type="button" className={menuItemClass(true)} onClick={() => onStop(item.id)} disabled={busy}>
            停止监控
          </button>
        </MoreMenu>
      </div>

      {item.triagePrompt && (
        <p className="mt-2 text-[12.5px] leading-relaxed text-foreground">{item.triagePrompt}</p>
      )}
      {unhealthy && (item.source.lastError || item.source.failures > 0) && (
        <div className="mt-2 rounded-lg bg-attention-bg px-2.5 py-1.5 text-[12px] text-attention">
          {item.source.failures > 0 ? `异常 ${item.source.failures} 次` : "异常"}
          {item.source.lastError ? ` · ${formatErrorCode(item.source.lastError) || item.source.lastError}` : ""}
        </div>
      )}

      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-text-secondary">
        <span>
          {watchKindLabel(item.kind)}
          {item.deliveryMode === "triage" ? " · 研判" : " · 直推"}
          {" · "}
          {formatIntervalSec(item.source.intervalSec)}
          {item.source.lastCheckAt ? ` · ${formatRelativeTime(item.source.lastCheckAt)}` : ""}
        </span>
        <span className="text-primary">引用</span>
      </div>
    </article>
  );
}

function ReminderCard({
  item,
  onCancel,
  busy,
}: {
  item: ReminderItem;
  onCancel: (id: number) => void;
  busy: boolean;
}) {
  return (
    <article className="rounded-xl border border-border bg-card px-3.5 py-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-[13.5px] font-medium leading-snug text-foreground">{item.content}</p>
          <p className="mt-1 text-[12px] text-text-secondary">
            {formatRelativeTime(item.dueAt)}
            <span className="ml-2 text-text-muted">{formatShortDateTime(item.dueAt, item.timezone)}</span>
          </p>
        </div>
        <MoreMenu>
          <button type="button" className={menuItemClass(true)} onClick={() => onCancel(item.id)} disabled={busy}>
            取消提醒
          </button>
        </MoreMenu>
      </div>
    </article>
  );
}

function DigestBanner({
  items,
  flushing,
  onFlush,
}: {
  items: WatchDigestItem[];
  flushing: boolean;
  onFlush: () => void;
}) {
  const [open, setOpen] = useState(false);
  if (items.length === 0) return null;
  return (
    <div className="rounded-xl border border-border bg-card px-3.5 py-2.5">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 items-center gap-1 text-left text-[12.5px] font-medium text-foreground"
        >
          待发简报 · {items.length} 条
          {open ? <ChevronUp className="size-3.5 text-text-muted" /> : <ChevronDown className="size-3.5 text-text-muted" />}
        </button>
        <button
          type="button"
          onClick={onFlush}
          disabled={flushing}
          className="inline-flex h-7 items-center gap-1 rounded-full bg-primary px-2.5 text-[12px] font-medium text-primary-foreground disabled:opacity-50"
        >
          {flushing ? <Spinner className="size-3" /> : <Send className="size-3" />}
          推送
        </button>
      </div>
      {open && (
        <ul className="mt-2 space-y-1.5 border-t border-hairline pt-2">
          {items.map((item) => (
            <li key={item.id} className="text-[12px] leading-relaxed text-foreground">
              {item.text}
              <span className="ml-2 text-[11px] text-text-muted">
                {formatRelativeTime(item.createdAt)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function EmptyState({
  icon,
  title,
  description,
}: {
  icon: ReactNode;
  title: string;
  description: string;
}) {
  return (
    <div className="flex flex-col items-center justify-center px-4 py-10 text-center">
      <div className="mb-2 flex size-10 items-center justify-center rounded-full bg-selected text-text-secondary">
        {icon}
      </div>
      <p className="text-[13px] font-medium text-foreground">{title}</p>
      <p className="mt-1 text-[12px] leading-relaxed text-text-secondary">{description}</p>
    </div>
  );
}

function InspectorBody({
  section,
  onSectionChange,
  category,
  onCategoryChange,
  data,
  isPending,
  isFetching,
  isError,
  error,
  onRefetch,
  onClose,
  occupancy,
  showClose = true,
}: {
  section: InspectorSection;
  onSectionChange: (section: InspectorSection) => void;
  category: TaskCategory;
  onCategoryChange: (category: TaskCategory) => void;
  data: AutomationsResponse | undefined;
  isPending: boolean;
  isFetching: boolean;
  isError: boolean;
  error: unknown;
  onRefetch: () => void;
  onClose: () => void;
  occupancy: ContextOccupancySnapshot | undefined;
  showClose?: boolean;
}) {
  const mutations = useAutomationMutations();
  const summary = summarizeAutomations(data);
  const headline = attentionHeadline(data, summary);
  const subagentsOverview = useSubagentsOverview();

  const busyRoutineId =
    (mutations.pause.isPending ? mutations.pause.variables : null) ??
    (mutations.resume.isPending ? mutations.resume.variables : null) ??
    (mutations.runNow.isPending ? mutations.runNow.variables : null) ??
    (mutations.removeRoutine.isPending ? mutations.removeRoutine.variables : null);
  const busyWatcherId = mutations.stop.isPending ? mutations.stop.variables : null;
  const busyReminderId = mutations.cancel.isPending ? mutations.cancel.variables : null;

  const categories: { id: TaskCategory; label: string; count: number }[] = [
    { id: "routines", label: "定时", count: summary.routineTotalCount },
    { id: "watchers", label: "监控", count: summary.watcherTotalCount },
    { id: "reminders", label: "提醒", count: summary.reminderCount },
  ];

  const subCount = subagentsOverview.activeCount;
  const subHasApproval = subagentsOverview.approvalCount > 0;

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-shell text-foreground">
      <div className="flex h-12 shrink-0 items-center justify-between gap-1.5 border-b border-hairline px-2.5">
        <div
          className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto"
          role="tablist"
          aria-label="工作台视图"
        >
          <button
            type="button"
            role="tab"
            aria-selected={section === "subagents"}
            onClick={() => onSectionChange("subagents")}
            className={cn(
              "inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2 text-[12px] font-medium transition-colors",
              section === "subagents"
                ? "bg-selected text-foreground"
                : "text-text-muted hover:text-foreground",
            )}
          >
            <span>子代理</span>
            {subCount > 0 && (
              <span className="font-mono text-[11px] tabular-nums text-text-secondary">
                {subCount}
              </span>
            )}
            {subHasApproval ? (
              <span className="size-1.5 rounded-full bg-attention animate-pulse" aria-label="有待审批子任务" />
            ) : subCount > 0 ? (
              <span className="size-1.5 rounded-full bg-online animate-pulse" aria-hidden />
            ) : null}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={section === "tasks"}
            onClick={() => onSectionChange("tasks")}
            className={cn(
              "inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2 text-[12px] font-medium transition-colors",
              section === "tasks"
                ? "bg-selected text-foreground"
                : "text-text-muted hover:text-foreground",
            )}
          >
            <span>任务</span>
            {summary.activeCount > 0 && (
              <span className="font-mono text-[11px] tabular-nums text-text-secondary">
                {summary.activeCount}
              </span>
            )}
            {summary.alertCount > 0 && (
              <span className="size-1.5 rounded-full bg-attention" aria-label="有需关注任务" />
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={section === "context"}
            onClick={() => onSectionChange("context")}
            className={cn(
              "inline-flex h-8 shrink-0 items-center whitespace-nowrap rounded-lg px-2 text-[12px] font-medium transition-colors",
              section === "context"
                ? "bg-selected text-foreground"
                : "text-text-muted hover:text-foreground",
            )}
          >
            上下文
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {section === "tasks" && (
            <button
              type="button"
              onClick={onRefetch}
              disabled={isFetching}
              aria-label="刷新任务列表"
              title="刷新任务列表"
              className="flex size-7 items-center justify-center rounded-lg text-text-muted transition-colors hover:bg-selected hover:text-foreground"
            >
              <RefreshCw className={cn("size-3.5", isFetching && "animate-spin")} />
            </button>
          )}
          {showClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭"
              title="关闭"
              className="flex size-7 items-center justify-center rounded-lg text-text-muted transition-colors hover:bg-selected hover:text-foreground"
            >
              <X className="size-4" />
            </button>
          )}
        </div>
      </div>

      {section === "tasks" && (
        <div className="flex shrink-0 items-center gap-1 px-3 pt-2.5">
          {categories.map((item) => {
            const selected = category === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={selected}
                onClick={() => onCategoryChange(item.id)}
                className={cn(
                  "inline-flex h-7 items-center gap-1 rounded-full border px-2.5 text-[12px] font-medium transition-colors",
                  selected
                    ? "border-border bg-selected text-foreground"
                    : "border-transparent text-text-muted hover:text-foreground",
                )}
              >
                <span>{item.label}</span>
                <span className="font-mono text-[11px] tabular-nums">{item.count}</span>
              </button>
            );
          })}
        </div>
      )}

      {section === "tasks" && headline && (
        <div className="shrink-0 px-3 pt-2">
          <button
            type="button"
            onClick={() => {
              onSectionChange("tasks");
              const firstUnhealthy = data?.watchers.items.some(isWatcherUnhealthy);
              onCategoryChange(firstUnhealthy ? "watchers" : "routines");
            }}
            className="flex w-full items-center justify-between rounded-lg border border-attention-border bg-attention-bg px-2.5 py-1.5 text-left text-[11.5px] font-medium text-attention transition-opacity hover:opacity-90"
          >
            <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
              <AlertTriangle className="size-3.5 shrink-0" />
              <span className="truncate">{headline.label}</span>
            </span>
            <ChevronRight className="size-3.5 shrink-0" />
          </button>
        </div>
      )}

      <div className="mt-2.5 min-h-0 flex-1 overflow-hidden">
        {section === "subagents" ? (
          <SubagentsTab />
        ) : section === "context" ? (
          <ContextPanel occupancy={occupancy} />
        ) : (
          <div className="h-full min-h-0 overflow-y-auto px-3 pb-3">
            {isPending ? (
              <div className="space-y-3">
                <Skeleton className="h-28 w-full rounded-2xl" />
                <Skeleton className="h-28 w-full rounded-2xl" />
              </div>
            ) : isError && !data ? (
              <div className="flex flex-col items-center justify-center px-4 py-10 text-center">
                <AlertTriangle className="mb-2 size-6 text-destructive" />
                <p className="text-[13px] font-medium">加载任务列表失败</p>
                <p className="mt-1 text-[12px] text-text-secondary">{userFacingMessage(error)}</p>
                <button
                  type="button"
                  onClick={onRefetch}
                  className="mt-3 text-[12px] font-medium text-primary"
                >
                  重试
                </button>
              </div>
            ) : category === "routines" ? (
              <div className="space-y-2.5">
                {data?.routines.paused && (
                  <div className="rounded-[9px] bg-attention-bg px-3 py-2 text-[11.5px] text-attention">
                    服务端当前开启了全局定时任务暂停，新运行暂不会派发。
                  </div>
                )}
                {!data || data.routines.items.length === 0 ? (
                  <EmptyState
                    icon={<CalendarClock className="size-5" />}
                    title="还没有定时任务"
                    description="周期性巡检、每日早报或固定通知都可以通过对话直接创建。"
                  />
                ) : (
                  data.routines.items.map((routine) => (
                    <RoutineCard
                      key={routine.id}
                      item={routine}
                      globalPaused={data.routines.paused}
                      onPause={(id) => mutations.pause.mutate(id)}
                      onResume={(id) => mutations.resume.mutate(id)}
                      onRunNow={(id) => mutations.runNow.mutate(id)}
                      onDelete={(id) => mutations.removeRoutine.mutate(id)}
                      busy={busyRoutineId === routine.id}
                    />
                  ))
                )}
              </div>
            ) : category === "watchers" ? (
              <div className="space-y-2.5">
                {data && (
                  <div className="flex items-center justify-between px-0.5 text-[11.5px] text-text-secondary">
                    <span>
                      免打扰 {data.watchers.quietHours ?? "未开启"}
                      <span className="ml-2">晨报 {data.watchers.digestTime}</span>
                    </span>
                    <span className="text-text-muted">{data.watchers.timezone}</span>
                  </div>
                )}
                <DigestBanner
                  items={data?.watchers.digest.items ?? []}
                  flushing={mutations.flushDigest.isPending}
                  onFlush={() => mutations.flushDigest.mutate()}
                />
                {!data || data.watchers.items.length === 0 ? (
                  <EmptyState
                    icon={<Radar className="size-5" />}
                    title="还没有外部监控"
                    description="支持监控 RSS 订阅、X 账号以及 GitHub CI / PR。"
                  />
                ) : (
                  data.watchers.items.map((watcher) => (
                    <WatcherCard
                      key={watcher.id}
                      item={watcher}
                      timezone={data.watchers.timezone}
                      onStop={(id) => mutations.stop.mutate(id)}
                      busy={busyWatcherId === watcher.id}
                    />
                  ))
                )}
              </div>
            ) : !data || data.reminders.items.length === 0 ? (
              <EmptyState
                icon={<Bell className="size-5" />}
                title="没有待触发的提醒"
                description="一次性定点提醒会在到期时主动推送到主对话。"
              />
            ) : (
              <div className="space-y-2.5">
                {data.reminders.items.map((reminder) => (
                  <ReminderCard
                    key={reminder.id}
                    item={reminder}
                    onCancel={(id) => mutations.cancel.mutate(id)}
                    busy={busyReminderId === reminder.id}
                  />
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-hairline px-3 py-2 text-[11px]">
        <span className="min-w-0 truncate text-text-muted">
          {showClose ? "可随时通过右上角「工作台」唤出" : INSPECTOR_FOOTER_COPY}
        </span>
        {summary.alertCount > 0 && (
          <button
            type="button"
            onClick={() => {
              onSectionChange("tasks");
              onCategoryChange(
                data?.watchers.items.some(isWatcherUnhealthy) ? "watchers" : "routines",
              );
            }}
            className="shrink-0 whitespace-nowrap font-medium text-attention"
          >
            {attentionCountLabel(summary.alertCount)}
          </button>
        )}
      </div>
    </div>
  );
}

export function TaskInspector({
  open,
  onClose,
  section,
  onSectionChange,
  category,
  onCategoryChange,
  occupancy,
  isDesktop,
  width = INSPECTOR_DEFAULT_WIDTH_PX,
  maxWidth = INSPECTOR_MAX_WIDTH_PX,
  onWidthChange,
}: {
  open: boolean;
  onClose: () => void;
  section: InspectorSection;
  onSectionChange: (section: InspectorSection) => void;
  category: TaskCategory;
  onCategoryChange: (category: TaskCategory) => void;
  occupancy: ContextOccupancySnapshot | undefined;
  isDesktop: boolean;
  width?: number;
  maxWidth?: number;
  onWidthChange?: (nextWidth: number) => void;
}) {
  const query = useAutomationsQuery();
  const [dragging, setDragging] = useState(false);
  const dragStateRef = useRef<{ startX: number; startWidth: number } | null>(null);

  const prevOpenRef = useRef(open);
  useEffect(() => {
    // 只在 open 从 false→true 切换时按需拉新；首次挂载（桌面常驻侧栏）
    // 不再无条件 refetch——React Query 自身的 staleTime/fetch 策略已覆盖。
    if (open && !prevOpenRef.current) void query.refetch();
    prevOpenRef.current = open;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!dragging) return;
    const handleMove = (event: PointerEvent) => {
      const state = dragStateRef.current;
      if (!state || !onWidthChange) return;
      const deltaX = state.startX - event.clientX;
      onWidthChange(state.startWidth + deltaX);
    };
    const handleUp = () => {
      dragStateRef.current = null;
      setDragging(false);
    };
    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
    window.addEventListener("pointercancel", handleUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    return () => {
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
      window.removeEventListener("pointercancel", handleUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
  }, [dragging, onWidthChange]);

  if (!isDesktop && !open) return null;

  const body = (
    <InspectorBody
      section={section}
      onSectionChange={onSectionChange}
      category={category}
      onCategoryChange={onCategoryChange}
      data={query.data}
      isPending={query.isPending}
      isFetching={query.isFetching}
      isError={query.isError}
      error={query.error}
      onRefetch={() => void query.refetch()}
      onClose={onClose}
      occupancy={occupancy}
      showClose={!isDesktop}
    />
  );

  if (isDesktop) {
    return (
      <aside
        style={{ width: `${width}px` }}
        className="relative flex h-full shrink-0 flex-col overflow-hidden border-l border-hairline bg-shell"
        aria-label="右侧工作台边栏"
      >
        {/* 左侧边缘可拖拽调宽手柄 */}
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="拖拽调节右侧边栏宽度"
          aria-valuemin={INSPECTOR_MIN_WIDTH_PX}
          aria-valuemax={maxWidth}
          aria-valuenow={width}
          tabIndex={0}
          title="拖拽调节宽度（双击恢复默认）"
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            dragStateRef.current = { startX: event.clientX, startWidth: width };
            setDragging(true);
          }}
          onDoubleClick={() => onWidthChange?.(INSPECTOR_DEFAULT_WIDTH_PX)}
          onKeyDown={(event) => {
            if (event.key === "ArrowLeft") {
              event.preventDefault();
              onWidthChange?.(width + 20);
            } else if (event.key === "ArrowRight") {
              event.preventDefault();
              onWidthChange?.(width - 20);
            }
          }}
          className={cn(
            "group absolute inset-y-0 left-0 z-30 flex w-2 -translate-x-1/2 cursor-col-resize items-center justify-center outline-none",
          )}
        >
          <span
            className={cn(
              "h-8 w-[2px] rounded-full transition-colors",
              dragging
                ? "bg-foreground"
                : "bg-border group-hover:bg-foreground/60 group-focus-visible:bg-foreground",
            )}
          />
        </div>
        {body}
      </aside>
    );
  }

  return (
    <div className="fixed inset-0 z-40 flex flex-col justify-end md:flex-row md:justify-end">
      <button
        type="button"
        aria-label="关闭面板"
        className="absolute inset-0 bg-black/50 backdrop-blur-[1px]"
        onClick={onClose}
      />
      <div className="relative flex max-h-[88dvh] w-full flex-col overflow-hidden rounded-t-2xl border-t border-border bg-shell shadow-2xl md:h-full md:max-h-none md:w-[min(360px,88vw)] md:rounded-none md:border-l md:border-t-0">
        <div className="flex justify-center pt-2 md:hidden">
          <span className="h-1 w-10 rounded-full bg-border" />
        </div>
        <div className="min-h-0 flex-1 overflow-hidden">{body}</div>
      </div>
    </div>
  );
}
