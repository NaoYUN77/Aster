import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  Camera,
  Globe,
  Menu,
  Minimize2,
  MousePointer2,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import {
  abortBrowserTask,
  getBrowserScreenshot,
  resetBrowserSession,
  takeoverBrowser,
  type BrowserControlMode,
} from "@/api/browser";
import { toApiError, userFacingMessage } from "@/api/errors";
import { useMobileNav } from "@/app/AppShell";
import { cn } from "@/lib/utils";
import { useBrowserStore, useBrowserStreamViewer } from "@/store/browser";
import { BrowserViewport } from "./BrowserViewport";

const MODE_META: Record<
  BrowserControlMode | "offline",
  { label: string; dot: string }
> = {
  idle: { label: "空闲", dot: "bg-neutral-block" },
  agent_running: { label: "Sub-Agent 运行中", dot: "bg-online animate-pulse" },
  awaiting_human: { label: "等待人工介入", dot: "bg-attention animate-pulse" },
  human_takeover: { label: "人工接管中", dot: "bg-online" },
  offline: { label: "未连接", dot: "bg-destructive" },
};

/**
 * 100% 全宽沉浸式实时浏览器工作台（严格对齐 piko-browser-workbench.html）：
 * - 极简顶部控制栏（标题 + 状态胶囊 + 接管控制 / 收起到对话 / 截图发到对话 / 清空登录态 / 中止任务）；
 * - 彻底移除多余的右侧操作步骤流侧栏，让嵌入式远程 Chromium 窗口全宽撑满；
 * - 390px 手机端零水平溢出自适应。
 */
export function BrowserPage() {
  const { openMobileNav } = useMobileNav();
  const navigate = useNavigate();
  const status = useBrowserStore((state) => state.status);
  const statusLoaded = useBrowserStore((state) => state.statusLoaded);
  const refreshStatus = useBrowserStore((state) => state.refreshStatus);
  const setStatus = useBrowserStore((state) => state.setStatus);
  const setFrame = useBrowserStore((state) => state.setFrame);
  const [busy, setBusy] = useState<"takeover" | "shot" | "reset" | "abort" | null>(null);

  // 全宽工作台以 1280px 清晰度订阅实时推流（WS 二进制优先 + SSE 回退）。
  useBrowserStreamViewer(1280);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  const connected = status?.connected === true;
  const mode: BrowserControlMode | "offline" = connected ? (status?.mode ?? "idle") : "offline";
  const meta = MODE_META[mode];
  const interactiveCapable = connected && mode !== "idle";
  const running = mode === "agent_running" || mode === "awaiting_human";

  const run = async (kind: "takeover" | "shot" | "reset" | "abort", fn: () => Promise<void>) => {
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
      toast.success(next.mode === "human_takeover" ? "已进入人工接管" : "已退出人工接管");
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

  const handleAbort = () =>
    run("abort", async () => {
      const res = await abortBrowserTask();
      setStatus(res.status);
      toast.info("已中止浏览器任务");
    });

  return (
    <div className="flex h-full min-h-0 w-full max-w-full flex-col overflow-hidden bg-stage text-foreground">
      {/* Minimalist Top Control Bar */}
      <header className="shrink-0 border-b border-border bg-stage safe-top">
        <div className="flex min-h-14 flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-2 sm:px-5">
          <div className="flex min-w-0 items-center gap-2.5 sm:gap-3">
            <button
              type="button"
              onClick={openMobileNav}
              className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-foreground md:hidden"
              aria-label="打开导航"
            >
              <Menu className="size-4" />
            </button>
            <h1 className="shrink-0 text-base font-semibold tracking-tight">实时浏览器</h1>

            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-1 sm:px-3">
              <span className={cn("size-1.5 shrink-0 rounded-full", meta.dot)} aria-hidden />
              <span className="text-[11px] font-medium text-text-secondary">{meta.label}</span>
            </span>
          </div>

          <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5 sm:gap-2">
            <button
              type="button"
              onClick={() => void handleTakeover()}
              disabled={!interactiveCapable || busy !== null}
              className="inline-flex items-center gap-1.5 rounded-full bg-primary px-3.5 py-1.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40 sm:px-4"
            >
              <MousePointer2 className="size-3.5" />
              {mode === "human_takeover" ? "退出接管" : "接管控制"}
            </button>
            <button
              type="button"
              onClick={() => navigate("/")}
              className="inline-flex items-center gap-1.5 rounded-full border border-border bg-stage px-3 py-1.5 text-xs font-medium text-text-secondary transition-colors hover:text-foreground"
            >
              <Minimize2 className="size-3.5" />
              收起到对话
            </button>
            <button
              type="button"
              onClick={() => void handleScreenshot()}
              disabled={!connected || busy !== null}
              className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-selected disabled:opacity-40"
            >
              <Camera className="size-3.5" />
              截图发到对话
            </button>
            <button
              type="button"
              onClick={() => void handleReset()}
              disabled={!connected || running || busy !== null}
              title={running ? "任务运行中不能清空登录态" : "清空 Cookie 与站点数据"}
              className="inline-flex items-center gap-1 rounded-full px-2.5 py-1.5 text-xs font-medium text-text-muted transition-colors hover:text-foreground disabled:opacity-40 sm:px-3"
            >
              <Trash2 className="size-3.5" />
              清空登录态
            </button>
            <button
              type="button"
              onClick={() => void handleAbort()}
              disabled={!interactiveCapable || busy !== null}
              className="rounded-full border border-destructive/50 bg-stage px-3 py-1.5 text-xs font-medium text-destructive transition-opacity hover:opacity-85 disabled:opacity-40"
            >
              中止任务
            </button>
          </div>
        </div>
      </header>

      {/* 100% Full-Width Embedded Remote Chromium Browser Window */}
      <main className="flex min-h-0 min-w-0 flex-1 flex-col p-2 sm:p-4">
        {statusLoadedEmpty(status, statusLoaded) ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-border bg-card/40 px-6 py-14 text-center">
            <div className="flex size-10 items-center justify-center rounded-xl border border-border bg-card text-text-muted">
              <Globe className="size-4" />
            </div>
            <p className="text-sm font-medium text-foreground">实时浏览器尚未就绪</p>
            <p className="max-w-md text-xs leading-relaxed text-text-secondary">
              {status?.configured === false
                ? "服务端未配置浏览器服务（AGENT_BROWSER_CDP）。配置后浏览器子代理即可执行任务。"
                : "无法连接远端浏览器。确认服务在线后点击下方按钮重试。"}
            </p>
            <button
              type="button"
              onClick={() => void refreshStatus()}
              className="mt-1 inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-4 py-2 text-xs font-medium text-foreground transition-colors hover:bg-selected"
            >
              <RefreshCw className="size-3.5" />
              重试连接
            </button>
          </div>
        ) : (
          <BrowserViewport variant="workbench" />
        )}
      </main>
    </div>
  );
}

/** 已加载、且确定没有可用实时画面（未配置/未连接）时给整页空态。 */
function statusLoadedEmpty(
  status: { configured: boolean; connected: boolean } | null,
  loaded: boolean,
): boolean {
  if (!loaded) return false;
  if (status === null) return false;
  return status.configured === false || status.connected === false;
}
