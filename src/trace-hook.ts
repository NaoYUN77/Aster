import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationId, HookApi, TaskId } from "@earendil-works/pi-durable";
import type { SpanContext } from "@opentelemetry/api";

export type TraceFields = Readonly<Record<string, string | number | boolean | undefined>>;
export type TraceOutcome = "ok" | "error" | "aborted" | "unknown" | "halted";
export type TraceSpanKind = "span" | "tool" | "agent";

export type ToolExecutionMeta = {
  readonly tool: string;
  readonly source: string;
  readonly trust: string;
  readonly authz: string;
  readonly replay: string;
  readonly tier: number;
  readonly argNames: readonly string[];
  readonly argsBytes: number;
  readonly conversationId: ConversationId;
  readonly taskId: TaskId;
  readonly callId?: string;
};

export interface TraceSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly spanContext: SpanContext;
  readonly haltedCode: string | undefined;
  markHalted(code: string): void;
  event(name: string, fields?: TraceFields): void;
  end(outcome: TraceOutcome, fields?: TraceFields): void;
}

export interface TraceRuntimeApi {
  beginRequest(options: {
    readonly conversationId: string | number;
    readonly requestId?: string;
    readonly fields?: TraceFields;
  }): TraceSpan | undefined;
  requestFor(conversationId: ConversationId): TraceSpan | undefined;
  recordGeneration(message: AssistantMessage, api: Pick<HookApi, "conversationId" | "taskId">): void;
  beginToolExecution(meta: ToolExecutionMeta): TraceSpan | undefined;
  recordLoopGuard(
    call: {
      readonly conversationId: ConversationId;
      readonly taskId: TaskId;
      readonly callId?: string;
      readonly tool: string;
      readonly count: number;
      readonly reason?: string;
    },
    code: "LOOP_GUARD_WARNING" | "LOOP_GUARD_HALT",
  ): void;
  close(): Promise<void>;
}

let activeRuntime: TraceRuntimeApi | undefined;

export function setActiveTraceRuntime(runtime: TraceRuntimeApi | undefined): void {
  activeRuntime = runtime;
}

export function beginRequest(options: {
  readonly conversationId: string | number;
  readonly requestId?: string;
  readonly fields?: TraceFields;
}): TraceSpan | undefined {
  return activeRuntime?.beginRequest(options);
}

export function recordGeneration(
  message: AssistantMessage,
  api: Pick<HookApi, "conversationId" | "taskId">,
): void {
  activeRuntime?.recordGeneration(message, api);
}

export function recordRegistryDecision(
  fields: {
    tool: string;
    decision: "allow" | "deny";
    code: string;
    authz?: string;
    state?: string;
    authority: string;
    conversationId: ConversationId;
    taskId: TaskId;
  },
): void {
  const span = activeRuntime?.requestFor(fields.conversationId);
  if (span === undefined) return;
  span.event("registry.decision", {
    tool: fields.tool.slice(0, 128),
    decision: fields.decision,
    code: fields.code,
    authz: fields.authz,
    state: fields.state,
    authority: fields.authority,
  });
}

export function recordLoopGuard(
  call: {
    readonly conversationId: ConversationId;
    readonly taskId: TaskId;
    readonly callId?: string;
    readonly tool: string;
    readonly count: number;
    readonly reason?: string;
  },
  code: "LOOP_GUARD_WARNING" | "LOOP_GUARD_HALT",
): void {
  activeRuntime?.recordLoopGuard(call, code);
}

export function beginToolExecution(meta: ToolExecutionMeta): TraceSpan | undefined {
  return activeRuntime?.beginToolExecution(meta);
}
