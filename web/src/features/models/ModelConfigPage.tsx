import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  Plug,
  Plus,
  Power,
  RefreshCw,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { toApiError } from "@/api/errors";
import {
  providerErrorText,
  type ConfiguredModel,
  type DynamicModelEntry,
  type ProviderAuthInput,
  type ProviderRecordView,
  type ProviderTestResult,
  type SupportedApi,
} from "@/api/providers";
import { cn } from "@/lib/utils";
import { RoleRoutingPanel, type DraftEndpointPool } from "./RoleRoutingPanel";
import {
  useCreateProvider,
  useDeleteProvider,
  useProviders,
  useProviderTest,
  useUpdateProvider,
} from "./use-providers";

/* ------------------------------------------------------------------ */
/* 四种标准协议槽位（协议优先，无冗余厂商前缀）                             */
/* ------------------------------------------------------------------ */

export type ProtocolSlot = {
  readonly api: SupportedApi;
  readonly slotId: string;
  readonly label: string;
  readonly placeholderUrl: string;
};

export const PROTOCOL_SLOTS: readonly ProtocolSlot[] = [
  {
    api: "openai-completions",
    slotId: "endpoint-completions",
    label: "Completions",
    placeholderUrl: "https://api.openai.com/v1",
  },
  {
    api: "openai-responses",
    slotId: "endpoint-responses",
    label: "Responses API",
    placeholderUrl: "https://api.openai.com/v1",
  },
  {
    api: "anthropic-messages",
    slotId: "endpoint-anthropic",
    label: "Anthropic",
    placeholderUrl: "https://api.anthropic.com/v1",
  },
  {
    api: "google-generative-ai",
    slotId: "endpoint-gemini",
    label: "Gemini",
    placeholderUrl: "https://generativelanguage.googleapis.com/v1beta",
  },
];

export const PROTOCOL_LABEL: Record<SupportedApi, string> = {
  "openai-completions": "Completions",
  "openai-responses": "Responses API",
  "anthropic-messages": "Anthropic",
  "google-generative-ai": "Gemini",
};

const MODEL_CAPSULE_PREVIEW_LIMIT = 12;
const AUTO_PROBE_DEBOUNCE_MS = 550;
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const DEFAULT_MANUAL_CONTEXT_WINDOW = 128_000;
const DEFAULT_MANUAL_MAX_TOKENS = 8_192;

const inputClass =
  "h-9 w-full min-w-0 rounded-xl border border-border bg-shell px-3 text-xs text-foreground placeholder:text-text-muted/70 outline-none transition-colors focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 disabled:opacity-50";

export function isValidEndpointUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === "" || /\s/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname !== "";
  } catch {
    return false;
  }
}

/** 优先命中标准协议槽位 ID，向后兼容已有动态厂商（按 defaultApi 匹配）。 */
export function findProviderForProtocol(
  providers: readonly ProviderRecordView[],
  api: SupportedApi,
): ProviderRecordView | undefined {
  const slot = PROTOCOL_SLOTS.find((item) => item.api === api);
  const dynamic = providers.filter((provider) => provider.source === "dynamic");
  if (slot) {
    const exact = dynamic.find((provider) => provider.id === slot.slotId);
    if (exact) return exact;
  }
  return dynamic.find((provider) => provider.defaultApi === api);
}

function providerHealthy(provider: ProviderRecordView | undefined): boolean {
  if (!provider || !provider.enabled) return false;
  if (provider.auth.type === "api_key" && !provider.auth.hasCredential) return false;
  return true;
}

function dynamicEntryToConfigured(entry: DynamicModelEntry): ConfiguredModel {
  return {
    id: entry.id,
    ...(entry.name ? { name: entry.name } : {}),
    api: entry.api,
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxTokens,
    ...(entry.reasoning !== undefined ? { reasoning: entry.reasoning } : {}),
    ...(entry.input !== undefined ? { input: [...entry.input] } : {}),
    origin: "catalog",
  };
}

/** 合并自动识别模型与手动补充模型（手动条目不丢，重复 ID 去重）。 */
export function mergeProtocolModels(
  discovered: readonly ConfiguredModel[],
  manual: readonly ConfiguredModel[],
): ConfiguredModel[] {
  const seen = new Set<string>();
  const merged: ConfiguredModel[] = [];
  for (const model of discovered) {
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    merged.push(model);
  }
  for (const model of manual) {
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    merged.push(model);
  }
  return merged;
}

type ProtocolDraft = {
  baseUrl: string;
  apiKey: string;
  clearStoredKey: boolean;
  discoveredModels: ConfiguredModel[];
  manualModels: ConfiguredModel[];
  probeStatus: "idle" | "probing" | "success" | "error";
  probeResult: ProviderTestResult | null;
  probeError: string | null;
  /** 用户是否主动改动过当前草稿。 */
  dirty: boolean;
  /** 最近一次同步的服务端快照时间，避免后台刷新覆盖未保存编辑。 */
  syncedUpdatedAt: string | null;
};

function draftFromSaved(provider: ProviderRecordView | undefined): ProtocolDraft {
  if (!provider) {
    return {
      baseUrl: "",
      apiKey: "",
      clearStoredKey: false,
      discoveredModels: [],
      manualModels: [],
      probeStatus: "idle",
      probeResult: null,
      probeError: null,
      dirty: false,
      syncedUpdatedAt: null,
    };
  }
  return {
    baseUrl: provider.baseUrl,
    apiKey: "",
    clearStoredKey: false,
    discoveredModels: provider.models.filter((model) => model.origin !== "manual"),
    manualModels: provider.models.filter((model) => model.origin === "manual"),
    probeStatus: "idle",
    probeResult: null,
    probeError: null,
    dirty: false,
    syncedUpdatedAt: provider.updatedAt,
  };
}

function createInitialDrafts(
  providers: readonly ProviderRecordView[],
): Record<SupportedApi, ProtocolDraft> {
  return {
    "openai-completions": draftFromSaved(findProviderForProtocol(providers, "openai-completions")),
    "openai-responses": draftFromSaved(findProviderForProtocol(providers, "openai-responses")),
    "anthropic-messages": draftFromSaved(findProviderForProtocol(providers, "anthropic-messages")),
    "google-generative-ai": draftFromSaved(findProviderForProtocol(providers, "google-generative-ai")),
  };
}

export function ModelConfigPage() {
  const providersQuery = useProviders();
  const createMutation = useCreateProvider();
  const updateMutation = useUpdateProvider();
  const deleteMutation = useDeleteProvider();
  const testMutation = useProviderTest();

  const providers = providersQuery.data?.items ?? [];
  const envProviders = useMemo(
    () => providers.filter((provider) => provider.source === "env"),
    [providers],
  );

  const [activeApi, setActiveApi] = useState<SupportedApi>("openai-completions");
  const [initializedTab, setInitializedTab] = useState(false);
  const [drafts, setDrafts] = useState<Record<SupportedApi, ProtocolDraft>>(() =>
    createInitialDrafts(providers),
  );
  const [showKey, setShowKey] = useState(false);
  const [manualInput, setManualInput] = useState("");
  const [manualError, setManualError] = useState<string | null>(null);
  const [modelsExpanded, setModelsExpanded] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [envOpen, setEnvOpen] = useState(false);

  const probeSeqRef = useRef(0);
  const lastProbedSignatureRef = useRef<Partial<Record<SupportedApi, string>>>({});

  // 首次拉取到已配置的动态接口时，默认选中第一个已启用的协议槽位。
  useEffect(() => {
    if (initializedTab || !providersQuery.data) return;
    const firstActive = PROTOCOL_SLOTS.find((slot) =>
      providerHealthy(findProviderForProtocol(providersQuery.data.items, slot.api)),
    );
    if (firstActive) setActiveApi(firstActive.api);
    setInitializedTab(true);
  }, [initializedTab, providersQuery.data]);

  // 服务端数据更新时，仅同步尚未被用户编辑的协议草稿。
  useEffect(() => {
    if (!providersQuery.data) return;
    const items = providersQuery.data.items;
    setDrafts((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const slot of PROTOCOL_SLOTS) {
        const saved = findProviderForProtocol(items, slot.api);
        const current = prev[slot.api];
        if (current.dirty) continue;
        const targetStamp = saved?.updatedAt ?? null;
        if (current.syncedUpdatedAt !== targetStamp || (saved && current.baseUrl === "")) {
          next[slot.api] = draftFromSaved(saved);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [providersQuery.data]);

  const activeSlot = PROTOCOL_SLOTS.find((slot) => slot.api === activeApi) ?? PROTOCOL_SLOTS[0]!;
  const savedProvider = findProviderForProtocol(providers, activeApi);
  const draft = drafts[activeApi];

  const updateActiveDraft = useCallback(
    (api: SupportedApi, updater: (prev: ProtocolDraft) => ProtocolDraft) => {
      setDrafts((prev) => ({ ...prev, [api]: updater(prev[api]) }));
    },
    [],
  );

  const mergedModels = useMemo(
    () => mergeProtocolModels(draft.discoveredModels, draft.manualModels),
    [draft.discoveredModels, draft.manualModels],
  );

  // 执行探测并自动填充发现的模型列表（支持草稿探测与已保存凭据探测）。
  const runProbe = useCallback(
    (api: SupportedApi, currentDraft: ProtocolDraft, saved: ProviderRecordView | undefined) => {
      const trimmedUrl = currentDraft.baseUrl.trim();
      if (!isValidEndpointUrl(trimmedUrl)) return;

      const seq = ++probeSeqRef.current;
      const useSavedCredential =
        saved !== undefined &&
        saved.auth.type === "api_key" &&
        saved.auth.mode === "stored" &&
        !currentDraft.clearStoredKey &&
        currentDraft.apiKey.trim() === "" &&
        trimmedUrl === saved.baseUrl;

      const signature = `${trimmedUrl}|${useSavedCredential ? "__saved__" : currentDraft.apiKey.trim()}`;
      lastProbedSignatureRef.current[api] = signature;

      updateActiveDraft(api, (prev) => ({
        ...prev,
        probeStatus: "probing",
        probeError: null,
      }));

      const auth: ProviderAuthInput =
        currentDraft.apiKey.trim() !== ""
          ? { type: "api_key", apiKey: currentDraft.apiKey.trim() }
          : { type: "none" };

      const variables = useSavedCredential
        ? ({ kind: "saved", providerId: saved.id } as const)
        : ({
            kind: "draft",
            input: {
              baseUrl: trimmedUrl,
              defaultApi: api,
              auth,
              catalogPath: "/models",
            },
          } as const);

      testMutation.mutate(variables, {
        onSuccess: (result) => {
          if (probeSeqRef.current !== seq) return;
          if (result.ok) {
            const discovered = (result.models ?? []).map(dynamicEntryToConfigured);
            updateActiveDraft(api, (prev) => ({
              ...prev,
              probeStatus: "success",
              probeResult: result,
              probeError: null,
              // 若端点返回了具体模型列表则更新；空列表时保留已有模型不误清空。
              discoveredModels: discovered.length > 0 ? discovered : prev.discoveredModels,
              dirty: true,
            }));
          } else {
            updateActiveDraft(api, (prev) => ({
              ...prev,
              probeStatus: "error",
              probeResult: result,
              probeError: result.message ?? result.errorCode ?? "无法识别模型列表",
            }));
          }
        },
        onError: (error) => {
          if (probeSeqRef.current !== seq) return;
          const apiError = toApiError(error);
          updateActiveDraft(api, (prev) => ({
            ...prev,
            probeStatus: "error",
            probeResult: null,
            probeError: providerErrorText(apiError.code, apiError.message),
          }));
        },
      });
    },
    [testMutation, updateActiveDraft],
  );

  // 输入有效 Base URL 或 API Key 后防抖自动触发模型识别。
  useEffect(() => {
    if (!draft.dirty) return;
    const trimmedUrl = draft.baseUrl.trim();
    if (!isValidEndpointUrl(trimmedUrl)) return;

    const useSavedCredential =
      savedProvider !== undefined &&
      savedProvider.auth.type === "api_key" &&
      savedProvider.auth.mode === "stored" &&
      !draft.clearStoredKey &&
      draft.apiKey.trim() === "" &&
      trimmedUrl === savedProvider.baseUrl;
    const signature = `${trimmedUrl}|${useSavedCredential ? "__saved__" : draft.apiKey.trim()}`;
    if (lastProbedSignatureRef.current[activeApi] === signature) return;

    const timer = window.setTimeout(() => {
      runProbe(activeApi, draft, savedProvider);
    }, AUTO_PROBE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [
    activeApi,
    draft,
    draft.apiKey,
    draft.baseUrl,
    draft.clearStoredKey,
    draft.dirty,
    runProbe,
    savedProvider,
  ]);

  const switchProtocol = (api: SupportedApi) => {
    setActiveApi(api);
    setShowKey(false);
    setManualInput("");
    setManualError(null);
    setModelsExpanded(false);
    setConfirmClear(false);
  };

  const addManualModel = () => {
    const id = manualInput.trim();
    if (id === "") return;
    if (!MODEL_ID_PATTERN.test(id)) {
      setManualError("模型 ID 仅支持字母、数字及 . _ : / -，且不含空格");
      return;
    }
    if (mergedModels.some((model) => model.id === id)) {
      setManualError("该模型已在当前列表中");
      return;
    }
    const nextModel: ConfiguredModel = {
      id,
      api: activeApi,
      contextWindow: DEFAULT_MANUAL_CONTEXT_WINDOW,
      maxTokens: DEFAULT_MANUAL_MAX_TOKENS,
      origin: "manual",
    };
    updateActiveDraft(activeApi, (prev) => ({
      ...prev,
      manualModels: [...prev.manualModels, nextModel],
      dirty: true,
    }));
    setManualInput("");
    setManualError(null);
  };

  const removeManualModel = (modelId: string) => {
    updateActiveDraft(activeApi, (prev) => ({
      ...prev,
      manualModels: prev.manualModels.filter((model) => model.id !== modelId),
      dirty: true,
    }));
  };

  const persistCurrentEndpoint = useCallback(async (): Promise<ProviderRecordView | null> => {
    const trimmedUrl = draft.baseUrl.trim();
    if (!isValidEndpointUrl(trimmedUrl)) return null;

    const modelsToSave = mergeProtocolModels(draft.discoveredModels, draft.manualModels);

    if (savedProvider) {
      const authPatch: ProviderAuthInput | undefined =
        draft.apiKey.trim() !== ""
          ? { type: "api_key", apiKey: draft.apiKey.trim() }
          : draft.clearStoredKey
            ? { type: "none" }
            : undefined;

      const { provider } = await updateMutation.mutateAsync({
        id: savedProvider.id,
        patch: {
          baseUrl: trimmedUrl,
          defaultApi: activeApi,
          enabled: true,
          catalog: { path: "/models" },
          models: modelsToSave,
          ...(authPatch ? { auth: authPatch } : {}),
        },
      });
      setDrafts((prev) => ({ ...prev, [activeApi]: draftFromSaved(provider) }));
      return provider;
    }

    const auth: ProviderAuthInput =
      draft.apiKey.trim() !== ""
        ? { type: "api_key", apiKey: draft.apiKey.trim() }
        : { type: "none" };

    const { provider } = await createMutation.mutateAsync({
      id: activeSlot.slotId,
      label: activeSlot.label,
      baseUrl: trimmedUrl,
      defaultApi: activeApi,
      auth,
      enabled: true,
      catalog: { path: "/models" },
      models: modelsToSave,
    });
    setDrafts((prev) => ({ ...prev, [activeApi]: draftFromSaved(provider) }));
    return provider;
  }, [activeApi, activeSlot.label, activeSlot.slotId, createMutation, draft, savedProvider, updateMutation]);

  const toggleEnabled = () => {
    if (!savedProvider) return;
    updateMutation.mutate({
      id: savedProvider.id,
      patch: { enabled: !savedProvider.enabled },
    });
  };

  const clearEndpoint = () => {
    if (!savedProvider) return;
    deleteMutation.mutate(savedProvider.id, {
      onSuccess: () => {
        setConfirmClear(false);
        delete lastProbedSignatureRef.current[activeApi];
        setDrafts((prev) => ({ ...prev, [activeApi]: draftFromSaved(undefined) }));
      },
      onError: () => setConfirmClear(false),
    });
  };

  const canSaveEndpoint = isValidEndpointUrl(draft.baseUrl);
  const endpointSaving = createMutation.isPending || updateMutation.isPending;

  // 透传给下方角色动态分配：刚识别出的模型立即出现在 4 个角色下拉中。
  const draftEndpointPool = useMemo<DraftEndpointPool | null>(() => {
    if (mergedModels.length === 0) return null;
    return {
      providerId: savedProvider?.id ?? activeSlot.slotId,
      label: savedProvider?.label ?? activeSlot.label,
      models: mergedModels,
      hasUnsavedChanges: draft.dirty || !savedProvider,
      canSave: canSaveEndpoint,
      ensureSaved: persistCurrentEndpoint,
    };
  }, [
    activeSlot.label,
    activeSlot.slotId,
    canSaveEndpoint,
    draft.dirty,
    mergedModels,
    persistCurrentEndpoint,
    savedProvider,
  ]);

  const hasStoredKey =
    savedProvider?.auth.type === "api_key" &&
    savedProvider.auth.mode === "stored" &&
    !draft.clearStoredKey;

  const visibleModels = modelsExpanded
    ? mergedModels
    : mergedModels.slice(0, MODEL_CAPSULE_PREVIEW_LIMIT);
  const hiddenModelCount = Math.max(0, mergedModels.length - visibleModels.length);

  return (
    <div className="mx-auto w-full max-w-2xl space-y-5">
      {/* 区块一：接口连接配置（协议优先 + 自动识别模型） */}
      <section className="rounded-2xl border border-border bg-card p-4 sm:p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex min-w-0 items-center gap-2 text-sm font-semibold tracking-tight text-foreground">
            <Plug className="size-4 shrink-0 text-text-muted" />
            <span>接口连接配置</span>
          </h2>
          {savedProvider && (
            <span className="inline-flex items-center gap-1.5 text-[11px] text-text-muted">
              <span
                className={cn(
                  "size-1.5 rounded-full",
                  providerHealthy(savedProvider) ? "bg-online" : "bg-attention",
                )}
              />
              {savedProvider.enabled ? "已配置" : "已停用"}
            </span>
          )}
        </div>

        {providersQuery.isPending ? (
          <div className="space-y-3">
            <Skeleton className="h-10 w-full rounded-xl" />
            <Skeleton className="h-9 w-full rounded-xl" />
            <Skeleton className="h-9 w-full rounded-xl" />
          </div>
        ) : providersQuery.isError && !providersQuery.data ? (
          <div className="flex items-start justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            <span>
              模型配置加载失败：
              {providerErrorText(
                toApiError(providersQuery.error).code,
                toApiError(providersQuery.error).message,
              )}
            </span>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 rounded-full px-2.5 text-destructive"
              onClick={() => void providersQuery.refetch()}
            >
              重试
            </Button>
          </div>
        ) : (
          <div className="space-y-4">
            {/* 4 选 1 协议切换按钮 */}
            <div
              role="tablist"
              aria-label="接口协议"
              className="grid grid-cols-2 gap-1 rounded-xl border border-hairline bg-shell p-1 sm:grid-cols-4"
            >
              {PROTOCOL_SLOTS.map((slot) => {
                const selected = slot.api === activeApi;
                const configured = providerHealthy(findProviderForProtocol(providers, slot.api));
                return (
                  <button
                    key={slot.api}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => switchProtocol(slot.api)}
                    className={cn(
                      "inline-flex h-8 min-w-0 items-center justify-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors",
                      selected
                        ? "bg-card text-foreground shadow-xs ring-1 ring-border"
                        : "text-text-secondary hover:text-foreground",
                    )}
                  >
                    <span className="truncate">{slot.label}</span>
                    {configured && (
                      <span
                        className="size-1.5 shrink-0 rounded-full bg-online"
                        title={`${slot.label} 已配置并启用`}
                      />
                    )}
                  </button>
                );
              })}
            </div>

            {/* Base URL + API Key 输入 */}
            <div className="space-y-3">
              <div>
                <label
                  htmlFor="model-endpoint-base-url"
                  className="mb-1.5 block text-[11.5px] font-medium text-text-secondary"
                >
                  Base URL
                </label>
                <input
                  id="model-endpoint-base-url"
                  type="url"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  className={cn(inputClass, "font-mono")}
                  value={draft.baseUrl}
                  placeholder={activeSlot.placeholderUrl}
                  onChange={(event) =>
                    updateActiveDraft(activeApi, (prev) => ({
                      ...prev,
                      baseUrl: event.target.value,
                      dirty: true,
                    }))
                  }
                />
              </div>

              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <label
                    htmlFor="model-endpoint-api-key"
                    className="text-[11.5px] font-medium text-text-secondary"
                  >
                    API Key
                    <span className="ml-1.5 font-normal text-text-muted">（本地免 Key 可留空）</span>
                  </label>
                  {savedProvider?.auth.type === "api_key" && savedProvider.auth.mode === "stored" && (
                    <button
                      type="button"
                      onClick={() =>
                        updateActiveDraft(activeApi, (prev) => ({
                          ...prev,
                          clearStoredKey: !prev.clearStoredKey,
                          apiKey: "",
                          dirty: true,
                        }))
                      }
                      className="text-[11px] text-text-muted transition-colors hover:text-foreground"
                    >
                      {draft.clearStoredKey ? "恢复使用已存 Key" : "改为免 Key"}
                    </button>
                  )}
                </div>
                <div className="relative">
                  <input
                    id="model-endpoint-api-key"
                    type={showKey ? "text" : "password"}
                    autoComplete="off"
                    spellCheck={false}
                    className={cn(inputClass, "pr-9 font-mono")}
                    value={draft.apiKey}
                    placeholder={
                      hasStoredKey && savedProvider?.auth.type === "api_key" && savedProvider.auth.mode === "stored"
                        ? `已保存 ${savedProvider.auth.hint}，留空保持不变`
                        : "输入 API Key，本地服务留空即可"
                    }
                    onChange={(event) =>
                      updateActiveDraft(activeApi, (prev) => ({
                        ...prev,
                        apiKey: event.target.value,
                        clearStoredKey: false,
                        dirty: true,
                      }))
                    }
                  />
                  <button
                    type="button"
                    onClick={() => setShowKey((prev) => !prev)}
                    className="absolute right-1.5 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded-lg text-text-muted transition-colors hover:text-foreground"
                    aria-label={showKey ? "隐藏 API Key" : "显示 API Key"}
                  >
                    {showKey ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                  </button>
                </div>
              </div>
            </div>

            {/* 自动识别状态栏 + 模型胶囊列表 */}
            <div className="rounded-xl border border-hairline bg-shell/70 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2 text-xs">
                  {draft.probeStatus === "probing" ? (
                    <>
                      <Spinner className="size-3 shrink-0 text-text-muted" />
                      <span className="text-text-secondary">正在自动识别可用模型…</span>
                    </>
                  ) : draft.probeStatus === "success" && draft.probeResult ? (
                    <>
                      <span className="size-2 shrink-0 rounded-full bg-online" />
                      <span className="min-w-0 truncate text-foreground">
                        已自动识别 {mergedModels.length || draft.probeResult.discoveredModels || 0} 个可用模型 ·{" "}
                        {draft.probeResult.latencyMs}ms
                      </span>
                      <Check className="size-3.5 shrink-0 text-online" />
                    </>
                  ) : draft.probeStatus === "error" ? (
                    <>
                      <span className="size-2 shrink-0 rounded-full bg-attention" />
                      <span className="min-w-0 break-words text-attention">
                        识别失败
                        {draft.probeResult ? ` · ${draft.probeResult.latencyMs}ms` : ""}
                        {draft.probeError ? `：${draft.probeError}` : ""}
                      </span>
                    </>
                  ) : mergedModels.length > 0 ? (
                    <>
                      <span className="size-2 shrink-0 rounded-full bg-online" />
                      <span className="text-text-secondary">
                        当前可用 {mergedModels.length} 个模型
                      </span>
                    </>
                  ) : (
                    <span className="text-text-muted">
                      输入有效 Base URL 后自动识别可用模型
                    </span>
                  )}
                </div>

                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 shrink-0 rounded-full border-border bg-card px-2.5 text-[11px]"
                  onClick={() => runProbe(activeApi, draft, savedProvider)}
                  disabled={!canSaveEndpoint || draft.probeStatus === "probing"}
                >
                  {draft.probeStatus === "probing" ? (
                    <Spinner className="size-3" />
                  ) : (
                    <RefreshCw className="size-3" />
                  )}
                  重新识别
                </Button>
              </div>

              {mergedModels.length > 0 && (
                <div className="mt-2.5">
                  <div className="flex flex-wrap gap-1.5">
                    {visibleModels.map((model) => (
                      <span
                        key={model.id}
                        className="inline-flex max-w-full items-center gap-1 rounded-full border border-hairline bg-card px-2.5 py-0.5 font-mono text-[11px] text-foreground"
                        title={model.name ? `${model.name} (${model.id})` : model.id}
                      >
                        <span className="truncate">{model.id}</span>
                        {model.origin === "manual" && (
                          <button
                            type="button"
                            onClick={() => removeManualModel(model.id)}
                            className="ml-0.5 text-text-muted transition-colors hover:text-destructive"
                            aria-label={`移除模型 ${model.id}`}
                          >
                            <X className="size-3" />
                          </button>
                        )}
                      </span>
                    ))}
                  </div>
                  {(hiddenModelCount > 0 || modelsExpanded) && (
                    <button
                      type="button"
                      onClick={() => setModelsExpanded((prev) => !prev)}
                      className="mt-2 text-[11px] text-text-muted transition-colors hover:text-foreground"
                    >
                      {modelsExpanded
                        ? "收起列表"
                        : `展开全部 ${mergedModels.length} 个模型（还有 ${hiddenModelCount} 个）`}
                    </button>
                  )}
                </div>
              )}

              {/* 手动补充自定义模型 ID 兜底 */}
              <div className="mt-3 flex items-center gap-2 border-t border-hairline pt-2.5">
                <input
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  value={manualInput}
                  onChange={(event) => {
                    setManualInput(event.target.value);
                    if (manualError) setManualError(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      addManualModel();
                    }
                  }}
                  placeholder="手动补充自定义模型 ID（兜底）"
                  aria-label="手动补充自定义模型 ID"
                  className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-card px-2.5 font-mono text-[11.5px] text-foreground placeholder:font-sans placeholder:text-text-muted/70 outline-none focus-visible:border-ring"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 shrink-0 rounded-lg border-border bg-card px-2.5 text-[11px]"
                  onClick={addManualModel}
                  disabled={manualInput.trim() === ""}
                >
                  <Plus className="size-3" />
                  添加
                </Button>
              </div>
              {manualError && (
                <p className="mt-1.5 text-[11px] text-attention">{manualError}</p>
              )}
            </div>

            {/* 区块一底部操作栏：停用 / 清除配置 + 保存接口 */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <div className="flex flex-wrap items-center gap-1.5">
                {savedProvider && !confirmClear && (
                  <>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-8 rounded-full px-2.5 text-[11.5px] text-text-secondary hover:text-foreground"
                      onClick={toggleEnabled}
                      disabled={endpointSaving || deleteMutation.isPending}
                    >
                      <Power className="size-3" />
                      {savedProvider.enabled ? "停用" : "启用"}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-8 rounded-full px-2.5 text-[11.5px] text-text-muted hover:bg-destructive/10 hover:text-destructive"
                      onClick={() => setConfirmClear(true)}
                      disabled={endpointSaving || deleteMutation.isPending}
                    >
                      <Trash2 className="size-3" />
                      清除配置
                    </Button>
                  </>
                )}

                {savedProvider && confirmClear && (
                  <div className="flex items-center gap-1.5">
                    <span className="text-[11px] text-destructive">确认清除此协议配置？</span>
                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
                      className="h-7 rounded-full px-2.5 text-[11px]"
                      onClick={clearEndpoint}
                      disabled={deleteMutation.isPending}
                    >
                      {deleteMutation.isPending ? <Spinner className="size-3" /> : null}
                      确认清除
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 rounded-full px-2 text-[11px]"
                      onClick={() => setConfirmClear(false)}
                      disabled={deleteMutation.isPending}
                    >
                      取消
                    </Button>
                  </div>
                )}
              </div>

              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 rounded-full border-border bg-shell px-3.5 text-xs font-medium text-foreground hover:bg-selected"
                onClick={() => void persistCurrentEndpoint()}
                disabled={!canSaveEndpoint || endpointSaving || (!draft.dirty && Boolean(savedProvider))}
              >
                {endpointSaving ? <Spinner className="size-3" /> : null}
                {savedProvider ? "更新接口配置" : "保存接口配置"}
              </Button>
            </div>
          </div>
        )}
      </section>

      {/* 区块二：角色模型动态分配（选项实时同步自上方可用模型池） */}
      <RoleRoutingPanel draftEndpoint={draftEndpointPool} />

      {/* 环境变量只读来源：极简紧凑折叠条，仅在存在 .env 内置来源时展示 */}
      {envProviders.length > 0 && (
        <section className="rounded-2xl border border-hairline bg-card/60">
          <button
            type="button"
            onClick={() => setEnvOpen((prev) => !prev)}
            aria-expanded={envOpen}
            className="flex w-full items-center justify-between gap-2 px-4 py-2.5 text-left text-[11.5px] text-text-muted transition-colors hover:text-foreground"
          >
            <span className="flex min-w-0 items-center gap-2">
              <Terminal className="size-3.5 shrink-0" />
              <span className="truncate">
                环境变量内置来源（{envProviders.length} 个 · 只读）
              </span>
            </span>
            {envOpen ? (
              <ChevronDown className="size-3.5 shrink-0" />
            ) : (
              <ChevronRight className="size-3.5 shrink-0" />
            )}
          </button>

          {envOpen && (
            <ul className="divide-y divide-hairline border-t border-hairline px-4 py-1">
              {envProviders.map((provider) => {
                const healthy = providerHealthy(provider);
                const envVar =
                  provider.auth.type === "api_key" && provider.auth.mode === "env"
                    ? `$${provider.auth.envVar}`
                    : "内置凭据";
                return (
                  <li
                    key={provider.id}
                    className="flex flex-wrap items-center justify-between gap-2 py-2 text-[11.5px]"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className={cn(
                          "size-1.5 shrink-0 rounded-full",
                          healthy ? "bg-online" : "bg-attention",
                        )}
                      />
                      <span className="truncate font-medium text-foreground">
                        {provider.label}
                      </span>
                      <span className="shrink-0 rounded-full border border-hairline bg-shell px-2 py-0.5 text-[10px] text-text-muted">
                        {PROTOCOL_LABEL[provider.defaultApi] ?? provider.defaultApi}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2 font-mono text-[10.5px] text-text-muted">
                      <span>{envVar}</span>
                      <span>·</span>
                      <span>{provider.models.length} 个模型</span>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
