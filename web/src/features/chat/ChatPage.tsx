import { useState } from "react";
import { userFacingMessage } from "@/api/errors";
import { TaskInspector, type InspectorSection, type TaskCategory } from "@/features/automations/TaskInspector";
import { summarizeAutomations, useAutomationsQuery } from "@/features/automations/use-automations";
import { ModelPicker } from "@/features/models/ModelPicker";
import { useModelsQuery } from "@/features/models/use-models";
import { NotificationPromptBanner } from "@/features/notifications/NotificationPromptBanner";
import { useUsageQuery } from "@/features/usage/use-usage";
import { useMediaQuery } from "@/lib/use-media-query";
import { useChatStore } from "@/store/chat";
import { isSubagentActive, useSubagentStore } from "@/store/subagents";
import { ChatHeader } from "./ChatHeader";
import { Composer } from "./Composer";
import { MessageList } from "./MessageList";
import { QueuePanel } from "./QueuePanel";
import { SubagentPanel } from "./SubagentPanel";
import { chatColumnClass } from "./chat-layout";
import { deriveCompanionMode } from "./CompanionSprite";
import {
  useQueueActions,
  useRetryMessage,
  useSendMessage,
  useStopRequest,
} from "./use-chat-actions";
import { useDisplayMessages } from "./use-display-messages";
import { flattenHistory, useHistoryQuery } from "./use-history";

export function ChatPage() {
  const isDesktop = useMediaQuery("(min-width: 768px)");
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorSection, setInspectorSection] = useState<InspectorSection>("tasks");
  const [taskCategory, setTaskCategory] = useState<TaskCategory>("routines");

  const history = useHistoryQuery();
  const models = useModelsQuery();
  const automations = useAutomationsQuery();
  const usage = useUsageQuery("1d");
  const summary = summarizeAutomations(automations.data);

  const historyMessages = flattenHistory(history.data);
  const messages = useDisplayMessages(historyMessages);

  const activeStatus = useChatStore((state) => state.activeStatus);
  const sseState = useChatStore((state) => state.sseState);
  const queue = useChatStore((state) => state.queue);
  const promoting = useChatStore((state) => state.promoting);
  const subagents = useSubagentStore((state) => state.items);
  const activeSubagentCount = subagents.filter(isSubagentActive).length;

  const send = useSendMessage();
  const stop = useStopRequest();
  const retry = useRetryMessage();
  const { promote, cancel } = useQueueActions();

  const current = models.data?.current;
  const activeModelLabel = current ? current.name || current.label : undefined;
  const companionMode = deriveCompanionMode(activeStatus, queue.length, activeSubagentCount);
  const occupancy = usage.data?.contextOccupancy;

  const openInspector = (section: InspectorSection = "tasks") => {
    setInspectorSection(section);
    setInspectorOpen(true);
  };

  return (
    <div className="flex h-full min-h-0 w-full overflow-hidden bg-stage">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-stage">
        <ChatHeader
          companionMode={companionMode}
          sseOpen={sseState === "open"}
          occupancy={occupancy}
          alertCount={summary.alertCount}
          activeCount={summary.activeCount}
          inspectorOpen={inspectorOpen}
          onOpenInspector={() => openInspector("tasks")}
          showSprite={isDesktop}
        />

        <div className="shrink-0 bg-shell">
          <NotificationPromptBanner className={chatColumnClass(inspectorOpen, "banner")} />
        </div>

        <main className="relative min-h-0 flex-1">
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
            onRetryMessage={(message) => void retry(message)}
            inspectorOpen={inspectorOpen}
          />
        </main>

        <SubagentPanel inspectorOpen={inspectorOpen} />

        <QueuePanel
          items={queue}
          activeStatus={activeStatus}
          promoting={promoting}
          onPromote={promote}
          onCancel={cancel}
          inspectorOpen={inspectorOpen}
        />

        <Composer
          onSend={send}
          onStop={() => void stop()}
          activeStatus={activeStatus}
          leftSlot={<ModelPicker placement="composer" />}
          inspectorOpen={inspectorOpen}
        />
      </div>

      <TaskInspector
        open={inspectorOpen}
        onClose={() => setInspectorOpen(false)}
        section={inspectorSection}
        onSectionChange={setInspectorSection}
        category={taskCategory}
        onCategoryChange={setTaskCategory}
        occupancy={occupancy}
        isDesktop={isDesktop}
      />
    </div>
  );
}
