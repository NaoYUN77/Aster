import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Context,
  type Message,
  type Model,
  type Usage,
} from "@earendil-works/pi-ai";
import type { Models, ModelsSimpleStreamOptions } from "@earendil-works/pi-ai/models";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { isSelectableModel } from "./model-policy.js";
import { isRecord } from "./records.js";

export const MODEL_UNAVAILABLE_MESSAGE = "模型暂时不可用";

export const MODEL_INCOMPATIBLE_MESSAGE = "所选模型不支持本次请求（例如包含图片），请先切换模型";

export type ModelRef = {
  readonly provider: string;
  readonly modelId: string;
};

export const MODEL_FAILOVER_DEFAULTS = {
  requestTimeoutMs: 90_000,
} as const;

export function modelLabel(model: Pick<Model<Api>, "provider" | "id">): string {
  return `${model.provider}/${model.id}`;
}

export function sameModel(model: Model<Api>, ref: ModelRef): boolean {
  return model.provider === ref.provider && model.id === ref.modelId;
}

export function sameModelInstance(left: Model<Api>, right: Model<Api>): boolean {
  return left.provider === right.provider && left.id === right.id;
}

export type ModelSwitchKind = "manual" | "auto";

export type ModelSelection = ModelRef & {
  readonly kind: ModelSwitchKind;
};

export type ModelSwitchState = {
  active(): ModelSelection | undefined;
  set(selection: ModelSelection): boolean;
  clear(): boolean;
};

const MODEL_SELECTION_VERSION = 1;

function parseSwitchState(raw: string, log: (line: string) => void): ModelSelection | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== MODEL_SELECTION_VERSION || !isRecord(parsed.model)) {
      throw new Error("unexpected shape");
    }
    const provider = parsed.model.provider;
    const modelId = parsed.model.modelId;
    if (typeof provider !== "string" || provider === "" || typeof modelId !== "string" || modelId === "") {
      throw new Error("unexpected shape");
    }
    const kind: ModelSwitchKind = parsed.kind === "manual" ? "manual" : "auto";
    return { provider, modelId, kind };
  } catch {
    log("Model failover: the stored model selection is unreadable; starting from the primary");
    return undefined;
  }
}

export function createModelSwitchStore(
  path: string,
  options: {
    log?: (line: string) => void;
    onChange?: (selection: ModelSelection | undefined) => void;
  } = {},
): ModelSwitchState {
  const log = options.log ?? ((line: string) => console.error(line));
  let cachedRaw: string | undefined;
  let cachedSelection: ModelSelection | undefined;
  let readFailureLogged = false;

  const active = (): ModelSelection | undefined => {
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        cachedRaw = undefined;
        cachedSelection = undefined;
        readFailureLogged = false;
        return undefined;
      }
      if (!readFailureLogged) {
        log(`Model failover: the stored model selection could not be read: ${error instanceof Error ? error.message : String(error)}`);
        readFailureLogged = true;
      }
      return cachedSelection;
    }
    readFailureLogged = false;
    if (raw === cachedRaw) return cachedSelection;
    cachedRaw = raw;
    cachedSelection = parseSwitchState(raw, log);
    return cachedSelection;
  };

  return {
    active,
    set(ref) {
      const selection: ModelSelection = { provider: ref.provider, modelId: ref.modelId, kind: ref.kind };
      try {
        mkdirSync(dirname(path), { recursive: true });
        const temporary = `${path}.${process.pid}.tmp`;
        const raw = `${JSON.stringify({ version: MODEL_SELECTION_VERSION, kind: selection.kind, model: { provider: selection.provider, modelId: selection.modelId } })}\n`;
        writeFileSync(temporary, raw, { mode: 0o600 });
        renameSync(temporary, path);
        cachedRaw = raw;
        cachedSelection = selection;
        options.onChange?.(selection);
        return true;
      } catch (error) {
        log(`Model failover: the model selection could not be saved: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    },
    clear() {
      const previous = cachedSelection;
      try {
        rmSync(path, { force: true });
      } catch (error) {
        log(`Model failover: the model selection could not be cleared: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
      cachedRaw = undefined;
      cachedSelection = undefined;
      if (previous !== undefined) options.onChange?.(undefined);
      return true;
    },
  };
}

const EMPTY_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : String(error);
}

function errorAssistant(model: Model<Api>, message: string, stopReason: "error" | "aborted" = "error"): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: EMPTY_USAGE,
    stopReason,
    errorMessage: message,
    timestamp: Date.now(),
  };
}

const CONTENT_POLICY = /content.?(?:filter|policy)|safety.?(?:system|filter)|moderation|flagged/i;
const QUOTA_OR_RATE_LIMIT = new RegExp(
  [
    "(?<![a-z0-9])(?:402|429)(?![a-z0-9])",
    "rate.?limit",
    "too many requests",
    "quota",
    "insufficient_quota",
    "out of budget",
    "billing",
    "available balance",
    "usage limit",
    "GoUsageLimitError",
    "FreeUsageLimitError",
    '"code"\\s*:\\s*"?1308(?![0-9])',
  ].join("|"),
  "i",
);
const MODEL_INACCESSIBLE = new RegExp(
  [
    "(?<![a-z0-9])(?:401|403|404|410)(?![a-z0-9])",
    "model.{0,24}(?:not found|not available|not supported|does not exist|no longer available)",
    "no such model",
    "unknown model",
    "invalid model",
    "model.{0,16}access",
    "invalid.{0,12}(?:api.?key|token)",
    "unauthori[sz]ed",
    "forbidden",
    "authentication",
    "permission denied",
    "access denied",
  ].join("|"),
  "i",
);
const INVALID_REQUEST = new RegExp(
  [
    "(?<![a-z0-9])(?:400|413|422)(?![a-z0-9])",
    "invalid.?(?:request|parameter|argument)",
    "bad request",
    "validation",
    "unsupported.?(?:parameter|value)",
    "max_tokens",
    "temperature",
    "tool_choice",
    "does not support",
    "not supported for",
  ].join("|"),
  "i",
);
const TRANSIENT = new RegExp(
  [
    "(?<![a-z0-9])(?:500|502|503|504|520|524|529)(?![a-z0-9])",
    "overloaded",
    "server.?busy",
    "high demand",
    "at capacity",
    "server.?error",
    "internal.?error",
    "service.?(?:is.?)?(?:temporarily.?)?unavailable",
    "timeout",
    "timed out",
    "ETIMEDOUT",
    "deadline exceeded",
    "network.?error",
    "connection.?(?:error|refused|lost|reset|closed)",
    "ECONN(?:REFUSED|RESET|ABORTED)",
    "ENOTFOUND",
    "EAI_AGAIN",
    "getaddrinfo",
    "socket hang up",
    "fetch failed",
    "other side closed",
    "upstream.?connect",
    "reset before headers",
    "stream.?(?:disconnected|interrupted|ended)",
    "ended without",
    "terminated",
  ].join("|"),
  "i",
);

export type ModelFailureVerdict =
  | { readonly action: "switch"; readonly reason: string }
  | { readonly action: "stop"; readonly reason: string };

export function classifyModelFailure(message: AssistantMessage, model: Model<Api>): ModelFailureVerdict {
  if (message.stopReason === "aborted") return { action: "stop", reason: "aborted" };
  const text = message.errorMessage?.trim() ?? "";
  if (text === "") return { action: "stop", reason: "unknown" };
  if (isContextOverflow(message, model.contextWindow)) return { action: "stop", reason: "context-overflow" };
  if (CONTENT_POLICY.test(text)) return { action: "stop", reason: "content-policy" };
  if (QUOTA_OR_RATE_LIMIT.test(text)) return { action: "switch", reason: "quota-or-rate-limit" };
  if (MODEL_INACCESSIBLE.test(text)) return { action: "switch", reason: "model-inaccessible" };
  if (INVALID_REQUEST.test(text)) return { action: "stop", reason: "invalid-request" };
  if (TRANSIENT.test(text)) return { action: "switch", reason: "transient" };
  return { action: "stop", reason: "unknown" };
}

function hasImageContent(context: Context): boolean {
  return context.messages.some((message) => {
    if (message.role === "system") return false;
    return Array.isArray(message.content) && message.content.some((block) => block.type === "image");
  });
}

export function contextForModel(context: Context, model: Model<Api>): Context {
  let changed = false;
  const messages = context.messages.map((message): Message => {
    if (message.role !== "assistant") return message;
    if (message.provider === model.provider && message.model === model.id) return message;
    const content: AssistantMessage["content"] = [];
    for (const block of message.content) {
      if (block.type === "thinking") {
        changed = true;
        continue;
      }
      if (block.type === "text" && block.textSignature !== undefined) {
        const { textSignature: _signature, ...rest } = block;
        content.push(rest);
        changed = true;
        continue;
      }
      if (block.type === "toolCall" && (block.thoughtSignature !== undefined || block.namespace !== undefined)) {
        const { thoughtSignature: _thought, namespace: _namespace, ...rest } = block;
        content.push(rest);
        changed = true;
        continue;
      }
      content.push(block);
    }
    return { ...message, content };
  });
  return changed ? { ...context, messages } : context;
}

function optionsForModel(
  options: ModelsSimpleStreamOptions | undefined,
  model: Model<Api>,
): ModelsSimpleStreamOptions | undefined {
  if (options === undefined) return undefined;
  let changed = false;
  const next: ModelsSimpleStreamOptions = { ...options };
  if (next.maxTokens !== undefined && next.maxTokens > model.maxTokens) {
    next.maxTokens = model.maxTokens;
    changed = true;
  }
  if (!model.reasoning && next.reasoning !== undefined) {
    delete next.reasoning;
    changed = true;
  }
  if (!model.reasoning && next.thinkingBudgets !== undefined) {
    delete next.thinkingBudgets;
    changed = true;
  }
  return changed ? next : options;
}

function safeDetail(text: string | undefined): string {
  if (text === undefined) return "";
  return text.replace(/Bearer\s+\S+/gi, "Bearer [redacted]").replace(/\s+/g, " ").trim().slice(0, 400);
}

export type ModelUsedEvent = {
  readonly requested: ModelRef & { readonly kind: "primary" | "manual" | "auto" };
  readonly actual: ModelRef;
  readonly kind: "primary" | "manual" | "auto";
  readonly degraded: boolean;
};

export type ModelFailoverOptions = {
  readonly log?: (line: string) => void;
  readonly state?: ModelSwitchState;
  readonly onModelUsed?: (event: ModelUsedEvent) => void;
  readonly extraSelectableProviders?: ReadonlySet<string>;
};

type AttemptFailure = {
  readonly message: AssistantMessage;
  readonly model: Model<Api>;
  readonly reason: string;
};

function unavailable(last: Model<Api>): AssistantMessage {
  return errorAssistant(last, MODEL_UNAVAILABLE_MESSAGE);
}

export function createModelFailover(
  models: Models,
  chain: readonly Model<Api>[],
  options: ModelFailoverOptions = {},
): Models {
  const log = options.log ?? ((line: string) => console.error(line));
  const state = options.state;
  if (chain.length < 2 && (options.extraSelectableProviders?.size ?? 0) === 0) return models;

  let localSelection: ModelSelection | undefined;
  const selection = (): ModelSelection | undefined => (state === undefined ? localSelection : state.active());
  const persistSelection = (ref: ModelSelection | undefined): void => {
    localSelection = ref;
    if (ref === undefined) state?.clear();
    else state?.set(ref);
  };

  const initial = selection();
  if (initial !== undefined) {
    const index = chain.findIndex((model) => sameModel(model, initial));
    if (index < 0) {
      const selected = initial.kind === "manual"
        ? models.getModel(initial.provider, initial.modelId)
        : undefined;
      if (selected !== undefined && isSelectableModel(selected, options.extraSelectableProviders)) {
        log(
          `Model failover: manual selection ${modelLabel(selected)} is active; `
          + "the default chain answers if it cannot take a request",
        );
      } else {
        log(
          `Model failover: the stored ${initial.kind} selection ${initial.provider}/${initial.modelId} `
          + "is not available; starting from the primary",
        );
        persistSelection(undefined);
      }
    } else if (index === 0) {
      persistSelection(undefined);
    } else {
      log(
        `Model failover: ${initial.kind === "manual" ? "manually selected" : "sticky"} `
        + `${modelLabel(chain[index]!)} is active; $model primary returns to the default chain`,
      );
    }
  }

  type AttemptPlan = { readonly models: readonly Model<Api>[]; readonly manualHead?: Model<Api> };

  const planFor = (requested: Model<Api>): AttemptPlan | undefined => {
    const requestedIndex = chain.findIndex(
      (model) => model.provider === requested.provider && model.id === requested.id,
    );
    if (requestedIndex < 0) return undefined;
    if (requestedIndex > 0) return { models: chain.slice(requestedIndex) };
    const selected = selection();
    if (selected === undefined) return { models: chain };
    const index = chain.findIndex((model) => sameModel(model, selected));
    if (index === 0) {
      persistSelection(undefined);
      return { models: chain };
    }
    if (index > 0) {
      return selected.kind === "manual"
        ? {
            models: [chain[index]!, ...chain.filter((model) => !sameModel(model, selected))],
            manualHead: chain[index]!,
          }
        : { models: chain.slice(index) };
    }
    const resolved = models.getModel(selected.provider, selected.modelId);
    if (resolved === undefined) {
      log(
        `Model failover: the stored selection ${selected.provider}/${selected.modelId} is not available; `
        + "starting from the primary",
      );
      persistSelection(undefined);
      return { models: chain };
    }
    if (selected.kind === "auto") {
      log(`Model failover: the stored fallback ${modelLabel(resolved)} is not in the chain; starting from the primary`);
      persistSelection(undefined);
      return { models: chain };
    }
    if (!isSelectableModel(resolved, options.extraSelectableProviders)) {
      log(`Model failover: the stored manual selection ${modelLabel(resolved)} is outside the switch scope; starting from the primary`);
      persistSelection(undefined);
      return { models: chain };
    }
    return {
      models: [resolved, ...chain.filter((model) => !sameModel(model, selected))],
      manualHead: resolved,
    };
  };

  const rememberSuccess = (model: Model<Api>, index: number): void => {
    if (index === 0) return;
    if (sameModelInstance(model, chain[0]!)) {
      if (selection() !== undefined) {
        persistSelection(undefined);
        log(`Model failover: answered by the primary ${modelLabel(model)}; the selection is cleared`);
      }
      return;
    }
    const selected = selection();
    if (selected !== undefined && sameModel(model, selected)) return;
    persistSelection({ provider: model.provider, modelId: model.id, kind: "auto" });
    log(`Model failover: session is now sticky on ${modelLabel(model)} until a manual switch back`);
  };

  const noteSkip = (model: Model<Api>, context: Context): boolean => {
    if (!hasImageContent(context) || model.input.includes("image")) return false;
    log(`Model failover: ${modelLabel(model)} skipped (context carries images and this model is text-only)`);
    return true;
  };

  const remember = (
    failures: AttemptFailure[],
    model: Model<Api>,
    message: AssistantMessage,
    verdict: ModelFailureVerdict,
    hasNext: boolean,
  ) => {
    failures.push({ message, model, reason: verdict.reason });
    const outcome = verdict.action === "stop" ? "not switching" : hasNext ? "trying the next model" : "no model left";
    log(
      `Model failover: ${modelLabel(model)} failed (${verdict.reason}); ${outcome}`
      + (message.errorMessage === undefined ? "" : `: ${safeDetail(message.errorMessage)}`),
    );
  };

  const giveUp = (model: Model<Api>): AssistantMessage => {
    log(`Model failover: every configured model failed; reporting ${MODEL_UNAVAILABLE_MESSAGE}`);
    return unavailable(model);
  };

  const reportUsed = (
    plan: AttemptPlan,
    requestedKind: "primary" | "manual" | "auto",
    actual: Model<Api>,
  ): void => {
    const callback = options.onModelUsed;
    if (callback === undefined) return;
    const requested = plan.manualHead ?? plan.models[0];
    if (requested === undefined) return;
    try {
      callback({
        requested: { provider: requested.provider, modelId: requested.id, kind: requestedKind },
        actual: { provider: actual.provider, modelId: actual.id },
        kind: requestedKind,
        degraded: plan.manualHead !== undefined && !sameModelInstance(actual, plan.manualHead),
      });
    } catch (error) {
      log(`Model failover: the model-used callback threw: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const streamSimple = (
    requested: Model<Api>,
    context: Context,
    streamOptions?: ModelsSimpleStreamOptions,
  ): AssistantMessageEventStream => {
    const plan = planFor(requested);
    if (plan === undefined) return models.streamSimple(requested, context, streamOptions);

    const attemptChain = plan.models;
    const manualHead = plan.manualHead;
    const requestedKind: "primary" | "manual" | "auto" = manualHead !== undefined
      ? "manual"
      : selection()?.kind ?? "primary";
    const output = createAssistantMessageEventStream();
    let lastModel = requested;
    void (async () => {
      const failures: AttemptFailure[] = [];
      for (let index = 0; index < attemptChain.length; index++) {
        const model = attemptChain[index]!;
        lastModel = model;
        if (streamOptions?.signal?.aborted) {
          const aborted = errorAssistant(model, "Request was aborted", "aborted");
          output.push({ type: "error", reason: "aborted", error: aborted });
          output.end(aborted);
          return;
        }
        if (index === 0 && manualHead !== undefined) {
          if (!model.input.includes("image") && hasImageContent(context)) {
            log(`Model failover: ${modelLabel(model)} is manually selected and text-only; refusing an image request`);
            const refusal = errorAssistant(model, MODEL_INCOMPATIBLE_MESSAGE);
            output.push({ type: "error", reason: "error", error: refusal });
            output.end(refusal);
            return;
          }
        } else if (noteSkip(model, context)) {
          continue;
        }
        const attemptContext = contextForModel(context, model);
        const attemptOptions = sameModelInstance(model, chain[0]!) ? streamOptions : optionsForModel(streamOptions, model);
        const failOut = (message: AssistantMessage, event: TerminalEvent): boolean => {
          const verdict = classifyModelFailure(message, model);
          remember(failures, model, message, verdict, index + 1 < attemptChain.length);
          if (verdict.action === "switch" && index + 1 < attemptChain.length) return true;
          if (verdict.action === "switch") {
            const failure = giveUp(model);
            output.push({ type: "error", reason: "error", error: failure });
            output.end(failure);
          } else {
            output.push(event);
            output.end(message);
          }
          return false;
        };
        let stream: AssistantMessageEventStream;
        try {
          stream = models.streamSimple(model, attemptContext, attemptOptions);
        } catch (error) {
          const thrown = errorAssistant(model, errorMessage(error));
          if (failOut(thrown, { type: "error", reason: "error", error: thrown })) continue;
          return;
        }
        const terminal = await terminalEvent(stream, model);
        if (terminal.type === "done") {
          rememberSuccess(model, index);
          reportUsed(plan, requestedKind, model);
          if (failures.length > 0) log(`Model failover: answered by ${modelLabel(model)}`);
          if (manualHead !== undefined && !sameModelInstance(model, manualHead)) {
            const note = `\n\n（${modelLabel(manualHead)} 不可用，本次由 ${modelLabel(model)} 回答）`;
            const message: AssistantMessage = {
              ...terminal.message,
              content: [...terminal.message.content, { type: "text", text: note }],
            };
            output.push({ ...terminal, message });
            output.end(message);
            return;
          }
          output.push(terminal);
          output.end(terminal.message);
          return;
        }
        if (terminal.reason === "aborted" || streamOptions?.signal?.aborted) {
          output.push(terminal);
          output.end(terminal.error);
          return;
        }
        if (failOut(terminal.error, terminal)) continue;
        return;
      }
      const failure = giveUp(lastModel);
      output.push({ type: "error", reason: "error", error: failure });
      output.end(failure);
    })().catch((error: unknown) => {
      const failure = errorAssistant(lastModel, errorMessage(error));
      output.push({ type: "error", reason: "error", error: failure });
      output.end(failure);
    });
    return output;
  };

  const completeSimple = async (
    requested: Model<Api>,
    context: Context,
    completeOptions?: ModelsSimpleStreamOptions,
  ): Promise<AssistantMessage> => {
    const plan = planFor(requested);
    if (plan === undefined) return models.completeSimple(requested, context, completeOptions);

    const attemptChain = plan.models;
    const manualHead = plan.manualHead;
    const requestedKind: "primary" | "manual" | "auto" = manualHead !== undefined
      ? "manual"
      : selection()?.kind ?? "primary";
    const failures: AttemptFailure[] = [];
    let lastModel = requested;
    for (let index = 0; index < attemptChain.length; index++) {
      const model = attemptChain[index]!;
      lastModel = model;
      if (completeOptions?.signal?.aborted) return errorAssistant(model, "Request was aborted", "aborted");
      if (index === 0 && manualHead !== undefined) {
        if (!model.input.includes("image") && hasImageContent(context)) {
          log(`Model failover: ${modelLabel(model)} is manually selected and text-only; refusing an image request`);
          return errorAssistant(model, MODEL_INCOMPATIBLE_MESSAGE);
        }
      } else if (noteSkip(model, context)) {
        continue;
      }
      const attemptContext = contextForModel(context, model);
      const attemptOptions = sameModelInstance(model, chain[0]!) ? completeOptions : optionsForModel(completeOptions, model);
      let message: AssistantMessage;
      try {
        message = await models.completeSimple(model, attemptContext, attemptOptions);
      } catch (error) {
        if (completeOptions?.signal?.aborted) throw error;
        message = errorAssistant(model, errorMessage(error));
        const verdict = classifyModelFailure(message, model);
        remember(failures, model, message, verdict, index + 1 < attemptChain.length);
        if (verdict.action === "switch" && index + 1 < attemptChain.length) continue;
        if (verdict.action === "switch") return giveUp(model);
        if (failures.length === 1) throw error;
        return message;
      }
      if (message.stopReason !== "error" && message.stopReason !== "aborted") {
        rememberSuccess(model, index);
        reportUsed(plan, requestedKind, model);
        if (failures.length > 0) log(`Model failover: answered by ${modelLabel(model)}`);
        return message;
      }
      if (message.stopReason === "aborted" || completeOptions?.signal?.aborted) return message;
      const verdict = classifyModelFailure(message, model);
      remember(failures, model, message, verdict, index + 1 < attemptChain.length);
      if (verdict.action === "switch" && index + 1 < attemptChain.length) continue;
      if (verdict.action === "switch") return giveUp(model);
      return message;
    }
    return giveUp(lastModel);
  };

  return new Proxy(models, {
    get(target, property, receiver) {
      if (property === "streamSimple") return streamSimple;
      if (property === "completeSimple") return completeSimple;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Models;
}

type TerminalEvent = Extract<AssistantMessageEvent, { type: "done" } | { type: "error" }>;

async function terminalEvent(
  stream: AssistantMessageEventStream,
  model: Model<Api>,
): Promise<TerminalEvent> {
  let terminal: TerminalEvent | undefined;
  for await (const event of stream) {
    if (event.type === "done" || event.type === "error") terminal = event;
  }
  if (terminal !== undefined) return terminal;
  return { type: "error", reason: "error", error: errorAssistant(model, "Model response ended without a terminal event") };
}
