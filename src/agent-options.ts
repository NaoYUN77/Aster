import type { Extension } from "@earendil-works/pi-durable";
import type { OpenAgentOptions } from "./agent.js";
import type { readConfig } from "./config.js";
import type { ReminderStore } from "./reminders.js";
import type { SkillIndex } from "./skills.js";

export type AgentHostComposition = {
  readonly reminderStore?: ReminderStore;
  readonly memoryFs?: OpenAgentOptions["memoryFs"];
  readonly extraExtensions?: readonly Extension[];
  readonly mcpServers?: OpenAgentOptions["mcpServers"];
  readonly skills?: SkillIndex;
};

type AgentRuntimeOptions = Pick<
  OpenAgentOptions,
  | "mcp"
  | "signal"
  | "toolAuthority"
  | "toolReviewLog"
  | "onModelUsed"
  | "onModelSelectionChanged"
  | "modelConfig"
  | "approvals"
  | "hub"
  | "enableSubagents"
  | "waitSources"
  | "subagentProvidedTools"
  | "subagentRunProviders"
  | "usageLedger"
  | "toolSpill"
  | "replyStyle"
  | "recentFeedback"
>;

export function buildAgentOptions(
  _config: ReturnType<typeof readConfig>,
  host: AgentHostComposition = {},
  runtime: AgentRuntimeOptions = {},
): OpenAgentOptions {
  const extensions = host.extraExtensions === undefined
    ? []
    : host.extraExtensions.filter((extension) => extension !== undefined);
  return {
    ...runtime,
    ...(host.reminderStore === undefined ? {} : { reminderStore: host.reminderStore }),
    ...(host.memoryFs === undefined ? {} : { memoryFs: host.memoryFs }),
    ...(extensions.length === 0 ? {} : { extraExtensions: extensions }),
    ...(host.mcpServers === undefined || host.mcpServers.length === 0 ? {} : { mcpServers: host.mcpServers }),
    ...(host.skills === undefined ? {} : { skills: host.skills }),
  };
}
