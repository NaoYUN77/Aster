import type { Context } from "@earendil-works/chord/context";
import type { Conversation, ConversationView, LiveState } from "@earendil-works/pi-durable";
import type { EventHub } from "./events.js";

const LIVE_DOC_KIND = "pi.live";

export type LiveStreamToolSlot = {
  readonly callId: string;
  readonly name: string;
  readonly status: "pending" | "running" | "sleeping" | "waiting" | "done";
};

export type LiveStreamSnapshot = {
  readonly running: boolean;
  readonly text: string;
  readonly thinking: string;
  readonly model?: string;
  readonly tools: readonly LiveStreamToolSlot[];
  readonly compacting: boolean;
};

export type LiveStreamBridge = {
  current(): LiveStreamSnapshot;
  stop(): Promise<void>;
};

export function extractLiveStreamSnapshot(live: LiveState | undefined): LiveStreamSnapshot {
  if (live === undefined) {
    return {
      running: false,
      text: "",
      thinking: "",
      tools: [],
      compacting: false,
    };
  }

  let text = "";
  let thinking = "";
  const message = live.generation?.message;
  if (message !== undefined && Array.isArray(message.content)) {
    const textParts: string[] = [];
    const thinkingParts: string[] = [];
    for (const block of message.content) {
      if (block === null || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string") {
        textParts.push(block.text);
      } else if (block.type === "thinking" && typeof block.thinking === "string") {
        thinkingParts.push(block.thinking);
      }
    }
    text = textParts.join("");
    thinking = thinkingParts.join("");
  }

  const model = typeof message?.model === "string" && message.model.length > 0
    ? message.model
    : undefined;

  const tools: LiveStreamToolSlot[] = (live.tools ?? []).map((slot) => ({
    callId: slot.callId,
    name: slot.name,
    status: slot.status,
  }));

  return {
    running: live.run !== undefined,
    text,
    thinking,
    ...(model === undefined ? {} : { model }),
    tools,
    compacting: (live.compactions?.length ?? 0) > 0,
  };
}

function readLiveDoc(view: ConversationView): LiveState | undefined {
  const doc = view.docs[LIVE_DOC_KIND];
  return doc === undefined ? undefined : (doc as unknown as LiveState);
}

export async function attachLiveStreamBridge(
  conversation: Conversation,
  hub: EventHub,
  context: Context,
  log: (line: string) => void = () => {},
): Promise<LiveStreamBridge> {
  const watch = await conversation.watch(context, { min: 1, max: 2 });
  let latest = extractLiveStreamSnapshot(readLiveDoc(watch.value));
  let latestJson = JSON.stringify(latest);
  let stopped = false;

  watch.start(async (call) => {
    if (stopped) return;
    if (call.kind === "failed") {
      log(`Live stream watch failed: ${call.error instanceof Error ? call.error.message : String(call.error)}`);
      return;
    }
    const next = extractLiveStreamSnapshot(readLiveDoc(call.value));
    const nextJson = JSON.stringify(next);
    if (nextJson === latestJson) return;
    latest = next;
    latestJson = nextJson;
    hub.broadcast("live.stream", next);
  });

  return {
    current: () => latest,
    async stop() {
      if (stopped) return;
      stopped = true;
      await watch.stop().catch(() => {});
    },
  };
}
