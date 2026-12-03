import { createHash } from "node:crypto";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { obj } from "@earendil-works/pi-schema";
import { createRegistry, defineExtension, defineTool, GenerationTask, hook, type Extension, type Registry, type ToolExecutionApi, type ToolExecutionResult, type ToolPark, type ToolRegistration } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { TOOL_SEARCH_TOOL_NAME } from "@earendil-works/pi-durable/tool-search";
import type { ArtifactStore } from "./runtime/oneshot/index.js";
import { beginToolExecution, recordGeneration, recordRegistryDecision, type TraceFields } from "./trace.js";

export const currentTime = defineTool({
  name: "current_time",
  description: "Return the current time as an ISO 8601 UTC timestamp.",
  parameters: obj({}),
  replay: "safe",
  execute: async () => ({
    output: [{ type: "text", text: new Date().toISOString() }],
  }),
});

export const personalTools = defineExtension({
  name: "personal-tools",
  tools: [currentTime],
});

export type ToolSource =
  | { readonly kind: "builtin"; readonly extension: string }
  | { readonly kind: "mcp"; readonly server: string }
  | { readonly kind: "plugin"; readonly plugin: string };

/** Host metadata; never part of the model's tool parameters or declaration. */
export type ToolGovernance = {
  readonly source: ToolSource;
  readonly trust: "trusted" | "untrusted";
  readonly authz: "read" | "write";
  /** Canonical approved GitHub baseline fingerprint, including its approval version. */
};

export type GovernedTool = ToolRegistration & { readonly governance?: ToolGovernance };

export type ToolAvailability = "available" | "unavailable";

export type ToolRecord = ToolGovernance & {
  readonly name: string;
  readonly tier: 1 | 2;
  readonly replay: "safe" | "unsafe";
  readonly schemaHash: string;
  readonly state: ToolAvailability | "disabled";
};

/** Fixed by the host for one agent instance, including its recovered and nested calls. */
export type ToolAuthority = "owner" | "restricted";
export type ToolApprovalHook = (input: {
  readonly tool: string;
  readonly args: unknown;
  readonly record: ToolRecord;
  readonly conversationId: string;
  readonly taskId: string;
  readonly callId?: string;
  readonly signal?: AbortSignal;
}) => Promise<
  | { readonly allowed: true; readonly approvalId?: string }
  | { readonly allowed: false; readonly reason: string; readonly approvalId?: string }
>;
export type ToolRegistryOptions = {
  readonly authority?: ToolAuthority;
  readonly log?: (line: string) => void;
  /** Optional runtime human-in-the-loop approval hook for sensitive operations (ADR-0006). */
  readonly approvals?: ToolApprovalHook;
  /** Optional lifecycle observer for tracking active tool execution (e.g. sub-agent status UI). */
  readonly onToolLifecycle?: (event: { readonly phase: "start" | "end"; readonly tool: string }) => void;
  /** Optional deduped observer fired once per terminal LLM response (e.g. ADR-0007 usage ledger). */
  readonly onGeneration?: (message: AssistantMessage, api: { readonly conversationId: string; readonly taskId: string }) => void;
  /** Optional oversized-output interceptor; absent disables spilling entirely. */
  readonly spill?: ToolOutputSpill;
};

export interface ToolRegistry extends Registry {
  /** Immutable registration metadata. Unknown/uninstalled names return undefined. */
  lookup(name: string): ToolRecord | undefined;
  records(): readonly ToolRecord[];
  setMcpAvailability(server: string, state: ToolAvailability): void;
  /** Host-only switch; disabling does not remove declarations or alter replay policy. */
  setDisabled(name: string, disabled: boolean): void;
}

const READ_TOOLS = new Set(["read", "current_time", "working_read", "tool_search", "reminder_list"]);

/**
 * Whether a tool is read-only for sub-agent pool filtering: explicit governance metadata wins,
 * host tools without governance fall back to the same name table registration() uses, so the
 * filtered pool and the enforced registry can never disagree.
 */
export function toolIsReadOnly(tool: ToolRegistration & { readonly governance?: ToolGovernance }): boolean {
  if (tool.governance !== undefined) return tool.governance.authz === "read";
  return READ_TOOLS.has(tool.name);
}

/**
 * Oversized tool-output interceptor. When the combined text of a result exceeds
 * `maxInlineChars`, the whole output is persisted under `<runs>/<runId>/artifacts/` and the
 * model receives a bounded preview plus the artifact pointer — it can page through the file
 * with `read`/`offset`/`limit` instead of paying for the full body every turn. Results at or
 * below the threshold pass through byte-identically, and `exempt` lets the host keep `read`
 * calls on artifact paths from spilling into a second artifact (no truncation recursion).
 */
export type ToolOutputSpill = {
  /** Run id that owns the spilled artifacts (the main agent uses a fixed id). */
  readonly runId: string;
  /** Combined text bytes at or below this stay inline. */
  readonly maxInlineChars: number;
  /** Preview length returned to the model once spilled. */
  readonly previewChars: number;
  readonly store: ArtifactStore;
  /** True when this call's result must never spill (e.g. `read` on an artifact path). */
  readonly exempt?: (tool: string, args: unknown) => boolean;
};

type ToolOutputItem = { readonly type?: unknown; readonly text?: unknown };

function isTextItem(item: unknown): item is { readonly type: "text"; readonly text: string } {
  return item !== null && typeof item === "object"
    && (item as ToolOutputItem).type === "text"
    && typeof (item as ToolOutputItem).text === "string";
}

/** Spill-aware result mapping; a store failure degrades to the original result, never a new error. */
export function applyToolOutputSpill(
  spill: ToolOutputSpill | undefined,
  tool: string,
  args: unknown,
  result: ToolExecutionResult | ToolPark,
): ToolExecutionResult | ToolPark {
  if (spill === undefined || result.isError === true || result.kind !== undefined) return result;
  if (spill.exempt?.(tool, args) === true) return result;
  const output = result.output;
  if (!Array.isArray(output)) return result;
  let totalChars = 0;
  for (const item of output) {
    if (isTextItem(item)) totalChars += item.text.length;
  }
  if (totalChars <= spill.maxInlineChars) return result;
  const combined = output.filter(isTextItem).map((item) => item.text).join("\n");
  try {
    const spilled = spill.store.spillOversizedToolOutput(spill.runId, tool, combined, {
      maxInlineChars: spill.maxInlineChars,
      previewChars: spill.previewChars,
    });
    if (!spilled.spilled) return result;
    const notice = [
      `[Large ${tool} output stored as artifact ${spilled.pointer.relativePath}`,
      `(${spilled.totalChars} chars, ${spilled.totalLines} lines). Preview below —`,
      `page through the artifact file with the read tool's offset/limit for the rest.]`,
      spilled.preview,
    ].join("\n");
    return {
      ...result,
      output: [{ type: "text", text: notice }, ...output.filter((item) => !isTextItem(item))],
      diagnostics: [
        ...(result.diagnostics ?? []),
        {
          severity: "info" as const,
          code: "TOOL_OUTPUT_SPILLED",
          message: `${tool} output (${spilled.totalChars} chars) spilled to ${spilled.pointer.relativePath}`,
        },
      ],
    };
  } catch {
    return result;
  }
}

/** Where a tool's implementation came from, as one trace label. */
function sourceLabel(source: ToolSource): string {
  switch (source.kind) {
    case "mcp": return `mcp:${source.server}`;
    case "plugin": return `plugin:${source.plugin}`;
    default: return `builtin:${source.extension}`;
  }
}

/**
 * Arguments are described, never attached. Argument names and the serialized size of the whole call
 * make an oversized or unexpected argument visible in the trace without putting a value, a command
 * or a file body into Langfuse.
 */
function argumentSummary(args: unknown): { names: string[]; bytes: number } {
  const names = args !== null && typeof args === "object" && !Array.isArray(args) ? Object.keys(args) : [];
  return { names, bytes: jsonBytes(args ?? null) };
}

function jsonBytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return 0;
  }
}

/** A host error code, from the review details or a provider-shaped `error.code`; never its message. */
function errorCodeOf(value: unknown): string | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const code = (value as { code?: unknown }).code;
  if (typeof code === "string") return code;
  return errorCodeOf((value as { error?: unknown }).error);
}

/** Result boundary only: sizes, item counts and host error codes; the result text stays local. */
function executionResultFields(result: ToolExecutionResult): TraceFields {
  const code = errorCodeOf(result.details) ?? errorCodeOf(result.structuredOutput);
  return {
    ...(code === undefined ? {} : { errorCode: code }),
    resultBytes: jsonBytes(result.output ?? []),
    outputItems: result.output?.length ?? 0,
    diagnostics: result.diagnostics?.length ?? 0,
  };
}

function registration(extension: Extension, tool: GovernedTool): ToolRecord {
  const governance = tool.governance ?? {
    source: { kind: "builtin" as const, extension: extension.name },
    trust: "trusted" as const,
    authz: READ_TOOLS.has(tool.name) ? "read" as const : "write" as const,
  };
  // Object key order is not a schema change; array order is retained. Schema marker symbols are
  // deliberately excluded, just as they are from the JSON schema sent to the provider.
  const schema = JSON.stringify(tool.parameters, (_key, value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
  });
  return Object.freeze({
    name: tool.name,
    source: Object.freeze({ ...governance.source }),
    tier: tool.deferred ? 2 : 1,
    trust: governance.trust,
    replay: tool.replay ?? "unsafe",
    authz: governance.authz,
    schemaHash: createHash("sha256").update(schema).digest("hex"),
    state: "available",
  });
}

function exposesToModel(tool: ToolRegistration): boolean {
  return tool.callers === undefined || tool.callers.includes("model");
}

export function createToolRegistry(
  extensions: readonly Extension[] = [CodingTools, personalTools],
  options: ToolRegistryOptions = {},
): ToolRegistry {
  const registry = createRegistry();
  const authority = options.authority ?? "owner";
  const log = options.log ?? console.error;
  let records = new Map<string, ToolRecord>();
  let registrations = new Map<string, object>();
  // Whether the model surface currently declares the tool; a hidden tool stays registered for scripts.
  let modelCallable = new Map<string, boolean>();
  const availability = new Map<string, ToolAvailability>();
  const disabled = new Set<string>();
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of [...listeners]) listener(); };
  type CallIdentity = Pick<ToolExecutionApi, "conversationId" | "taskId" | "callId">;
  function audit(name: string, call: CallIdentity, code: string, record?: ToolRecord) {
    log(JSON.stringify({ event: "tool_review", ...call, tool: name.slice(0, 128), authority,
      authz: record?.authz, state: record?.state, decision: code === "TOOL_ALLOWED" ? "allow" : "deny", code }));
    recordRegistryDecision({
      tool: name,
      decision: code === "TOOL_ALLOWED" ? "allow" : "deny",
      code,
      authority,
      conversationId: call.conversationId,
      taskId: call.taskId,
      ...(record?.authz === undefined ? {} : { authz: record.authz }),
      ...(record?.state === undefined ? {} : { state: record.state }),
    });
  }
  function review(name: string, call: CallIdentity, registration?: object): ToolExecutionResult | undefined {
    const record = records.get(name);
    let code: string;
    let message: string;
    if (record === undefined) {
      code = "TOOL_NOT_FOUND";
      message = `Tool ${name} is not registered. Use an exact registered name from tool_search.`;
    } else if (registration !== undefined && registrations.get(name) !== registration) {
      code = "TOOL_REGISTRATION_CHANGED";
      message = `Tool ${name} changed after this call was admitted; the old implementation was not executed. Retry the request.`;
    } else if (record.state === "disabled") {
      code = "TOOL_DISABLED";
      message = `Tool ${name} is disabled; this call was not sent. Ask the owner to enable it.`;
    } else if (record.state === "unavailable") {
      code = "TOOL_UNAVAILABLE";
      const source = record.source.kind === "mcp" ? `MCP server ${record.source.server}` : `Tool ${name}`;
      message = `${source} is unavailable; this call was not sent. Restore the service and restart to reconnect.`;
    } else if (authority !== "owner" && record.authz !== "read") {
      code = "TOOL_AUTHZ_DENIED";
      message = `Tool ${name} requires ${record.authz} authority; this restricted agent permits read tools only. Ask the owner to perform this action.`;
    } else {
      audit(name, call, "TOOL_ALLOWED", record);
      return undefined;
    }
    audit(name, call, code, record);
    return {
      isError: true,
      output: [{ type: "text", text: message }],
      details: { code, ...(record?.source.kind === "mcp" ? { server: record.source.server } : {}), tool: name },
      diagnostics: [{ severity: "error", code, message }],
    };
  }
  // Unknown model calls never get a ToolTask in 1.3.0. Put the observer on every selectable
  // extension so an explicit extension list cannot accidentally remove the host review boundary.
  // The same response runs through each selected extension, so observe its object only once.
  const observed = new WeakSet<object>();
  const observer = hook(GenerationTask, {
    afterResponse(message, api) {
      if (observed.has(message)) return;
      observed.add(message);
      // One LLM generation per terminal provider message, attached to the active agent request.
      recordGeneration(message, api);
      if (options.onGeneration !== undefined) {
        try {
          options.onGeneration(message, { conversationId: String(api.conversationId), taskId: String(api.taskId) });
        } catch (error) {
          log(`Generation usage observer failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (message.stopReason !== "toolUse") return;
      for (const call of message.content) {
        if (call.type !== "toolCall") continue;
        const identity = { conversationId: api.conversationId, taskId: api.taskId, callId: call.id };
        if (!records.has(call.name)) review(call.name, identity);
        else if (modelCallable.get(call.name) === false) {
          // Registered but not declared to the model: leave the result to the base's
          // `tool_unavailable` settlement and record why the call could not run.
          audit(call.name, identity, "TOOL_NOT_EXPOSED", records.get(call.name));
        }
      }
    },
  });
  function executionTool(tool: GovernedTool, registration: object): ToolRegistration {
    return {
      ...tool,
      execute: async (args, api, context) => {
        context.abortSignal?.throwIfAborted();
        const identity = { conversationId: api.conversationId, taskId: api.taskId, callId: api.callId };
        const rejected = review(tool.name, identity, registration);
        if (rejected !== undefined) return rejected;
        const delegated: ToolExecutionApi = {
          ...api,
          executeTool: ((name, args, context, options) => {
            // Native resolution rejects missing nested names before hooks or an executor can run.
            if (!records.has(name)) review(name, { conversationId: api.conversationId, taskId: api.taskId, callId: api.callId });
            return api.executeTool(name, args, context, options as never);
          }) as ToolExecutionApi["executeTool"],
          ...(tool.name === TOOL_SEARCH_TOOL_NAME ? {
            agent: async (context: Parameters<ToolExecutionApi["agent"]>[0]) => {
              const agent = await api.agent(context);
              return { ...agent, deferred: agent.deferred.filter(({ name }) => records.get(name)?.state === "available") };
            },
          } : {}),
        };
        // review() proved the record exists and is available; only a rejected call skips execution.
        const record = records.get(tool.name)!;
        if (options.approvals !== undefined) {
          const decision = await options.approvals({
            tool: tool.name,
            args,
            record,
            conversationId: String(api.conversationId),
            taskId: String(api.taskId),
            ...(api.callId === undefined ? {} : { callId: api.callId }),
            ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
          });
          if (!decision.allowed) {
            audit(tool.name, identity, "TOOL_APPROVAL_DENIED", record);
            return {
              isError: true,
              output: [{ type: "text", text: decision.reason }],
              details: {
                code: "TOOL_APPROVAL_DENIED",
                tool: tool.name,
                ...(decision.approvalId === undefined ? {} : { approvalId: decision.approvalId }),
              },
              diagnostics: [{ severity: "error", code: "TOOL_APPROVAL_DENIED", message: decision.reason }],
            };
          }
        }
        const summary = argumentSummary(args);
        const execution = beginToolExecution({
          tool: tool.name,
          source: sourceLabel(record.source),
          trust: record.trust,
          authz: record.authz,
          replay: record.replay,
          tier: record.tier,
          argNames: summary.names,
          argsBytes: summary.bytes,
          conversationId: api.conversationId,
          taskId: api.taskId,
          ...(api.callId === undefined ? {} : { callId: api.callId }),
        });
        if (execution === undefined) {
          options.onToolLifecycle?.({ phase: "start", tool: tool.name });
          try {
            return applyToolOutputSpill(options.spill, tool.name, args, await tool.execute(args, delegated, context));
          } finally {
            options.onToolLifecycle?.({ phase: "end", tool: tool.name });
          }
        }
        options.onToolLifecycle?.({ phase: "start", tool: tool.name });
        try {
          const result = await tool.execute(args, delegated, context);
          if (result.kind !== undefined) {
            execution.end("ok", { parked: result.kind });
          } else {
            execution.end(result.isError === true ? "error" : "ok", executionResultFields(result));
          }
          return applyToolOutputSpill(options.spill, tool.name, args, result);
        } catch (error) {
          // A thrown executor is an unknown result for the caller; the trace still records that the
          // tool ran and failed, and the caller's own error handling decides what the model sees.
          execution.end(context.abortSignal?.aborted === true ? "aborted" : "error", { errorCode: "TOOL_EXECUTION_FAILED" });
          throw error;
        } finally {
          options.onToolLifecycle?.({ phase: "end", tool: tool.name });
        }
      },
    };
  }
  const result: ToolRegistry = {
    snapshot: () => registry.snapshot(),
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    install(extension) {
      if (extension.wraps?.some((wrap) => wrap.kind === "tool")) {
        throw new Error(`Tool wrappers are not supported by the governed registry: ${extension.name}`);
      }
      const next = new Map<string, ToolRecord>();
      const nextRegistrations = new Map<string, object>();
      const nextModelCallable = new Map<string, boolean>();
      for (const installed of registry.snapshot().installed()) {
        if (installed.name === extension.name) continue;
        for (const tool of installed.tools ?? []) {
          next.set(tool.name, records.get(tool.name)!);
          nextRegistrations.set(tool.name, registrations.get(tool.name)!);
          nextModelCallable.set(tool.name, modelCallable.get(tool.name) ?? exposesToModel(tool));
        }
      }
      const installedTools: ToolRegistration[] = [];
      for (const tool of extension.tools ?? []) {
        // pi-durable permits shadowing across extensions; this application requires unique names.
        if (next.has(tool.name)) throw new Error(`Duplicate tool name: ${tool.name}`);
        const record = registration(extension, tool);
        const state = disabled.has(tool.name) ? "disabled"
          : record.source.kind === "mcp" ? availability.get(record.source.server) ?? "available" : "available";
        next.set(tool.name, state === record.state ? record : Object.freeze({ ...record, state }));
        const identity = {};
        nextRegistrations.set(tool.name, identity);
        nextModelCallable.set(tool.name, exposesToModel(tool));
        installedTools.push(executionTool(tool, identity));
      }
      registry.install({ ...extension, tools: installedTools, hooks: [...extension.hooks ?? [], observer] });
      records = next;
      registrations = nextRegistrations;
      modelCallable = nextModelCallable;
      notify();
    },
    uninstall(extension) {
      if (registry.snapshot().extension(extension.name) === undefined) return;
      const removed = registry.snapshot().extension(extension.name)!;
      registry.uninstall(extension);
      for (const tool of removed.tools ?? []) {
        records.delete(tool.name);
        registrations.delete(tool.name);
        modelCallable.delete(tool.name);
      }
      notify();
    },
    setMcpAvailability(server, state) {
      availability.set(server, state);
      let changed = false;
      for (const [name, record] of records) {
        if (record.source.kind !== "mcp" || record.source.server !== server || disabled.has(name) || record.state === state) continue;
        records.set(name, Object.freeze({ ...record, state }));
        changed = true;
      }
      if (changed) notify();
    },
    setDisabled(name, value) {
      const record = records.get(name);
      if (record === undefined) throw new Error(`Tool ${name} is not registered`);
      if (value) disabled.add(name);
      else disabled.delete(name);
      const state = value ? "disabled"
        : record.source.kind === "mcp" ? availability.get(record.source.server) ?? "available" : "available";
      if (record.state === state) return;
      records.set(name, Object.freeze({ ...record, state }));
      notify();
    },
    lookup: (name) => records.get(name),
    records: () => Object.freeze(registry.snapshot().tools().map(({ tool }) => records.get(tool.name)!)),
  };
  const extensionNames = new Set<string>();
  for (const extension of extensions) {
    if (extensionNames.has(extension.name)) throw new Error(`Duplicate extension name: ${extension.name}`);
    extensionNames.add(extension.name);
    result.install(extension);
  }
  return result;
}
