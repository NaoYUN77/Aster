import { useEffect, useState } from "react";
import { Check, ChevronDown, Loader2, Wrench } from "lucide-react";
import type { LiveStreamSnapshot, LiveStreamToolSlot } from "@/api/events";
import { cn } from "@/lib/utils";
import { Markdown } from "./Markdown";

/** 提取思考流最新一句摘要，供折叠态单行预览展示。 */
export function summarizeThinkingPreview(thinking: string): string {
  const normalized = thinking
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (normalized.length === 0) return "";
  return normalized[normalized.length - 1] ?? "";
}

function formatSeconds(ms: number): string {
  const sec = Math.max(0.1, ms / 1000);
  return `${sec.toFixed(1)}s`;
}

function LiveToolPill({ slot }: { slot: LiveStreamToolSlot }) {
  const isSleeping = slot.status === "sleeping";
  const isDone = slot.status === "done";
  const statusLabel =
    slot.status === "done"
      ? "完成"
      : slot.status === "sleeping"
        ? "待审批"
        : slot.status === "waiting"
          ? "等待中"
          : slot.status === "pending"
            ? "排队中"
            : "运行中";

  return (
    <div
      className={cn(
        "flex w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[11.5px] font-medium transition-colors",
        isSleeping
          ? "border-attention-border bg-attention-bg text-attention"
          : isDone
            ? "border-hairline/80 bg-stage/70 text-text-muted"
            : "border-border bg-stage text-foreground",
      )}
      title={`${slot.name} · ${statusLabel}`}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        {isDone ? (
          <Check className="size-3 shrink-0 text-text-secondary" aria-hidden />
        ) : (
          <span
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              isSleeping ? "bg-attention animate-pulse" : "bg-foreground/80 animate-pulse",
            )}
            aria-hidden
          />
        )}
        <span className="truncate font-mono text-[11px]">{slot.name}</span>
      </span>
      <span className={cn("shrink-0 text-[10.5px]", isSleeping ? "text-attention" : "text-text-muted")}>
        {statusLabel}
      </span>
    </div>
  );
}

/** 实时流式阶段的工具调用单胶囊（默认折叠，点击展开逐条查看）。 */
export function LiveToolGroupCapsule({
  tools,
  defaultExpanded = false,
}: {
  tools: LiveStreamToolSlot[];
  defaultExpanded?: boolean;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);

  if (tools.length === 0) return null;

  const hasSleeping = tools.some((t) => t.status === "sleeping");
  const doneCount = tools.filter((t) => t.status === "done").length;
  const allDone = doneCount === tools.length;
  const activeSlot =
    tools.find((t) => t.status === "sleeping") ??
    tools.find((t) => t.status === "running") ??
    tools.find((t) => t.status !== "done") ??
    tools[tools.length - 1]!;
  const single = tools.length === 1 ? tools[0]! : null;

  const titleLabel = single
    ? single.name
    : allDone
      ? `已调用 ${tools.length} 个工具`
      : `调用工具 · ${tools.length} 项`;
  const statusLabel = hasSleeping
    ? "待审批"
    : allDone
      ? single
        ? "完成"
        : "全部完成"
      : single
        ? activeSlot.status === "waiting"
          ? "等待中"
          : activeSlot.status === "pending"
            ? "排队中"
            : "运行中"
        : `已完成 ${doneCount}/${tools.length}`;

  return (
    <div
      data-live-tool-capsule="true"
      data-tool-count={tools.length}
      className={cn("min-w-0", expanded ? "w-full" : "w-fit max-w-full")}
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className={cn(
          "inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors",
          hasSleeping
            ? "border-attention-border bg-attention-bg text-attention"
            : allDone
              ? "border-border bg-card/80 text-text-secondary hover:bg-selected hover:text-foreground"
              : "border-border bg-card text-foreground hover:bg-selected",
        )}
      >
        {allDone ? (
          <Wrench className="size-3 shrink-0 text-text-muted" aria-hidden />
        ) : (
          <span
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              hasSleeping ? "bg-attention animate-pulse" : "bg-foreground/80 animate-pulse",
            )}
            aria-hidden
          />
        )}
        <span className={cn("truncate", single && "max-w-[14rem] font-mono")}>
          {titleLabel}
        </span>
        <span className="text-border">·</span>
        <span className={cn("shrink-0", hasSleeping ? "text-attention" : "text-text-muted")}>
          {statusLabel}
        </span>
        <ChevronDown
          className={cn(
            "size-3 shrink-0 text-text-muted transition-transform duration-150",
            expanded && "rotate-180",
          )}
          aria-hidden
        />
      </button>

      {expanded && (
        <div
          data-live-tool-list="true"
          className="mt-1.5 space-y-1.5 rounded-xl border border-border bg-card/85 p-2"
        >
          {tools.map((slot) => (
            <LiveToolPill key={slot.callId} slot={slot} />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * 思考耗时的独立计时叶子组件：200ms 的内部计时器只让本节点重渲，
 * 不会带着整张 LiveStreamCard（含流式 Markdown）每秒重渲 5 次。
 */
function ThinkingTimer({
  startedAt,
  active,
  frozenElapsedMs,
}: {
  startedAt: number;
  active: boolean;
  frozenElapsedMs: number | null;
}) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 200);
    return () => window.clearInterval(timer);
  }, [active]);

  const elapsedMs = frozenElapsedMs ?? Math.max(100, now - startedAt);
  return (
    <span className="ml-1 font-mono text-[11px] tabular-nums text-text-secondary">
      · {formatSeconds(elapsedMs)}
    </span>
  );
}

/**
 * 方案 A（极简折叠流）：
 * - 思考过程默认折叠成卡片顶部单行摘要条，点击可随时展开完整推理流；
 * - 正式回复 Markdown 实时流出，末尾配细呼吸光标；
 * - 正在执行 / 等待审批（sleeping）/ 已完成的工具胶囊统一挂载在回复卡片下方。
 */
export function LiveStreamCard({
  live,
  startedAt,
  activeModelLabel,
}: {
  live: LiveStreamSnapshot;
  startedAt: number | null;
  activeModelLabel?: string;
}) {
  const [thinkingExpanded, setThinkingExpanded] = useState(false);
  const [thinkingElapsedMs, setThinkingElapsedMs] = useState<number | null>(null);

  const hasText = live.text.trim() !== "";
  const hasThinking = live.thinking.trim() !== "";
  const isActivelyThinking = live.running && !hasText && !live.compacting;

  useEffect(() => {
    if (hasText && hasThinking && startedAt !== null && thinkingElapsedMs === null) {
      setThinkingElapsedMs(Math.max(100, Date.now() - startedAt));
    }
  }, [hasText, hasThinking, startedAt, thinkingElapsedMs]);

  const thinkingPreview = summarizeThinkingPreview(live.thinking);
  const showThinkingStrip = hasThinking || isActivelyThinking;
  const modelLabel = live.model || activeModelLabel;
  const statusLabel = live.compacting
    ? "整理上下文"
    : live.tools.some((t) => t.status === "sleeping")
      ? "等待审批"
      : live.running
        ? "生成中"
        : "同步中";

  return (
    <div className="min-w-0 animate-fade-up" data-live-stream="true">
      <div className="min-w-0 overflow-hidden rounded-2xl border border-border bg-system-card px-4 py-3 text-foreground">
        {live.compacting && (
          <div className="mb-2.5 flex items-center gap-2 rounded-xl border border-hairline bg-inset px-3 py-2 text-[12px] text-text-secondary">
            <Loader2 className="size-3.5 shrink-0 animate-spin text-text-muted" aria-hidden />
            <span>正在整理上下文，即将继续回复…</span>
          </div>
        )}

        {showThinkingStrip && (
          <div
            className={cn(
              "rounded-xl border border-hairline bg-inset px-3 py-2",
              hasText && "mb-3",
            )}
          >
            <button
              type="button"
              onClick={() => hasThinking && setThinkingExpanded((prev) => !prev)}
              disabled={!hasThinking}
              aria-expanded={hasThinking ? thinkingExpanded : undefined}
              className={cn(
                "flex w-full min-w-0 items-center justify-between gap-2 text-left text-[12px]",
                hasThinking ? "cursor-pointer" : "cursor-default",
              )}
            >
              <span className="flex min-w-0 flex-1 items-center gap-2">
                {isActivelyThinking ? (
                  <Loader2 className="size-3.5 shrink-0 animate-spin text-foreground/80" aria-hidden />
                ) : (
                  <span className="size-1.5 shrink-0 rounded-full bg-text-muted" aria-hidden />
                )}
                <span className="shrink-0 font-medium text-foreground">
                  {isActivelyThinking ? "思考中" : "已思考"}
                  {startedAt !== null && (
                    <ThinkingTimer
                      startedAt={startedAt}
                      active={isActivelyThinking}
                      frozenElapsedMs={thinkingElapsedMs}
                    />
                  )}
                </span>
                {!thinkingExpanded && thinkingPreview && (
                  <span className="min-w-0 flex-1 truncate text-[11.5px] text-text-muted">
                    {thinkingPreview}
                  </span>
                )}
              </span>

              {hasThinking && (
                <ChevronDown
                  className={cn(
                    "size-3.5 shrink-0 text-text-muted transition-transform duration-150",
                    thinkingExpanded && "rotate-180",
                  )}
                  aria-hidden
                />
              )}
            </button>

            {thinkingExpanded && hasThinking && (
              <div className="mt-2 max-h-56 overflow-y-auto border-t border-hairline/80 pt-2 whitespace-pre-wrap break-words text-[12px] leading-relaxed text-text-secondary">
                {live.thinking}
              </div>
            )}
          </div>
        )}

        {hasText && (
          <div className="min-w-0">
            <Markdown text={live.text} />
            {live.running && (
              <span
                className="piko-stream-cursor ml-0.5 inline-block h-[14px] w-[2px] align-middle rounded-full bg-foreground/85"
                aria-hidden
              />
            )}
          </div>
        )}
      </div>

      {/* 回复下方：模型元信息 + 单个可展开实时工具调用胶囊 */}
      <div className="mt-1.5 flex flex-col items-start gap-1.5 px-1 text-[11px] text-text-muted">
        <div className="flex flex-wrap items-center gap-1.5 py-0.5">
          {modelLabel && (
            <span className="max-w-[16rem] truncate font-mono" title={modelLabel}>
              {modelLabel}
            </span>
          )}
          {modelLabel && <span className="text-border">·</span>}
          <span className="font-mono">{statusLabel}</span>
        </div>

        {live.tools.length > 0 && <LiveToolGroupCapsule tools={live.tools} />}
      </div>
    </div>
  );
}
