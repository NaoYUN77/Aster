import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, RefreshCw, WifiOff } from "lucide-react";
import { PikoLogo } from "@/components/PikoLogo";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import type { SseState } from "@/api/sse";
import { MainApprovalInline } from "@/features/approvals/ApprovalActionCard";
import { BrowserDockedStrip } from "@/features/browser/BrowserDockedStrip";
import { BrowserHandoffCard } from "@/features/browser/BrowserHandoffCard";
import { SecretInjectionCapsule } from "@/features/secrets/SecretInjectionCapsule";
import { useBrowserStore } from "@/store/browser";
import { useChatStore } from "@/store/chat";
import { useCredentialStore } from "@/store/credential";
import { formatDayLabel } from "@/lib/time";
import { LiveStreamCard } from "./LiveStreamCard";
import { MessageItem, TypingIndicator } from "./MessageItem";
import type { DisplayMessage } from "./use-display-messages";
import { chatColumnClass } from "./chat-layout";

type MessageListProps = {
  messages: DisplayMessage[];
  isLoading: boolean;
  isError: boolean;
  errorMessage: string | null;
  onRetryLoad: () => void;
  hasMore: boolean;
  isFetchingEarlier: boolean;
  onLoadEarlier: () => void;
  activeStatus: "queued" | "running" | null;
  activeModelLabel?: string;
  sseState: SseState;
  onRetryMessage: (message: DisplayMessage) => void;
  inspectorOpen?: boolean;
  hasTopBanner?: boolean;
};

export type GroupedMessageEntry = {
  message: DisplayMessage;
  trailingTools: DisplayMessage[];
};

/**
 * 将紧贴在某条助手文本回复之前的工具调用记录归组，挂载到该条回复下方展示；
 * 若尾部工具尚无紧随的助手文本回复，则独立保留展示，避免丢失过程状态。
 */
export function groupMessagesWithTrailingTools(
  messages: DisplayMessage[],
): GroupedMessageEntry[] {
  const result: GroupedMessageEntry[] = [];
  let pendingTools: DisplayMessage[] = [];

  for (const msg of messages) {
    if (msg.tool) {
      pendingTools.push(msg);
      continue;
    }
    if (msg.role === "assistant" && pendingTools.length > 0) {
      result.push({ message: msg, trailingTools: pendingTools });
      pendingTools = [];
      continue;
    }
    if (pendingTools.length > 0) {
      result.push({ message: pendingTools[0]!, trailingTools: pendingTools });
      pendingTools = [];
    }
    result.push({ message: msg, trailingTools: [] });
  }

  if (pendingTools.length > 0) {
    result.push({ message: pendingTools[0]!, trailingTools: pendingTools });
  }

  return result;
}

function LoadingState({
  inspectorOpen = false,
  hasTopBanner = false,
}: {
  inspectorOpen?: boolean;
  hasTopBanner?: boolean;
}) {
  return (
    <div
      className={`${chatColumnClass(inspectorOpen, "thread", { hasTopBanner })} space-y-5 pb-6`}
    >
      <div className="flex justify-end">
        <Skeleton className="h-10 w-48 rounded-[20px]" />
      </div>
      <div className="space-y-2 rounded-2xl border border-hairline bg-system-card p-4">
        <Skeleton className="h-4 w-3/4 rounded-lg" />
        <Skeleton className="h-4 w-2/3 rounded-lg" />
        <Skeleton className="h-4 w-1/2 rounded-lg" />
      </div>
      <div className="flex justify-end">
        <Skeleton className="h-10 w-40 rounded-[20px]" />
      </div>
      <div className="space-y-2 rounded-2xl border border-hairline bg-system-card p-4">
        <Skeleton className="h-4 w-4/5 rounded-lg" />
        <Skeleton className="h-4 w-3/5 rounded-lg" />
      </div>
    </div>
  );
}

function EmptyState() {
  return (
    <div className="flex h-full items-center justify-center px-6 pt-16">
      <div className="max-w-sm text-center">
        <div className="mx-auto mb-4 flex justify-center">
          <PikoLogo mode="idle" size={48} className="text-foreground" />
        </div>
        <h2 className="text-base font-semibold tracking-tight text-foreground">
          有什么可以帮你？
        </h2>
        <p className="mt-1.5 text-sm leading-relaxed text-text-secondary">
          直接发一条消息，Piko 会记住上下文并在右侧实时汇报子代理与常驻任务。
        </p>
        <p className="mt-3 text-xs text-text-muted">
          左下角可随时切换模型，或发送{" "}
          <code className="rounded-md border border-chip-border/80 bg-chip px-1.5 py-0.5 font-mono text-[11.5px] text-foreground">
            $model
          </code>{" "}
          命令。
        </p>
      </div>
    </div>
  );
}

/**
 * 流式回复的独立叶子组件：在内部直接订阅 liveStream / liveStreamStartedAt，
 * 流式 token 到达时只有本节点重渲，上方历史消息列表保持零重渲。
 */
function LiveStreamSlot({
  activeStatus,
  activeModelLabel,
  onLiveProgress,
}: {
  activeStatus: "queued" | "running" | null;
  activeModelLabel?: string;
  onLiveProgress: () => void;
}) {
  const liveStream = useChatStore((state) => state.liveStream);
  const liveStreamStartedAt = useChatStore((state) => state.liveStreamStartedAt);

  useEffect(() => {
    onLiveProgress();
  }, [liveStream, onLiveProgress]);

  if (liveStream !== null) {
    return (
      <LiveStreamCard
        live={liveStream}
        startedAt={liveStreamStartedAt}
        activeModelLabel={activeModelLabel}
      />
    );
  }
  if (activeStatus === "running") {
    return <TypingIndicator modelLabel={activeModelLabel} />;
  }
  return null;
}

export function MessageList({
  messages,
  isLoading,
  isError,
  errorMessage,
  onRetryLoad,
  hasMore,
  isFetchingEarlier,
  onLoadEarlier,
  activeStatus,
  activeModelLabel,
  onRetryMessage,
  inspectorOpen = false,
  hasTopBanner = false,
}: MessageListProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const prependAnchor = useRef<{ height: number; top: number } | null>(null);
  const scrollRaf = useRef<number | null>(null);
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  // 所有 Hooks 必须位于任何条件 return 之前，避免加载态切换触发 React Error #310。
  const browserActive = useBrowserStore((state) => {
    const s = state.status;
    if (!s) return false;
    return s.running === true || s.mode !== "idle";
  });
  const hasHandoff = useBrowserStore((state) => state.pendingHandoff !== null);
  const hasSecretInjection = useCredentialStore((state) => state.pendingInjection !== null);
  // 布尔订阅：store 保证 liveStream 为空内容时即为 null，这里只在「有/无流」
  // 切换时重渲，流式 token 高频更新不会命中本组件。
  const liveStreamActive = useChatStore((state) => state.liveStream !== null);

  const entries = useMemo(() => groupMessagesWithTrailingTools(messages), [messages]);

  const scrollToBottom = (smooth = true) => {
    const element = scrollRef.current;
    if (!element) return;
    stickToBottom.current = true;
    setShowScrollBottom(false);
    element.scrollTo({
      top: element.scrollHeight,
      behavior: smooth ? "smooth" : "auto",
    });
  };

  const handleScroll = () => {
    const element = scrollRef.current;
    if (!element) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    stickToBottom.current = distance < 140;
    setShowScrollBottom(distance > 220);

    if (element.scrollTop < 64 && hasMore && !isFetchingEarlier) {
      prependAnchor.current = {
        height: element.scrollHeight,
        top: element.scrollTop,
      };
      onLoadEarlier();
    }
  };

  // 流式增长时的贴底滚动：rAF 节流，每帧至多一次，且始终尊重用户上滑离开底部。
  const requestScrollToBottom = useCallback(() => {
    if (scrollRaf.current !== null) return;
    scrollRaf.current = window.requestAnimationFrame(() => {
      scrollRaf.current = null;
      const element = scrollRef.current;
      if (element && stickToBottom.current) {
        element.scrollTop = element.scrollHeight;
      }
    });
  }, []);

  useEffect(
    () => () => {
      if (scrollRaf.current !== null) window.cancelAnimationFrame(scrollRaf.current);
    },
    [],
  );

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;

    if (prependAnchor.current) {
      const { height, top } = prependAnchor.current;
      prependAnchor.current = null;
      element.scrollTop = top + (element.scrollHeight - height);
      return;
    }

    if (stickToBottom.current) {
      element.scrollTop = element.scrollHeight;
    }
  }, [messages.length, activeStatus, liveStreamActive]);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
  }, [isLoading]);

  if (isLoading) {
    return <LoadingState inspectorOpen={inspectorOpen} hasTopBanner={hasTopBanner} />;
  }

  if (isError) {
    return (
      <div className="flex h-full items-center justify-center px-6 pt-16">
        <div className="max-w-sm text-center">
          <div className="mx-auto mb-3 flex size-11 items-center justify-center rounded-2xl border border-destructive/30 bg-destructive/10 text-destructive">
            <WifiOff className="size-5" />
          </div>
          <h2 className="text-base font-semibold">历史加载失败</h2>
          <p className="mt-1.5 text-sm text-text-secondary">
            {errorMessage ?? "无法读取历史消息，请稍后重试。"}
          </p>
          <Button variant="outline" size="sm" className="mt-4 rounded-full" onClick={onRetryLoad}>
            <RefreshCw className="size-3.5" />
            重试
          </Button>
        </div>
      </div>
    );
  }

  if (messages.length === 0 && !liveStreamActive && !browserActive && !hasHandoff && !hasSecretInjection) {
    return <EmptyState />;
  }

  let previousDay = "";
  let lastUserText: string | undefined;
  const showBrowserDock = browserActive || hasHandoff;

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      {showBrowserDock && (
        <div
          data-browser-dock-pinned="true"
          className={`z-10 shrink-0 border-b border-hairline/70 bg-stage/95 backdrop-blur-sm ${
            hasTopBanner ? "pt-2 pb-2 md:pt-2.5" : "pt-14 pb-2 md:pt-[58px]"
          }`}
        >
          <div className="mx-auto w-full max-w-[780px] px-3 sm:px-5 lg:px-6">
            <BrowserDockedStrip />
          </div>
        </div>
      )}

      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain"
      >
        <div
          className={`${chatColumnClass(inspectorOpen, "thread", {
            hasTopBanner: hasTopBanner || showBrowserDock,
          })} min-w-0 space-y-5`}
        >
          {isFetchingEarlier && (
            <div className="flex justify-center py-1">
              <Spinner className="size-4 text-text-muted" />
            </div>
          )}
          {!hasMore && messages.length > 12 && (
            <p className="pb-1 text-center font-mono text-[11px] text-text-muted">
              已到最早的消息
            </p>
          )}

          {entries.map(({ message, trailingTools }) => {
            const day = formatDayLabel(message.createdAt);
            const showDay = day !== previousDay;
            previousDay = day;
            // 助手回复的评测捕获需要就近一条用户输入作为 userInput。
            const isUser = message.role === "user" && !message.tool;
            const promptText = message.role === "assistant" ? lastUserText : undefined;
            if (isUser) lastUserText = message.text;
            return (
              <Fragment key={message.id}>
                {showDay && (
                  <div className="flex justify-center py-1">
                    <span className="rounded-full border border-hairline bg-chip px-3 py-0.5 font-mono text-[11px] font-medium text-text-muted">
                      {day}
                    </span>
                  </div>
                )}
                <MessageItem
                  message={message}
                  onRetry={onRetryMessage}
                  trailingTools={trailingTools}
                  promptText={promptText}
                />
              </Fragment>
            );
          })}

          <LiveStreamSlot
            activeStatus={activeStatus}
            activeModelLabel={activeModelLabel}
            onLiveProgress={requestScrollToBottom}
          />
          <MainApprovalInline />
          {/* 浏览器相关卡片仅在有活跃会话/接管时才渲染（保持对话页干净、少挂订阅）。 */}
          {hasHandoff && <BrowserHandoffCard />}
          <SecretInjectionCapsule />
          <div className="h-1" />
        </div>
      </div>

      {showScrollBottom && (
        <button
          type="button"
          onClick={() => scrollToBottom(true)}
          className="animate-fade-up absolute bottom-3 left-1/2 z-20 inline-flex h-8 -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-card/95 px-3.5 text-xs font-medium text-foreground backdrop-blur transition-transform active:scale-95"
        >
          <ArrowDown className="size-3.5" />
          <span>回到底部</span>
        </button>
      )}
    </div>
  );
}
