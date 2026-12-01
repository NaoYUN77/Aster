import { describe, expect, it } from "vitest";
import type { AutomationsResponse, WatcherItem } from "@/api/automations";
import { attentionHeadline } from "./attention";
import { summarizeAutomations } from "./use-automations";

function watcher(partial: Partial<WatcherItem> & Pick<WatcherItem, "kind" | "target" | "label">): WatcherItem {
  return {
    id: 1,
    chatId: "c",
    threadTs: null,
    status: "active",
    maxEventsPerHour: 10,
    deliveryMode: "triage",
    triagePrompt: null,
    createdAt: "",
    stoppedAt: null,
    source: {
      id: 1,
      watcherId: 1,
      kind: partial.kind,
      location: partial.target,
      mode: "poll",
      status: "error",
      intervalSec: 600,
      nextCheckAt: null,
      reconcileAt: null,
      failures: 2,
      lastError: "WATCH_RATE_LIMITED",
      lastCheckAt: null,
    },
    ...partial,
  };
}

describe("attentionHeadline", () => {
  it("prefers an unhealthy X watcher handle", () => {
    const data = {
      routines: { enabled: true, paused: false, items: [] },
      watchers: {
        enabled: true,
        quietHours: "23:00-08:00",
        digestTime: "08:30",
        timezone: "Asia/Shanghai",
        items: [
          watcher({ kind: "x", target: "https://x.com/karpathy", label: "X · @karpathy" }),
        ],
        digest: { items: [] },
      },
      reminders: { enabled: true, items: [] },
    } as AutomationsResponse;
    const summary = summarizeAutomations(data);
    expect(attentionHeadline(data, summary)?.label).toBe("1 项需关注 · X · @karpathy");
  });
});
