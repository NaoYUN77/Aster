import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Globe,
  Loader2,
  Lock,
  MonitorOff,
  Plus,
  RotateCw,
  X,
} from "lucide-react";
import { toast } from "sonner";
import {
  navigateBrowser,
  sendBrowserInput,
  type BrowserInputEvent,
} from "@/api/browser";
import { userFacingMessage } from "@/api/errors";
import { cn } from "@/lib/utils";
import { useBrowserStore } from "@/store/browser";

const POINTER_BUTTON: Record<number, "left" | "right"> = { 0: "left", 2: "right" };

type DrawnBox = { left: number; top: number; width: number; height: number };

function computeContainBox(stageW: number, stageH: number, frameW: number, frameH: number): DrawnBox {
  if (stageW <= 0 || stageH <= 0 || frameW <= 0 || frameH <= 0) {
    return { left: 0, top: 0, width: stageW, height: stageH };
  }
  const scale = Math.min(stageW / frameW, stageH / frameH);
  const width = frameW * scale;
  const height = frameH * scale;
  return {
    left: (stageW - width) / 2,
    top: (stageH - height) / 2,
    width,
    height,
  };
}

export type BrowserViewportProps = {
  /**
   * "workbench": full Chromium tab+address bar (used in BrowserWindowModal);
   * "compact": slim single-row navigation+address bar (used in inline chat mini-window);
   * "embedded": bare live stage (used in BrowserHandoffCard).
   */
  variant?: "workbench" | "compact" | "embedded";
  /** Optional snapshot data URL shown immediately while live stream frames warm up. */
  fallbackImageUrl?: string | null;
  className?: string;
};

/**
 * 实时远程浏览器画布：
 * - WebSocket 二进制 JPEG 帧优先走 `<canvas>` + `createImageBitmap`（自适应 15→30fps）；
 * - SSE / Mock 环境平滑回退到 `<img>`；
 * - 人工接管 / 等待验证态下把点击、拖拽、滚轮、键盘按归一化坐标透传至远端 CDP；
 * - 叠加精致克制的 Figma 风格 AI 鼠标指针图标与极轻点击微光涟漪（无笨重文字徽标，人工接管态自动隐藏）。
 */
export function BrowserViewport({
  variant = "workbench",
  fallbackImageUrl = null,
  className,
}: BrowserViewportProps) {
  const status = useBrowserStore((state) => state.status);
  const statusLoaded = useBrowserStore((state) => state.statusLoaded);
  // 高频字段（frameBlob/frameDataUrl/frameVersion）不走 React 订阅：
  // 30fps 帧会让整棵组件树跟着重渲，改为下方 useEffect 里 store.subscribe
  // + rAF 直接绘制。frameMeta 只订阅宽/高标量——只有远端视口尺寸变化才重渲。
  const frameMetaW = useBrowserStore((state) => state.frameMeta?.width);
  const frameMetaH = useBrowserStore((state) => state.frameMeta?.height);
  const hasDataUrlFrame = useBrowserStore((state) => state.frameDataUrl !== null);
  const cursor = useBrowserStore((state) => state.cursor);
  const fps = useBrowserStore((state) => state.fps);
  const streamState = useBrowserStore((state) => state.streamState);
  const setStatus = useBrowserStore((state) => state.setStatus);

  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const dataUrlRef = useRef<string | null>(useBrowserStore.getState().frameDataUrl);
  const decodingRef = useRef(false);
  const pendingBlobRef = useRef<Blob | null>(null);
  const drawRafRef = useRef<number | null>(null);
  const queuedBlobRef = useRef<Blob | null>(null);
  const lastMoveAt = useRef(0);
  const interactiveRef = useRef(false);
  const [navBusy, setNavBusy] = useState(false);
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [canvasReady, setCanvasReady] = useState(false);
  const [blobFallbackUrl, setBlobFallbackUrl] = useState<string | null>(null);
  const blobUrlRef = useRef<string | null>(null);

  const interactive =
    status !== null &&
    (status.mode === "human_takeover" || status.mode === "awaiting_human");
  interactiveRef.current = interactive;

  useEffect(() => {
    return () => {
      if (blobUrlRef.current !== null) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
    };
  }, []);

  // 跟踪画布容器尺寸以精确计算 object-contain 内部绘制区域（保证光标与点击 1:1 对齐）。
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const sync = () => {
      const rect = stage.getBoundingClientRect();
      setStageSize({ width: rect.width, height: rect.height });
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    ro.observe(stage);
    return () => ro.disconnect();
  }, []);

  // WebSocket 二进制 JPEG Blob → createImageBitmap → <canvas> 零堆积 30fps 渲染管线；
  // 若旧版 WebView 不支持或解码失败，自动无缝回退到 Blob ObjectURL + <img> 层。
  // 全程走 store.subscribe + rAF：帧到达不触发任何 React 重渲，ctx 只取一次并缓存。
  useEffect(() => {
    const revokeFallback = () => {
      if (blobUrlRef.current !== null) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
      setBlobFallbackUrl(null);
    };

    const useImgFallback = (blob: Blob) => {
      setCanvasReady(false);
      if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return;
      const nextUrl = URL.createObjectURL(blob);
      if (blobUrlRef.current !== null) URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = nextUrl;
      setBlobFallbackUrl(nextUrl);
    };

    const renderBlob = async (blob: Blob) => {
      decodingRef.current = true;
      try {
        const bitmap = await createImageBitmap(blob);
        try {
          const canvas = canvasRef.current;
          if (!canvas) {
            useImgFallback(blob);
            return;
          }
          if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
          }
          // desynchronized + alpha:false：交给 GPU 合成、跳过一个离屏 alpha 层。
          const ctx =
            ctxRef.current ??
            canvas.getContext("2d", { alpha: false, desynchronized: true });
          if (ctx) {
            ctxRef.current = ctx;
            ctx.drawImage(bitmap, 0, 0);
            setCanvasReady(true);
            if (blobUrlRef.current !== null) revokeFallback();
          } else {
            useImgFallback(blob);
          }
        } finally {
          bitmap.close?.();
        }
      } catch {
        useImgFallback(blob);
      } finally {
        decodingRef.current = false;
        const queued = pendingBlobRef.current;
        if (queued !== null) {
          pendingBlobRef.current = null;
          void renderBlob(queued);
        }
      }
    };

    const enqueueDraw = (blob: Blob) => {
      if (typeof createImageBitmap !== "function" || !canvasRef.current) {
        useImgFallback(blob);
        return;
      }
      if (decodingRef.current) {
        // 丢弃旧帧，始终只保留最新一帧以压低端到端延迟。
        pendingBlobRef.current = blob;
      } else {
        void renderBlob(blob);
      }
    };

    // rAF 合批：一帧内到达的多个 Blob 只画最新一张。
    const onBlob = (blob: Blob | null) => {
      if (blob === null) {
        queuedBlobRef.current = null;
        setCanvasReady(false);
        revokeFallback();
        return;
      }
      queuedBlobRef.current = blob;
      if (drawRafRef.current === null) {
        drawRafRef.current = window.requestAnimationFrame(() => {
          drawRafRef.current = null;
          const next = queuedBlobRef.current;
          queuedBlobRef.current = null;
          if (next !== null) enqueueDraw(next);
        });
      }
    };

    // SSE / Mock 回退帧：同样绕过 React 直改 <img>.src，仅存在性翻转才进 React 状态。
    const onDataUrl = (url: string | null) => {
      dataUrlRef.current = url;
      const img = imgRef.current;
      if (img !== null && url !== null) img.src = url;
    };

    onBlob(useBrowserStore.getState().frameBlob);
    onDataUrl(useBrowserStore.getState().frameDataUrl);

    const unsubscribe = useBrowserStore.subscribe((state, prev) => {
      if (
        state.frameBlob !== prev.frameBlob ||
        state.frameVersion !== prev.frameVersion
      ) {
        onBlob(state.frameBlob);
      }
      if (state.frameDataUrl !== prev.frameDataUrl) {
        onDataUrl(state.frameDataUrl);
      }
    });

    return () => {
      unsubscribe();
      if (drawRafRef.current !== null) {
        window.cancelAnimationFrame(drawRafRef.current);
        drawRafRef.current = null;
      }
    };
  }, []);

  /** 把容器内 client 坐标换算成远端视口坐标（object-contain 居中换算）。 */
  const toViewportPoint = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const stage = stageRef.current;
      const meta = useBrowserStore.getState().frameMeta;
      const remote = useBrowserStore.getState().status?.viewport;
      if (!stage) return null;
      const fw = meta?.width ?? remote?.width ?? 1280;
      const fh = meta?.height ?? remote?.height ?? 800;
      if (fw <= 0 || fh <= 0) return null;
      const rect = stage.getBoundingClientRect();
      const box = computeContainBox(rect.width, rect.height, fw, fh);
      const scale = box.width / fw;
      if (scale <= 0) return null;
      const x = Math.round((clientX - rect.left - box.left) / scale);
      const y = Math.round((clientY - rect.top - box.top) / scale);
      return {
        x: Math.max(0, Math.min(fw, x)),
        y: Math.max(0, Math.min(fh, y)),
      };
    },
    [],
  );

  const dispatch = useCallback((event: BrowserInputEvent) => {
    if (!interactiveRef.current) return;
    void sendBrowserInput(event).catch(() => {
      // 409 BROWSER_NOT_INTERACTIVE：模式刚被收回，静默忽略即可。
    });
  }, []);

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!interactive) return;
    const point = toViewportPoint(event.clientX, event.clientY);
    if (!point) return;
    event.preventDefault();
    stageRef.current?.focus();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dispatch({
      type: "mousedown",
      ...point,
      button: POINTER_BUTTON[event.button] ?? "left",
    });
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!interactive) return;
    const point = toViewportPoint(event.clientX, event.clientY);
    if (!point) return;
    event.preventDefault();
    dispatch({
      type: "mouseup",
      ...point,
      button: POINTER_BUTTON[event.button] ?? "left",
    });
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!interactive) return;
    const now = Date.now();
    // ~30Hz 指针透传，兼顾拼图滑块拖拽跟手性与网络开销。
    if (now - lastMoveAt.current < 33) return;
    lastMoveAt.current = now;
    const point = toViewportPoint(event.clientX, event.clientY);
    if (!point) return;
    dispatch({ type: "mousemove", ...point });
  };

  // React 的 onWheel 是 passive listener，preventDefault 无效；滚轮需要非 passive。
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || !interactive) return;
    const onWheel = (event: WheelEvent) => {
      if (!interactiveRef.current) return;
      event.preventDefault();
      const point = toViewportPoint(event.clientX, event.clientY);
      if (!point) return;
      dispatch({
        type: "wheel",
        ...point,
        deltaX: Math.round(event.deltaX),
        deltaY: Math.round(event.deltaY),
      });
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [interactive, toViewportPoint, dispatch]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!interactive) return;
    if (event.key === "F5" || event.key === "F12") return;
    event.preventDefault();
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      dispatch({ type: "type", text: event.key });
    } else {
      dispatch({ type: "key", key: event.key, code: event.code });
    }
  };

  const handleNav = async (action: "back" | "forward" | "reload") => {
    if (navBusy || !status?.connected) return;
    setNavBusy(true);
    try {
      const next = await navigateBrowser(action);
      setStatus(next);
    } catch (error) {
      toast.error(userFacingMessage(error));
    } finally {
      setNavBusy(false);
    }
  };

  const mode = status?.mode ?? "idle";
  // <img> 的 src 仅作首帧/兜底；SSE 帧序列由 store.subscribe 直接改写 img.src。
  const displayImage = dataUrlRef.current ?? blobFallbackUrl ?? fallbackImageUrl;
  const hasVisual =
    canvasReady ||
    hasDataUrlFrame ||
    Boolean(blobFallbackUrl) ||
    Boolean(fallbackImageUrl);
  const frameW = frameMetaW ?? status?.viewport.width ?? 1280;
  const frameH = frameMetaH ?? status?.viewport.height ?? 800;
  const drawnBox = computeContainBox(stageSize.width, stageSize.height, frameW, frameH);

  // AI 光标仅在非人工接管、非空闲且收到 visible 遥测时展示；严禁文字胶囊，仅精致指针与极轻点击涟漪。
  const showAiCursor =
    cursor !== null &&
    cursor.visible &&
    mode !== "human_takeover" &&
    mode !== "idle";

  // GPU 合成 transform 驱动光标位移，避免每帧遥测触发 layout/paint。
  const cursorStyle =
    cursor !== null && stageSize.width > 0 && stageSize.height > 0
      ? {
          left: 0,
          top: 0,
          transform: `translate3d(${drawnBox.left + cursor.x * drawnBox.width}px, ${drawnBox.top + cursor.y * drawnBox.height}px, 0)`,
        }
      : {
          left: `${(cursor?.x ?? 0.5) * 100}%`,
          top: `${(cursor?.y ?? 0.5) * 100}%`,
        };

  const tabs =
    status?.tabs && status.tabs.length > 0
      ? status.tabs
      : [
          {
            id: "active",
            title: status?.title || status?.url || "新标签页",
            url: status?.url || "about:blank",
            active: true,
          },
        ];

  const displayedFps = fps > 0 ? fps : (status?.targetFps ?? (interactive ? 30 : 15));
  const isHttps = (status?.url ?? "").startsWith("https://");

  const stageElement = (
    <div
      ref={stageRef}
      tabIndex={interactive ? 0 : -1}
      role="application"
      aria-label={interactive ? "实时浏览器画面（可交互）" : "实时浏览器画面（只读预览）"}
      onPointerDown={handlePointerDown}
      onPointerUp={handlePointerUp}
      onPointerMove={handlePointerMove}
      onKeyDown={handleKeyDown}
      onContextMenu={(event) => {
        if (interactive) event.preventDefault();
      }}
      className={cn(
        "relative min-h-0 flex-1 touch-none select-none overflow-hidden bg-stage outline-none",
        interactive && "cursor-crosshair focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
        variant === "embedded" && className,
      )}
    >
      {/* WebSocket 30fps 二进制帧 <canvas> 层 */}
      <canvas
        ref={canvasRef}
        aria-label="远端浏览器实时画布"
        className={cn(
          "pointer-events-none absolute inset-0 h-full w-full object-contain",
          !canvasReady && "hidden",
        )}
      />

      {/* SSE / Mock / 初始快照回退 <img> 层（src 由 subscribe 直改，绕过 React） */}
      {!canvasReady && displayImage ? (
        <img
          ref={(el) => {
            imgRef.current = el;
            if (el && dataUrlRef.current) el.src = dataUrlRef.current;
          }}
          src={displayImage}
          alt="远端浏览器实时画面"
          draggable={false}
          className="pointer-events-none absolute inset-0 h-full w-full object-contain"
        />
      ) : null}

      {/* 无画面时的清晰中文加载态（绝不呈现死黑屏） */}
      {!hasVisual && (
        <div
          data-browser-loading-state="true"
          className="flex h-full flex-col items-center justify-center gap-2.5 bg-card/70 px-6 text-center"
        >
          {!statusLoaded ? (
            <>
              <Loader2 className="size-5 animate-spin text-text-muted" aria-hidden />
              <p className="text-xs font-medium text-foreground">正在获取浏览器状态…</p>
            </>
          ) : status && !status.configured ? (
            <>
              <MonitorOff className="size-7 text-text-muted" aria-hidden />
              <p className="text-xs font-medium text-foreground">浏览器服务未配置</p>
              <p className="max-w-sm text-[11px] leading-relaxed text-text-secondary">
                请在服务端配置 AGENT_BROWSER_CDP 后重试。
              </p>
            </>
          ) : status && status.running && !status.connected ? (
            <>
              <Loader2 className="size-5 animate-spin text-foreground" aria-hidden />
              <p className="text-xs font-medium text-foreground">正在启动浏览器…</p>
              <p className="max-w-xs text-[11px] leading-relaxed text-text-secondary">
                正在按需拉起独立 Chromium 实例并恢复历史登录态，画面很快出现。
              </p>
            </>
          ) : status && !status.connected ? (
            <>
              <MonitorOff className="size-7 text-text-muted" aria-hidden />
              <p className="text-xs font-medium text-foreground">浏览器当前已休眠</p>
              <p className="max-w-xs text-[11px] leading-relaxed text-text-secondary">
                当 Agent 需要操作网页时会自动按需启动并显示实时窗口。
              </p>
            </>
          ) : (
            <>
              <Loader2 className="size-5 animate-spin text-foreground" aria-hidden />
              <p className="text-xs font-medium text-foreground">
                {streamState === "open" ? "正在加载首帧画面…" : "正在连接浏览器实时画面…"}
              </p>
              <p className="max-w-xs text-[11px] leading-relaxed text-text-secondary">
                已连上远端页面，正在同步当前视图。
              </p>
            </>
          )}
        </div>
      )}

      {/* 精致克制的 Figma 风格 AI 鼠标指针叠加层（无笨重文字徽标，点击时极轻微光涟漪） */}
      {showAiCursor && (
        <div
          data-ai-cursor="true"
          aria-hidden="true"
          style={cursorStyle}
          className="pointer-events-none absolute z-20 -translate-x-[2px] -translate-y-[2px] transition-transform duration-75 ease-out will-change-transform"
        >
          {cursor.clicking && (
            <span
              data-ai-cursor-ripple="true"
              className="absolute -left-2.5 -top-2.5 size-6 animate-ping rounded-full border border-emerald-400/70 bg-emerald-400/20"
            />
          )}
          <svg
            width="18"
            height="18"
            viewBox="0 0 18 18"
            fill="none"
            className="drop-shadow-[0_1.5px_3px_rgba(0,0,0,0.45)]"
          >
            <path
              d="M2.5 2L14.8 8.3L9.1 9.8L6.8 15.5L2.5 2Z"
              fill="#111114"
              stroke="#FFFFFF"
              strokeWidth="1.35"
              strokeLinejoin="round"
            />
          </svg>
        </div>
      )}
    </div>
  );

  if (variant === "embedded") {
    return stageElement;
  }

  const addressBar = (
    <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-border bg-card px-2 sm:gap-2 sm:px-3">
      <div className="flex shrink-0 items-center gap-0.5">
        <button
          type="button"
          aria-label="后退"
          disabled={!status?.connected || navBusy}
          onClick={() => void handleNav("back")}
          className="flex size-7 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-chip hover:text-foreground disabled:opacity-40"
        >
          <ArrowLeft className="size-3.5" />
        </button>
        <button
          type="button"
          aria-label="前进"
          disabled={!status?.connected || navBusy}
          onClick={() => void handleNav("forward")}
          className="flex size-7 items-center justify-center rounded-full text-text-muted transition-colors hover:bg-chip hover:text-foreground disabled:opacity-40"
        >
          <ArrowRight className="size-3.5" />
        </button>
        <button
          type="button"
          aria-label="刷新页面"
          disabled={!status?.connected || navBusy}
          onClick={() => void handleNav("reload")}
          className="flex size-7 items-center justify-center rounded-full text-text-secondary transition-colors hover:bg-chip hover:text-foreground disabled:opacity-40"
        >
          <RotateCw className={cn("size-3.5", navBusy && "animate-spin")} />
        </button>
      </div>

      <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-full border border-border bg-stage px-2.5 py-1 sm:gap-2 sm:px-3">
        <Lock
          className={cn("size-3 shrink-0", isHttps ? "text-online" : "text-text-muted")}
          aria-hidden
        />
        <span className="truncate font-mono text-[11px] text-foreground">
          {status?.url || "about:blank"}
        </span>
      </div>

      {variant === "compact" && (
        <span
          data-browser-telemetry="true"
          className="hidden shrink-0 items-center gap-1 rounded-full border border-border bg-shell px-2 py-0.5 font-mono text-[10px] tabular-nums text-text-secondary sm:inline-flex"
        >
          <span
            className={cn(
              "size-1.5 rounded-full",
              streamState === "open" ? "bg-online animate-pulse" : "bg-neutral-block",
            )}
            aria-hidden
          />
          <span>{displayedFps} fps</span>
        </span>
      )}
    </div>
  );

  if (variant === "compact") {
    return (
      <div
        className={cn(
          "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-card",
          className,
        )}
      >
        {addressBar}
        {stageElement}
      </div>
    );
  }

  return (
    <div
      className={cn(
        "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border border-border bg-card",
        className,
      )}
    >
      {/* Chromium Row 1: Tab Bar (36px) + Live Telemetry Pill */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border bg-chip px-2 sm:px-3">
        <div className="flex h-full min-w-0 items-end gap-1 pt-1">
          {tabs.map((tab) => (
            <div
              key={tab.id}
              className={cn(
                "flex h-full max-w-[200px] items-center gap-1.5 px-2.5 text-[11px] font-medium transition-colors sm:max-w-[240px] sm:px-3",
                tab.active
                  ? "rounded-t-md border-x border-t border-border bg-card text-foreground"
                  : "text-text-muted hover:text-text-secondary",
              )}
            >
              <Globe className="size-3.5 shrink-0 text-text-muted" aria-hidden />
              <span className="truncate">{tab.title}</span>
              {tab.active && (
                <X className="ml-0.5 size-3 shrink-0 text-text-muted/70" aria-hidden />
              )}
            </div>
          ))}
          <span
            aria-hidden
            className="mb-0.5 hidden size-7 items-center justify-center rounded text-text-muted sm:inline-flex"
          >
            <Plus className="size-3.5" />
          </span>
        </div>

        <span
          data-browser-telemetry="true"
          className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-shell px-2.5 py-0.5 font-mono text-[11px] tabular-nums text-text-secondary"
        >
          <span
            className={cn(
              "size-1.5 rounded-full",
              streamState === "open" ? "bg-online animate-pulse" : "bg-neutral-block",
            )}
            aria-hidden
          />
          <span className="hidden sm:inline">
            {streamState === "open" ? "CDP Live" : "CDP"} · {frameW}×{frameH} · {displayedFps} fps
          </span>
          <span className="sm:hidden">{displayedFps} fps</span>
        </span>
      </div>

      {/* Chromium Row 2: Navigation Controls + Full-Width Address Bar */}
      {addressBar}

      {/* Embedded Live Stage */}
      {stageElement}
    </div>
  );
}
