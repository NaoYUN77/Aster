import { useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { ChevronDown, ChevronUp, ExternalLink } from "lucide-react";
import type { BrowserControlMode } from "@/api/browser";
import { cn } from "@/lib/utils";
import { useBrowserStore, useBrowserStreamViewer } from "@/store/browser";
import { BrowserViewport } from "./BrowserViewport";

const MODE_LABEL: Record<BrowserControlMode, string> = {
  idle: "空闲",
  agent_running: "运行中",
  awaiting_human: "等待人工验证",
  human_takeover: "人工接管中",
};

function hostOf(url: string): string {
  try {
    return new URL(url).hostname || url;
  } catch {
    return url;
  }
}

/** 仅在展开态挂载实时流订阅（800px 紧凑分辨率），收起立即断流节能。 */
function DockedLiveCanvas() {
  useBrowserStreamViewer(800);

  return (
    <div className="border-t border-border bg-stage p-2">
      <div className="aspect-video w-full overflow-hidden rounded-lg border border-border bg-shell">
        <BrowserViewport variant="embedded" className="h-full w-full" />
      </div>
    </div>
  );
}

/**
 * 对话页顶部吸附式可收起/展开实时浏览器条（严格对齐 piko-browser-chat-handoff.html，AC-13）：
 * - 居中对齐主对话列宽度，绝不使用悬浮 PiP 遮挡消息或顶栏；
 * - 平时收起为单行 ~42px 极简条（状态点 + 实时浏览器 + 域名胶囊 + 状态 + 展开/全屏）；
 * - 点击平滑展开等宽 16:9 实时画布；
 * - 主对话出现扫码/验证码接管卡时自动收起，避免双实时画面重复。
 */
export function BrowserDockedStrip({ className }: { className?: string }) {
  const navigate = useNavigate();
  const status = useBrowserStore((state) => state.status);
  const pendingHandoff = useBrowserStore((state) => state.pendingHandoff);
  const expanded = useBrowserStore((state) => state.stripExpanded);
  const setExpanded = useBrowserStore((state) => state.setStripExpanded);

  const handoffId = pendingHandoff?.id ?? null;
  useEffect(() => {
    if (handoffId !== null) setExpanded(false);
  }, [handoffId, setExpanded]);

  if (!status || !status.connected || status.mode === "idle") return null;

  const mode = status.mode;
  const attention = mode === "awaiting_human";
  const dot = attention ? "bg-attention animate-pulse" : "bg-online animate-pulse";
  const domain = hostOf(status.url) || "about:blank";

  return (
    <section
      aria-label="实时浏览器状态条"
      data-browser-docked-strip="true"
      className={cn(
        "w-full overflow-hidden rounded-xl border border-border bg-composer transition-colors",
        className,
      )}
    >
      <div className="flex min-h-[42px] flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-3 py-1.5 sm:flex-nowrap sm:px-4">
        <div className="flex min-w-0 items-center gap-2">
          <span className={cn("size-2 shrink-0 rounded-full", dot)} aria-hidden />
          <span className="shrink-0 text-xs font-medium text-foreground">实时浏览器</span>
          <span className="max-w-[160px] truncate rounded-full border border-border bg-card px-2 py-0.5 font-mono text-[11px] text-text-secondary sm:max-w-[240px]">
            {domain}
          </span>
          <span
            className={cn(
              "shrink-0 text-[11px] font-medium",
              attention ? "text-attention" : "text-text-secondary",
            )}
          >
            {MODE_LABEL[mode]}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
            className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium text-text-secondary transition-colors hover:bg-card hover:text-foreground"
          >
            <span>{expanded ? "收起实时画面" : "展开实时画面"}</span>
            {expanded ? (
              <ChevronUp className="size-3.5" aria-hidden />
            ) : (
              <ChevronDown className="size-3.5" aria-hidden />
            )}
          </button>
          <button
            type="button"
            onClick={() => navigate("/browser")}
            className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11px] font-medium text-text-muted transition-colors hover:bg-card hover:text-foreground"
          >
            <span>全屏</span>
            <ExternalLink className="size-3" aria-hidden />
          </button>
        </div>
      </div>

      {expanded && <DockedLiveCanvas />}
    </section>
  );
}
