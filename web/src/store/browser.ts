import { useEffect } from "react";
import { create } from "zustand";
import {
  getBrowserStatus,
  subscribeBrowserStream,
  type BrowserCursorTelemetry,
  type BrowserHandoffView,
  type BrowserStatusSnapshot,
  type BrowserStreamFrame,
  type BrowserStreamState,
} from "@/api/browser";
import { useConnectionStore } from "@/store/connection";

const STRIP_EXPANDED_KEY = "piko.browserStripExpanded";

function readStripExpanded(): boolean {
  try {
    return window.sessionStorage.getItem(STRIP_EXPANDED_KEY) === "1";
  } catch {
    return false;
  }
}

export type BrowserLiveState = {
  /** 最近一次 status 快照（SSE browser.status / snapshot.browser / REST 兜底）。 */
  status: BrowserStatusSnapshot | null;
  /** 是否已经拿到过至少一次状态（区分“未加载”与“未配置”）。 */
  statusLoaded: boolean;
  /** 独立的待处理接管：browser.handoff.requested 先到、status 快照后到。 */
  pendingHandoff: BrowserHandoffView | null;
  /** 最新一帧二进制 JPEG Blob（WebSocket 30fps Canvas 路径）。 */
  frameBlob: Blob | null;
  /** 最新一帧的 dataURL（SSE / Mock 回退路径）。 */
  frameDataUrl: string | null;
  frameVersion: number;
  frameMeta: Pick<BrowserStreamFrame, "width" | "height" | "timestamp"> | null;
  /** 实时 AI 光标遥测（人工接管态自动隐藏）。 */
  cursor: BrowserCursorTelemetry | null;
  /** 实时测得帧率（每秒帧数）。 */
  fps: number;
  transport: "ws" | "sse" | null;
  streamState: BrowserStreamState;
  /** 当前活跃观看者数（/browser 页 + 展开的吸附条 + 实时验证卡）。 */
  viewers: number;
  /** 对话页顶部吸附式实时浏览器条是否展开（默认收起，遇验证卡自动收起）。 */
  stripExpanded: boolean;

  setStatus: (status: BrowserStatusSnapshot) => void;
  refreshStatus: () => Promise<void>;
  setHandoff: (handoff: BrowserHandoffView) => void;
  resolveHandoff: (handoffId: string) => void;
  setFrame: (frame: BrowserStreamFrame | null) => void;
  setBinaryFrame: (blob: Blob, meta: { width: number; height: number; timestamp: number }) => void;
  setCursor: (cursor: BrowserCursorTelemetry | null) => void;
  setStripExpanded: (expanded: boolean) => void;
  acquireViewer: (baseUrl: string, maxWidth?: number) => void;
  releaseViewer: (baseUrl: string) => void;
  reset: () => void;
};

/* ------------------------------------------------------------------ */
/* 模块级实时推流生命周期：仅在有观看者时保持订阅                          */
/* ------------------------------------------------------------------ */

let streamAbort: AbortController | null = null;
let streamBaseUrl: string | null = null;
let streamMaxWidth = 1280;
const frameTimestamps: number[] = [];

function recordFrameFps(now: number): number {
  frameTimestamps.push(now);
  const cutoff = now - 1000;
  while (frameTimestamps.length > 0 && frameTimestamps[0]! < cutoff) {
    frameTimestamps.shift();
  }
  return frameTimestamps.length;
}

function stopStream(): void {
  streamAbort?.abort();
  streamAbort = null;
  streamBaseUrl = null;
  frameTimestamps.length = 0;
  useBrowserStore.setState({ streamState: "closed", transport: null, fps: 0 });
}

function startStream(baseUrl: string, maxWidth: number): void {
  stopStream();
  const controller = new AbortController();
  streamAbort = controller;
  streamBaseUrl = baseUrl;
  streamMaxWidth = maxWidth;

  void subscribeBrowserStream({
    baseUrl,
    maxWidth,
    preferWebSocket: true,
    signal: controller.signal,
    onFrame: (frame) => useBrowserStore.getState().setFrame(frame),
    onBinaryFrame: (blob, meta) => useBrowserStore.getState().setBinaryFrame(blob, meta),
    onStatus: (status) => useBrowserStore.getState().setStatus(status),
    onCursor: (cursor) => useBrowserStore.getState().setCursor(cursor),
    onTransport: (transport) => {
      if (streamAbort === controller) {
        useBrowserStore.setState({ transport });
      }
    },
    onState: (state) => {
      if (streamAbort === controller) {
        useBrowserStore.setState({ streamState: state });
      }
    },
  }).catch(() => {
    /* 订阅循环内部已重连兜底；真正抛出的错误静默 */
  });
}

export const useBrowserStore = create<BrowserLiveState>((set, get) => ({
  status: null,
  statusLoaded: false,
  pendingHandoff: null,
  frameBlob: null,
  frameDataUrl: null,
  frameVersion: 0,
  frameMeta: null,
  cursor: null,
  fps: 0,
  transport: null,
  streamState: "closed",
  viewers: 0,
  stripExpanded: readStripExpanded(),

  setStatus: (status) => {
    const hideCursor = status.mode === "human_takeover" || status.mode === "idle";
    set((prev) => ({
      status,
      statusLoaded: true,
      pendingHandoff: status.pendingHandoff,
      ...(hideCursor && prev.cursor?.visible
        ? { cursor: { ...prev.cursor, visible: false, clicking: false } }
        : {}),
    }));
  },

  refreshStatus: async () => {
    try {
      const status = await getBrowserStatus();
      get().setStatus(status);
    } catch {
      // 旧服务端没有浏览器接口：保持未配置空态，不打断主流程。
      set({ statusLoaded: true });
    }
  },

  setHandoff: (handoff) => {
    if (handoff.status !== "pending") return;
    set({ pendingHandoff: handoff });
  },

  resolveHandoff: (handoffId) => {
    const current = get().pendingHandoff;
    if (current && current.id === handoffId) {
      set({ pendingHandoff: null });
    }
    const status = get().status;
    if (status?.pendingHandoff?.id === handoffId) {
      set({ status: { ...status, pendingHandoff: null } });
    }
  },

  setFrame: (frame) => {
    if (!frame) {
      set({ frameBlob: null, frameDataUrl: null, frameMeta: null, fps: 0 });
      return;
    }
    const fps = recordFrameFps(Date.now());
    set((prev) => ({
      frameBlob: null,
      frameDataUrl: `data:${frame.mimeType};base64,${frame.data}`,
      frameVersion: prev.frameVersion + 1,
      frameMeta: {
        width: frame.width,
        height: frame.height,
        timestamp: frame.timestamp,
      },
      fps,
    }));
  },

  setBinaryFrame: (blob, meta) => {
    const fps = recordFrameFps(Date.now());
    set((prev) => ({
      frameBlob: blob,
      frameDataUrl: null,
      frameVersion: prev.frameVersion + 1,
      frameMeta: meta,
      fps,
    }));
  },

  setCursor: (cursor) => {
    const mode = get().status?.mode;
    if (cursor && (mode === "human_takeover" || mode === "idle")) {
      set({ cursor: { ...cursor, visible: false, clicking: false } });
      return;
    }
    set({ cursor });
  },

  setStripExpanded: (expanded) => {
    set({ stripExpanded: expanded });
    try {
      window.sessionStorage.setItem(STRIP_EXPANDED_KEY, expanded ? "1" : "0");
    } catch {
      /* 会话级记忆失败无妨 */
    }
  },

  acquireViewer: (baseUrl, maxWidth = 1280) => {
    const { viewers } = get();
    set({ viewers: viewers + 1 });
    if (viewers === 0 || streamBaseUrl !== baseUrl || maxWidth > streamMaxWidth) {
      startStream(baseUrl, Math.max(maxWidth, viewers === 0 ? maxWidth : streamMaxWidth));
    }
  },

  releaseViewer: () => {
    const { viewers } = get();
    const next = Math.max(0, viewers - 1);
    set({ viewers: next });
    if (next === 0) stopStream();
  },

  reset: () => {
    set({
      status: null,
      statusLoaded: false,
      pendingHandoff: null,
      frameBlob: null,
      frameDataUrl: null,
      frameVersion: 0,
      frameMeta: null,
      cursor: null,
      fps: 0,
    });
  },
}));

/**
 * 挂载期间声明「我在看实时画面」：第一个观看者开启实时推流（WS 二进制优先 + SSE 回退），
 * 最后一个离开时中止（服务端同步停止 CDP Screencast 节能）。
 */
export function useBrowserStreamViewer(maxWidth = 1280): void {
  const baseUrl = useConnectionStore((state) => state.baseUrl);
  useEffect(() => {
    if (baseUrl === "") return;
    const store = useBrowserStore.getState();
    store.acquireViewer(baseUrl, maxWidth);
    return () => {
      useBrowserStore.getState().releaseViewer(baseUrl);
    };
  }, [baseUrl, maxWidth]);
}
