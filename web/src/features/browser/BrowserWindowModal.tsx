import { useEffect, useState } from "react";
import {
  Camera,
  MousePointer2,
  Power,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import {
  closeBrowserSession,
  getBrowserScreenshot,
  resetBrowserSession,
  resolveBrowserHandoff,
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

const MODE_META: Record<
  BrowserControlMode | "starting",
  { label: string; dot: string }
> = {
  idle: { label: "待机中", dot: "bg-online" },
  agent_running: { label: "Sub-Agent 运行中", dot: "bg-online animate-pulse" },
  awaiting_human: { label: "等待人工介入", dot: "bg-attention animate-pulse" },
  human_takeover: { label: "人工接管中", dot: "bg-online" },
  starting: { label: "正在启动", dot: "bg-attention animate-pulse" },
};

function BrowserWindowModalContent({ onMinimize }: { onMinimize: () => void }) {
  const status = useBrowserStore((state) => state.status);
  const setStatus = useBrowserStore((state) => state.setStatus);
  const setFrame = useBrowserStore((state) => state.setFrame);
  const pendingHandoff = useBrowserStore((state) => state.pendingHandoff);
  const resolveHandoff = useBrowserStore((state) => state.resolveHandoff);
  const [busy, setBusy] = useState<
    "takeover" | "shot" | "reset" | "close" | "handoff" | null
  >(null);

  // 仅在放大窗打开期间按 1280px 清晰度订阅实时推流，关闭后自动释放观看者。
  useBrowserStreamViewer(1280);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onMinimize();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onMinimize]);

  const connected = status?.connected === true;
  const mode: BrowserControlMode | "starting" = connected
    ? (status?.mode ?? "idle")
    : "starting";
  const meta = MODE_META[mode];
  const agentBusy = mode === "agent_running" || mode === "awaiting_human";

  const run = async (
    kind: "takeover" | "shot" | "reset" | "close" | "handoff",
    fn: () => Promise<void>,
  ) => {
    if (busy) return;
    setBusy(kind);
    try {
      await fn();
    } catch (error) {
      toast.error(userFacingMessage(error) ?? toApiError(error).message);
    } finally {
      setBusy(null);
    }
  };

  const handleTakeover = () =>
    run("takeover", async () => {
      const next = await takeoverBrowser(mode !== "human_takeover");
      setStatus(next);
      toast.success(next.mode === "human_takeover" ? "已进入人工接管" : "已交回 Agent 接管");
    });

  const handleHandBackHandoff = () =>
    run("handoff", async () => {
      if (!pendingHandoff) return;
      await resolveBrowserHandoff(pendingHandoff.id, { action: "continue" });
      resolveHandoff(pendingHandoff.id);
      toast.success("已交回 Agent 接管");
      onMinimize();
    });

  const handleAbortHandoff = () =>
    run("handoff", async () => {
      if (!pendingHandoff) return;
      await resolveBrowserHandoff(pendingHandoff.id, {
        action: "abort",
        reason: "user_aborted",
      });
      resolveHandoff(pendingHandoff.id);
      toast.info("已中止浏览器任务");
      onMinimize();
    });

  const handleScreenshot = () =>
    run("shot", async () => {
      const shot = await getBrowserScreenshot();
      setFrame({
        mimeType: shot.mimeType,
        data: shot.data,
        width: shot.width,
        height: shot.height,
        timestamp: shot.capturedAt,
      });
      toast.success("已抓取当前页面最新快照");
    });

  const handleReset = () =>
    run("reset", async () => {
      const res = await resetBrowserSession();
      setStatus(res.status);
      toast.success("已清空浏览器登录态", { description: "Cookie 与站点数据已重置" });
    });

  const handleCloseBrowser = () =>
    run("close", async () => {
      const res = await closeBrowserSession();
      setStatus(res.status);
      onMinimize();
      toast.info("已关闭浏览器（登录态已保留）");
    });

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="实时浏览器窗口"
      data-browser-window-modal="true"
      onClick={(event) => {
        if (event.target === event.currentTarget) onMinimize();
      }}
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/55 backdrop-blur-[2px] md:items-center md:p-6"
    >
      <div className="flex h-[94dvh] w-full max-w-full flex-col overflow-hidden rounded-t-2xl border-t border-border bg-stage text-foreground shadow-2xl safe-bottom md:h-[min(88vh,860px)] md:w-[min(94vw,1220px)] md:rounded-2xl md:border">
        {/* Mobile sheet drag cue */}
        <div className="flex justify-center pt-2 pb-0.5 md:hidden" aria-hidden>
          <span className="h-1 w-9 rounded-full bg-border" />
        </div>

        {/* Minimalist Top Control Bar */}
        <header className="shrink-0 border-b border-border bg-stage">
          <div className="flex min-h-12 flex-col gap-2 px-3 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-x-2.5 sm:px-4">
            <div className="flex min-w-0 items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <h2 className="shrink-0 text-sm font-semibold tracking-tight sm:text-base">
                  实时浏览器
                </h2>
                <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-0.5">
                  <span className={cn("size-1.5 shrink-0 rounded-full", meta.dot)} aria-hidden />
                  <span className="text-[11px] font-medium text-text-secondary">{meta.label}</span>
                </span>
              </div>
              <button
                type="button"
                onClick={onMinimize}
                aria-label="收起窗口回到对话"
                title="收起窗口回到对话（保持浏览器运行）"
                className="flex size-8 shrink-0 items-center justify-center rounded-full border border-border bg-card text-text-secondary transition-colors hover:bg-selected hover:text-foreground sm:hidden"
              >
                <X className="size-4" aria-hidden />
              </button>
            </div>

            <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5">
              {pendingHandoff ? (
                <>
                  <button
                    type="button"
                    onClick={() => void handleHandBackHandoff()}
                    disabled={busy !== null}
                    className="inline-flex items-center gap-1.5 rounded-full bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40 sm:px-3.5"
                  >
                    <MousePointer2 className="size-3.5" aria-hidden />
                    <span>交回 Agent 接管</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleAbortHandoff()}
                    disabled={busy !== null}
                    className="inline-flex items-center gap-1.5 rounded-full border border-destructive/50 bg-stage px-2.5 py-1.5 text-xs font-medium text-destructive transition-opacity hover:opacity-85 disabled:opacity-40 sm:px-3"
                  >
                    <span>中止任务</span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleTakeover()}
                  disabled={!connected || busy !== null}
                  className="inline-flex items-center gap-1.5 rounded-full bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40 sm:px-3.5"
                >
                  <MousePointer2 className="size-3.5" aria-hidden />
                  <span>{mode === "human_takeover" ? "交回 Agent 接管" : "人工接管"}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleScreenshot()}
                disabled={!connected || busy !== null}
                className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-selected disabled:opacity-40 sm:px-3"
              >
                <Camera className="size-3.5" aria-hidden />
                <span className="hidden sm:inline">截图发到对话</span>
                <span className="sm:hidden">截图</span>
              </button>
              <button
                type="button"
                onClick={() => void handleReset()}
                disabled={!connected || agentBusy || busy !== null}
                title={agentBusy ? "任务运行中不能清空登录态" : "清空 Cookie 与站点数据"}
                className="inline-flex items-center gap-1 rounded-full px-2.5 py-1.5 text-xs font-medium text-text-muted transition-colors hover:text-foreground disabled:opacity-40"
              >
                <Trash2 className="size-3.5" aria-hidden />
                <span className="hidden sm:inline">清空登录态</span>
                <span className="sm:hidden">清空</span>
              </button>
              <button
                type="button"
                onClick={() => void handleCloseBrowser()}
                disabled={busy !== null}
                className="inline-flex items-center gap-1 rounded-full border border-destructive/50 bg-stage px-2.5 py-1.5 text-xs font-medium text-destructive transition-opacity hover:opacity-85 disabled:opacity-40 sm:px-3"
              >
                <Power className="size-3.5" aria-hidden />
                <span>关闭浏览器</span>
              </button>
              <button
                type="button"
                onClick={onMinimize}
                aria-label="收起窗口回到对话"
                title="收起窗口回到对话（保持浏览器运行）"
                className="hidden size-8 items-center justify-center rounded-full border border-border bg-card text-text-secondary transition-colors hover:bg-selected hover:text-foreground sm:flex"
              >
                <X className="size-4" aria-hidden />
              </button>
            </div>
          </div>
        </header>

        {/* Full-Width Embedded Remote Chromium Window */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col p-2 sm:p-3">
          <BrowserViewport variant="workbench" />
        </div>
      </div>
    </div>
  );
}

/**
 * 按需弹出的大尺寸悬浮浏览器窗口（桌面端居中大窗 / 手机端全屏底部 Sheet）。
 * 仅当用户主动点「放大」或「放大窗口接管」时展示；点右上角收起即可无缝回到对话。
 */
export function BrowserWindowModal() {
  const windowOpen = useBrowserStore((state) => state.windowOpen);
  const status = useBrowserStore((state) => state.status);
  const pendingHandoff = useBrowserStore((state) => state.pendingHandoff);
  const setWindowOpen = useBrowserStore((state) => state.setWindowOpen);

  if (!windowOpen) return null;
  if (!isBrowserActive(status) && !pendingHandoff) return null;

  return <BrowserWindowModalContent onMinimize={() => setWindowOpen(false)} />;
}
