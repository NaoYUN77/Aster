import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { userFacingMessage } from "@/api/errors";
import { Spinner } from "@/components/ui/spinner";
import {
  TaskInspector,
  type InspectorSection,
  type TaskCategory,
} from "@/features/automations/TaskInspector";
import { useSubagentsOverview } from "@/features/automations/SubagentsTab";
import { summarizeAutomations, useAutomationsQuery } from "@/features/automations/use-automations";
import { ModelPicker } from "@/features/models/ModelPicker";
import { useModelsQuery } from "@/features/models/use-models";
import { NotificationPromptBanner } from "@/features/notifications/NotificationPromptBanner";
import { useUsageQuery } from "@/features/usage/use-usage";
import { useMediaQuery } from "@/lib/use-media-query";
import { useApprovalStore } from "@/store/approvals";
import { useChatStore } from "@/store/chat";
import { useNotificationStore } from "@/store/notifications";
import { ChatHeader } from "./ChatHeader";
import { Composer } from "./Composer";
import { MessageList } from "./MessageList";
import { QueuePanel } from "./QueuePanel";
import {
  INSPECTOR_DEFAULT_WIDTH_PX,
  INSPECTOR_PIN_MIN_VIEWPORT_PX,
  INSPECTOR_WIDTH_STORAGE_KEY,
  clampInspectorWidth,
  resolveInspectorMaxWidth,
  resolveInspectorWidth,
} from "./chat-layout";
import { deriveCompanionMode } from "./CompanionSprite";
import {
  useQueueActions,
  useRetryMessage,
  useSendMessage,
  useStopRequest,
} from "./use-chat-actions";
import { useDisplayMessages } from "./use-display-messages";
import { flattenHistory, useHistoryQuery } from "./use-history";

function readStoredInspectorWidth(): number {
  try {
    const raw = window.localStorage.getItem(INSPECTOR_WIDTH_STORAGE_KEY);
    if (raw) return clampInspectorWidth(Number(raw));
  } catch {
    /* ignore storage errors */
  }
  return INSPECTOR_DEFAULT_WIDTH_PX;
}

export function ChatPage() {
  const isInspectorPinned = useMediaQuery(`(min-width: ${INSPECTOR_PIN_MIN_VIEWPORT_PX}px)`);
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : 1440,
  );
  const [mobileInspectorOpen, setMobileInspectorOpen] = useState(false);
  const [inspectorSection, setInspectorSection] = useState<InspectorSection>("tasks");
  const [taskCategory, setTaskCategory] = useState<TaskCategory>("routines");
  const [inspectorWidth, setInspectorWidth] = useState<number>(() =>
    typeof window !== "undefined" ? readStoredInspectorWidth() : INSPECTOR_DEFAULT_WIDTH_PX,
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    // 移动端 inspector 宽度不参与计算；软键盘弹出/收起触发的 resize 若写回
    // viewportWidth 会让整页（含全部历史 Markdown）跟着重渲，这里直接跳过。
    if (!isInspectorPinned) return;
    const syncViewport = () => setViewportWidth(window.innerWidth);
    syncViewport();
    window.addEventListener("resize", syncViewport);
    window.visualViewport?.addEventListener("resize", syncViewport);
    return () => {
      window.removeEventListener("resize", syncViewport);
      window.visualViewport?.removeEventListener("resize", syncViewport);
    };
  }, [isInspectorPinned]);

  const history = useHistoryQuery();
  const models = useModelsQuery();
  const automations = useAutomationsQuery();
  // 上下文用量只喂给 inspector「上下文」Tab：桌面常驻侧栏常开常取；
  // 移动端仅在抽屉已打开且切到该 Tab 时才发起请求，省一次启动请求。
  const usageEnabled =
    isInspectorPinned || (mobileInspectorOpen && inspectorSection === "context");
  const usage = useUsageQuery("1d", {}, usageEnabled);
  const summary = summarizeAutomations(automations.data);
  const subagentsOverview = useSubagentsOverview();

  const historyMessages = useMemo(() => flattenHistory(history.data), [history.data]);
  const messages = useDisplayMessages(historyMessages);

  const activeStatus = useChatStore((state) => state.activeStatus);
  const sseState = useChatStore((state) => state.sseState);
  const queue = useChatStore((state) => state.queue);
  const promoting = useChatStore((state) => state.promoting);
  const pendingApprovals = useApprovalStore((state) => state.pending);
  const notifyBannerVisible = useNotificationStore(
    (state) => state.hydrated && state.permission === "default" && !state.bannerDismissed,
  );

  const send = useSendMessage();
  const stop = useStopRequest();
  const retry = useRetryMessage();
  const { promote, cancel } = useQueueActions();
  const handleRetryMessage = useCallback(
    (message: Parameters<typeof retry>[0]) => void retry(message),
    [retry],
  );

  // 当新出现活跃子代理或子代理待审批时，自动切到「子代理」Tab 方便第一时间查看
  const prevSubActive = useRef(0);
  useEffect(() => {
    const currentUrgent = subagentsOverview.activeCount + subagentsOverview.approvalCount;
    if (currentUrgent > 0 && prevSubActive.current === 0) {
      setInspectorSection("subagents");
    }
    prevSubActive.current = currentUrgent;
  }, [subagentsOverview.activeCount, subagentsOverview.approvalCount]);

  const maxInspectorWidth = resolveInspectorMaxWidth(viewportWidth);
  const effectiveInspectorWidth = resolveInspectorWidth(inspectorWidth, viewportWidth);

  const handleInspectorWidthChange = (nextWidth: number) => {
    const clamped = Math.min(clampInspectorWidth(nextWidth), maxInspectorWidth);
    setInspectorWidth(clamped);
    try {
      window.localStorage.setItem(INSPECTOR_WIDTH_STORAGE_KEY, String(clamped));
    } catch {
      /* ignore */
    }
  };

  const current = models.data?.current;
  const activeModelLabel = current ? current.name || current.label : undefined;
  const companionMode = deriveCompanionMode(
    activeStatus,
    queue.length,
    subagentsOverview.activeCount,
    pendingApprovals.length,
  );
  const occupancy = usage.data?.contextOccupancy;
  const totalAlerts = summary.alertCount + subagentsOverview.approvalCount;

  return (
    <div className="flex h-full min-h-0 w-full max-w-full overflow-hidden bg-stage">
      {/* Center chat stage */}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-stage">
        <ChatHeader
          companionMode={companionMode}
          sseOpen={sseState === "open"}
          occupancy={occupancy}
          alertCount={totalAlerts}
          activeCount={summary.activeCount}
          subagentCount={subagentsOverview.activeCount}
          mobileInspectorOpen={mobileInspectorOpen}
          onOpenMobileInspector={() => setMobileInspectorOpen(true)}
        />

        <main className="relative min-h-0 min-w-0 flex-1">
          <MessageList
            messages={messages}
            isLoading={history.isPending}
            isError={history.isError && messages.length === 0}
            errorMessage={history.error ? userFacingMessage(history.error) : null}
            onRetryLoad={() => void history.refetch()}
            hasMore={history.hasNextPage}
            isFetchingEarlier={history.isFetchingNextPage}
            onLoadEarlier={() => void history.fetchNextPage()}
            activeStatus={activeStatus}
            activeModelLabel={activeModelLabel}
            sseState={sseState}
            onRetryMessage={handleRetryMessage}
            inspectorOpen={isInspectorPinned || mobileInspectorOpen}
            hasTopBanner={false}
          />
        </main>

        <QueuePanel
          items={queue}
          activeStatus={activeStatus}
          promoting={promoting}
          onPromote={promote}
          onCancel={cancel}
          inspectorOpen={isInspectorPinned || mobileInspectorOpen}
        />

        {(sseState === "reconnecting" || sseState === "connecting" || notifyBannerVisible) && (
          <div
            data-composer-capsules="true"
            className="z-10 shrink-0 bg-stage"
          >
            <div className="mx-auto flex w-full max-w-[780px] flex-col gap-1.5 px-3 pb-1.5 pt-1 sm:px-5 lg:px-6">
              {(sseState === "reconnecting" || sseState === "connecting") && (
                <div className="flex justify-center">
                  <div
                    data-sse-status-capsule="true"
                    className="inline-flex items-center gap-1.5 rounded-full border border-attention-border bg-attention-bg px-3 py-1 text-[11px] font-medium text-attention backdrop-blur"
                  >
                    <Spinner className="size-3" />
                    {sseState === "connecting" ? "正在连接实时通道…" : "连接中断，正在重连…"}
                  </div>
                </div>
              )}
              {notifyBannerVisible && <NotificationPromptBanner />}
            </div>
          </div>
        )}

        <Composer
          onSend={send}
          onStop={() => void stop()}
          activeStatus={activeStatus}
          leftSlot={<ModelPicker placement="composer" />}
          inspectorOpen={isInspectorPinned || mobileInspectorOpen}
        />
      </div>

      {/* Right sidebar: permanently pinned & dynamically clamped on wide desktop (>=1024px), drawer/sheet on zoomed or mobile */}
      <TaskInspector
        open={isInspectorPinned ? true : mobileInspectorOpen}
        onClose={() => setMobileInspectorOpen(false)}
        section={inspectorSection}
        onSectionChange={setInspectorSection}
        category={taskCategory}
        onCategoryChange={setTaskCategory}
        occupancy={occupancy}
        isDesktop={isInspectorPinned}
        width={effectiveInspectorWidth}
        maxWidth={maxInspectorWidth}
        onWidthChange={handleInspectorWidthChange}
      />
    </div>
  );
}
