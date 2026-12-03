import { useEffect, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  Maximize2,
  MousePointer2,
  Power,
} from "lucide-react";
import { toast } from "sonner";
import {
  closeBrowserSession,
  takeoverBrowser,
  type BrowserControlMode,
} from "@/api/browser";
import { toApiError, userFacingMessage } from "@/api/errors";
import { cn } from "@/lib/utils";
import {
  isBrowserActive,
  useBrowserStore,
  useBrowserStreamViewer,
} from "@/store/browser";
import { BrowserViewport } from "./BrowserViewport";

const MODE_LABEL: Record<BrowserControlMode, string> = {
  idle: "待机中",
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

/** 仅在展开态挂载实时流订阅（800px 紧凑分辨率），收起或打开放大窗后立即断流节能。 */
function DockedLiveWindow() {
  useBrowserStreamViewer(800);

  return (
    <div className="border-t border-border bg-stage p-2">
      <div className="aspect-video max-h-[210px] w-full overflow-hidden rounded-lg border border-border bg-shell sm:max-h-[320px]">
        <BrowserViewport variant="compact" className="h-full w-full" />
      </div>
    </div>
  );
}

/**
 * 对话页内联紧凑实时浏览器小窗 / 吸附条（全端统一体验）：
 * - 平时浏览器休眠（running=false && mode=idle && 无验证卡）时完全不渲染，对话页 100% 干净；
 * - Agent 按需启动浏览器时，桌面和手机统一在对话页内呈现紧凑小窗（带真实地址栏、接管控制、收起、放大、关闭），
 *   绝不主动弹全屏遮住对话或输入框；
 * - 仅在用户主动点「放大」时才展开 BrowserWindowModal（桌面大窗 / 手机全屏 Sheet）；
 * - 主对话出现扫码/验证码接管卡时自动收起内联画布，避免双实时画面重复。
 */
export function BrowserDockedStrip({ className }: { className?: string }) {
  const status = useBrowserStore((state) => state.status);
  const pendingHandoff = useBrowserStore((state) => state.pendingHandoff);
  const expanded = useBrowserStore((state) => state.stripExpanded);
  const windowOpen = useBrowserStore((state) => state.windowOpen);
  const setExpanded = useBrowserStore((state) => state.setStripExpanded);
  const setWindowOpen = useBrowserStore((state) => state.setWindowOpen);
  const setStatus = useBrowserStore((state) => state.setStatus);
  const [busy, setBusy] = useState<"takeover" | "close" | null>(null);

  const handoffId = pendingHandoff?.id ?? null;
  useEffect(() => {
    if (handoffId !== null) setExpanded(false);
  }, [handoffId, setExpanded]);

  const active = isBrowserActive(status);
  if (!active && !pendingHandoff) return null;

  const connected = status?.connected === true;
  const mode: BrowserControlMode = status?.mode ?? "idle";
  const attention = mode === "awaiting_human";
  const dot = attention ? "bg-attention animate-pulse" : "bg-online animate-pulse";
  const domain = connected ? (hostOf(status?.url ?? "") || "about:blank") : "正在启动…";
  const statusLabel = connected ? MODE_LABEL[mode] : "启动中";

  const handleTakeover = async () => {
    if (busy || !connected) return;
    setBusy("takeover");
    try {
      const next = await takeoverBrowser(mode !== "human_takeover");
      setStatus(next);
      toast.success(next.mode === "human_takeover" ? "已进入人工接管" : "已退出人工接管");
    } catch (error) {
      toast.error(userFacingMessage(error) ?? toApiError(error).message);
    } finally {
      setBusy(null);
    }
  };

  const handleClose = async () => {
    if (busy) return;
    setBusy("close");
    try {
      const res = await closeBrowserSession();
      setStatus(res.status);
      toast.info("已关闭浏览器（登录态已保留）");
    } catch (error) {
      toast.error(userFacingMessage(error) ?? toApiError(error).message);
    } finally {
      setBusy(null);
    }
  };

  const showInlineCanvas = expanded && !windowOpen && handoffId === null;

  return (
    <section
      aria-label="实时浏览器窗口"
      data-browser-docked-strip="true"
      className={cn(
        "w-full overflow-hidden rounded-xl border border-border bg-composer transition-colors",
        className,
      )}
    >
      <div className="flex min-h-[42px] flex-wrap items-center justify-between gap-x-2.5 gap-y-1.5 px-3 py-1.5 sm:flex-nowrap sm:px-3.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className={cn("size-2 shrink-0 rounded-full", dot)} aria-hidden />
          <span className="shrink-0 text-xs font-medium text-foreground">实时浏览器</span>
          <span className="max-w-[130px] truncate rounded-full border border-border bg-card px-2 py-0.5 font-mono text-[11px] text-text-secondary sm:max-w-[220px]">
            {domain}
          </span>
          <span
            className={cn(
              "shrink-0 text-[11px] font-medium",
              attention ? "text-attention" : "text-text-secondary",
            )}
          >
            {statusLabel}
          </span>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1 sm:gap-1.5">
          {connected && (
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void handleTakeover()}
              className={cn(
                "inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors disabled:opacity-40",
                mode === "human_takeover"
                  ? "bg-primary text-primary-foreground"
                  : "border border-border bg-card text-foreground hover:bg-selected",
              )}
            >
              <MousePointer2 className="size-3" aria-hidden />
              <span>{mode === "human_takeover" ? "退出接管" : "接管控制"}</span>
            </button>
          )}
          <button
            type="button"
            aria-expanded={showInlineCanvas}
            onClick={() => setExpanded(!expanded)}
            className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11px] font-medium text-text-secondary transition-colors hover:bg-card hover:text-foreground"
          >
            <span>{showInlineCanvas ? "收起" : "展开画面"}</span>
            {showInlineCanvas ? (
              <ChevronUp className="size-3.5" aria-hidden />
            ) : (
              <ChevronDown className="size-3.5" aria-hidden />
            )}
          </button>
          <button
            type="button"
            onClick={() => setWindowOpen(true)}
            className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2.5 py-1 text-[11px] font-medium text-text-secondary transition-colors hover:bg-selected hover:text-foreground"
          >
            <Maximize2 className="size-3" aria-hidden />
            <span>放大</span>
          </button>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void handleClose()}
            aria-label="关闭浏览器"
            title="关闭浏览器并释放内存（保留登录态）"
            className="inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11px] font-medium text-text-muted transition-colors hover:bg-destructive/10 hover:text-destructive disabled:opacity-40"
          >
            <Power className="size-3" aria-hidden />
            <span>关闭</span>
          </button>
        </div>
      </div>

      {showInlineCanvas && <DockedLiveWindow />}
    </section>
  );
}
