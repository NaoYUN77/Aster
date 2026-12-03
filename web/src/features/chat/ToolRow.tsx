import { useState } from "react";
import { Check, ChevronDown, Wrench, X } from "lucide-react";
import { cn } from "@/lib/utils";

export type ToolCallEntry = {
  id: string;
  name: string;
  status: "done" | "failed";
  args?: unknown;
  result?: unknown;
};

function formatPayload(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value.trim() === "" ? null : value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/**
 * 单条工具调用行（用于展开后的工具列表，或尚无助手回复的独立工具消息）。
 */
export function ToolRow({
  name,
  status,
  args,
  result,
  inline = false,
  compact = false,
}: {
  name: string;
  status: "done" | "failed";
  args?: unknown;
  result?: unknown;
  /** 置于回复底部 footer 行内时使用更轻巧的尺寸 */
  inline?: boolean;
  /** 在聚合胶囊展开列表内以整行铺满展示 */
  compact?: boolean;
}) {
  const ok = status === "done";
  const formattedArgs = formatPayload(args);
  const formattedResult = formatPayload(result);
  const hasDetail = formattedArgs !== null || formattedResult !== null;

  const summaryInner = (
    <>
      <Wrench className="size-3 shrink-0 text-text-muted" aria-hidden />
      <span className="min-w-0 truncate font-mono font-medium text-text-secondary group-hover:text-foreground">
        {name}
      </span>
      <span className="text-border">·</span>
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-0.5",
          ok ? "text-text-muted" : "text-destructive",
        )}
      >
        {ok ? <Check className="size-3" /> : <X className="size-3" />}
        <span>{ok ? "完成" : "失败"}</span>
      </span>
    </>
  );

  if (!hasDetail) {
    return (
      <div
        className={cn(
          "group flex items-center gap-1.5 text-[11px] text-text-muted",
          compact
            ? "w-full rounded-lg border border-hairline/80 bg-stage/70 px-2.5 py-1.5"
            : cn(
                "inline-flex w-fit max-w-full rounded-lg border border-border bg-card/70",
                inline ? "px-2 py-0.5" : "my-1 px-2.5 py-1",
              ),
        )}
      >
        {summaryInner}
      </div>
    );
  }

  return (
    <details
      className={cn(
        "group list-none overflow-hidden text-[11px] text-text-muted",
        compact
          ? "w-full rounded-lg border border-hairline/80 bg-stage/70"
          : cn(
              "w-fit max-w-full rounded-xl border border-border bg-card/80",
              inline ? "" : "my-1.5",
            ),
      )}
    >
      <summary
        className={cn(
          "flex cursor-pointer list-none items-center justify-between gap-2 outline-none transition-colors hover:text-foreground",
          compact ? "px-2.5 py-1.5" : inline ? "px-2.5 py-1" : "px-3 py-1.5",
        )}
      >
        <span className="flex min-w-0 items-center gap-1.5">{summaryInner}</span>
        <ChevronDown className="size-3 shrink-0 transition-transform group-open:rotate-180" />
      </summary>

      <div className="space-y-2 border-t border-hairline px-3 py-2.5 text-[11px]">
        {formattedArgs && (
          <div>
            <div className="mb-1 font-medium text-text-secondary">调用参数</div>
            <pre className="max-h-40 overflow-auto rounded-lg border border-hairline bg-code-bg p-2 font-mono text-[11px] leading-relaxed text-foreground/90">
              {formattedArgs}
            </pre>
          </div>
        )}
        {formattedResult && (
          <div>
            <div className="mb-1 font-medium text-text-secondary">原始结果</div>
            <pre className="max-h-48 overflow-auto rounded-lg border border-hairline bg-code-bg p-2 font-mono text-[11px] leading-relaxed text-foreground/90">
              {formattedResult}
            </pre>
          </div>
        )}
      </div>
    </details>
  );
}

/**
 * 单个可展开的工具调用聚合胶囊：
 * - 默认收起为 1 个极简圆角胶囊，绝不将全部工具平铺撑满对话页；
 * - 点击胶囊展开每条工具调用的名称、状态与可折叠入参/原始结果详情。
 */
export function ToolCallGroupCapsule({
  tools,
  defaultExpanded = false,
}: {
  tools: ToolCallEntry[];
  defaultExpanded?: boolean;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);

  if (tools.length === 0) return null;

  const failedCount = tools.filter((t) => t.status === "failed").length;
  const allOk = failedCount === 0;
  const single = tools.length === 1 ? tools[0]! : null;

  const titleLabel = single ? single.name : `调用了 ${tools.length} 个工具`;
  const statusLabel = single
    ? single.status === "done"
      ? "完成"
      : "失败"
    : allOk
      ? "全部完成"
      : `${failedCount} 项失败`;

  return (
    <div
      data-tool-group-capsule="true"
      data-tool-count={tools.length}
      className={cn("min-w-0", expanded ? "w-full" : "w-fit max-w-full")}
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className={cn(
          "inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors",
          allOk
            ? "border-border bg-card/80 text-text-secondary hover:bg-selected hover:text-foreground"
            : "border-destructive/40 bg-destructive/10 text-destructive hover:bg-destructive/15",
        )}
      >
        <Wrench className="size-3 shrink-0 text-text-muted" aria-hidden />
        <span className={cn("truncate", single && "max-w-[14rem] font-mono")}>
          {titleLabel}
        </span>
        <span className="text-border">·</span>
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-0.5",
            allOk ? "text-text-muted" : "text-destructive",
          )}
        >
          {allOk ? <Check className="size-3" /> : <X className="size-3" />}
          <span>{statusLabel}</span>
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
          data-tool-group-list="true"
          className="mt-1.5 space-y-1.5 rounded-xl border border-border bg-card/85 p-2"
        >
          {tools.map((tool) => (
            <ToolRow
              key={tool.id}
              name={tool.name}
              status={tool.status}
              args={tool.args}
              result={tool.result}
              compact
            />
          ))}
        </div>
      )}
    </div>
  );
}
