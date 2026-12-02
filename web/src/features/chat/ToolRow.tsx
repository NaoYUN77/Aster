import { Check, ChevronDown, Wrench, X } from "lucide-react";
import { cn } from "@/lib/utils";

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
 * 极简工具调用折叠胶囊（置于助手回复卡片下方）：
 * - 默认收起为单行单色等宽胶囊，不干扰正文阅读；
 * - 仅当后端实际返回入参或原始结果时才可展开。
 */
export function ToolRow({
  name,
  status,
  args,
  result,
  inline = false,
}: {
  name: string;
  status: "done" | "failed";
  args?: unknown;
  result?: unknown;
  /** 置于回复底部 footer 行内时使用更轻巧的尺寸 */
  inline?: boolean;
}) {
  const ok = status === "done";
  const formattedArgs = formatPayload(args);
  const formattedResult = formatPayload(result);
  const hasDetail = formattedArgs !== null || formattedResult !== null;

  const summaryInner = (
    <>
      <Wrench className="size-3 shrink-0 text-text-muted" aria-hidden />
      <span className="truncate font-mono font-medium text-text-secondary group-hover:text-foreground">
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
          "group inline-flex w-fit max-w-full items-center gap-1.5 rounded-lg border border-border bg-card/70 text-[11px] text-text-muted",
          inline ? "px-2 py-0.5" : "my-1 px-2.5 py-1",
        )}
      >
        {summaryInner}
      </div>
    );
  }

  return (
    <details
      className={cn(
        "group w-fit max-w-full list-none overflow-hidden rounded-xl border border-border bg-card/80 text-[11px] text-text-muted",
        inline ? "" : "my-1.5",
      )}
    >
      <summary
        className={cn(
          "flex cursor-pointer list-none items-center gap-1.5 outline-none transition-colors hover:text-foreground",
          inline ? "px-2.5 py-1" : "px-3 py-1.5",
        )}
      >
        {summaryInner}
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
