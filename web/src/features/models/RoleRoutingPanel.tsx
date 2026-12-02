import { useEffect, useMemo, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Plus,
  Route,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { toApiError } from "@/api/errors";
import {
  providerErrorText,
  type ConfiguredModel,
  type ModelRole,
  type ModelRoutingConfig,
  type ProviderModelRef,
  type ProviderRecordView,
} from "@/api/providers";
import { cn, formatContextWindow } from "@/lib/utils";
import { useModelRouting, useProviders, useUpdateModelRouting } from "./use-providers";

/* ------------------------------------------------------------------ */
/* 选项：按已配置/刚识别的接口分组的模型池                                */
/* ------------------------------------------------------------------ */

export type DraftEndpointPool = {
  /** 目标动态厂商 ID（例如 endpoint-completions 或已有动态厂商 ID）。 */
  providerId: string;
  /** 下拉分组展示名称（例如 Completions / Responses API / Anthropic / Gemini）。 */
  label: string;
  /** 当前协议下已识别或手动添加的模型池。 */
  models: ConfiguredModel[];
  /** 是否存在尚未落库的端点变更（用于「保存并生效」自动先存接口再存路由）。 */
  hasUnsavedChanges: boolean;
  /** 是否满足保存前提（有效 Base URL + 至少一个模型）。 */
  canSave: boolean;
  /** 保存当前草稿接口并返回落库后的 ProviderRecordView；失败时抛错或返回 null。 */
  ensureSaved: () => Promise<ProviderRecordView | null>;
};

type OptionGroup = {
  providerId: string;
  label: string;
  options: Array<{ ref: ProviderModelRef; label: string; contextWindow?: number }>;
};

function encodeRef(ref: ProviderModelRef): string {
  return `${ref.provider}::${ref.modelId}`;
}

function decodeRef(value: string): ProviderModelRef | null {
  const sep = value.indexOf("::");
  if (sep === -1) return null;
  return { provider: value.slice(0, sep), modelId: value.slice(sep + 2) };
}

function sameRef(
  a: ProviderModelRef | null | undefined,
  b: ProviderModelRef | null | undefined,
): boolean {
  if (!a || !b) return a === b;
  return a.provider === b.provider && a.modelId === b.modelId;
}

const selectClass =
  "h-9 w-full min-w-0 rounded-xl border border-border bg-shell px-3 text-xs text-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 disabled:opacity-50";

function ModelRefSelect({
  value,
  groups,
  onChange,
  emptyLabel,
  ariaLabel,
  disabled = false,
}: {
  value: ProviderModelRef | null;
  groups: OptionGroup[];
  onChange: (ref: ProviderModelRef | null) => void;
  emptyLabel: string;
  ariaLabel: string;
  disabled?: boolean;
}) {
  return (
    <select
      className={selectClass}
      value={value ? encodeRef(value) : ""}
      onChange={(event) => onChange(decodeRef(event.target.value))}
      aria-label={ariaLabel}
      disabled={disabled}
    >
      <option value="">{emptyLabel}</option>
      {groups.map((group) => (
        <optgroup key={group.providerId} label={group.label}>
          {group.options.map((option) => (
            <option key={encodeRef(option.ref)} value={encodeRef(option.ref)}>
              {option.label}
              {option.contextWindow ? ` · ${formatContextWindow(option.contextWindow)}` : ""}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

const SECONDARY_ROLES: Array<{
  role: Exclude<ModelRole, "chat">;
  label: string;
  hint: string;
}> = [
  { role: "subagent", label: "子代理", hint: "并行子任务与工具执行" },
  { role: "dreaming", label: "记忆整合", hint: "空闲期记忆梳理与提炼" },
  { role: "compaction", label: "上下文压缩", hint: "长对话自动摘要压缩" },
];

export function RoleRoutingPanel({
  draftEndpoint,
}: {
  draftEndpoint?: DraftEndpointPool | null;
} = {}) {
  const routingQuery = useModelRouting();
  const providersQuery = useProviders();
  const updateMutation = useUpdateModelRouting();

  const [draft, setDraft] = useState<ModelRoutingConfig | null>(null);
  const [dirty, setDirty] = useState(false);
  const [savingAll, setSavingAll] = useState(false);
  const [preflightError, setPreflightError] = useState<string | null>(null);

  // 服务端数据到达且本地未编辑时同步；编辑中不被后台失效覆盖。
  useEffect(() => {
    if (!dirty && routingQuery.data) {
      setDraft(routingQuery.data.routing);
      if (updateMutation.isError) updateMutation.reset();
    }
  }, [dirty, routingQuery.data, updateMutation]);

  const view = draft ?? routingQuery.data?.routing ?? null;

  // 将上方草稿识别出的可用模型池实时合入下拉选项（同 providerId 以最新草稿覆盖）。
  const groups = useMemo<OptionGroup[]>(() => {
    const items = providersQuery.data?.items ?? [];
    const byId = new Map<string, OptionGroup>();

    for (const provider of items) {
      if (!provider.enabled || provider.models.length === 0) continue;
      byId.set(provider.id, {
        providerId: provider.id,
        label:
          provider.source === "env"
            ? `${provider.label}（环境变量）`
            : provider.label,
        options: provider.models.map((model) => ({
          ref: { provider: provider.id, modelId: model.id },
          label: model.name?.trim() || model.id,
          contextWindow: model.contextWindow,
        })),
      });
    }

    if (draftEndpoint && draftEndpoint.models.length > 0) {
      byId.set(draftEndpoint.providerId, {
        providerId: draftEndpoint.providerId,
        label: draftEndpoint.hasUnsavedChanges
          ? `${draftEndpoint.label}（刚识别）`
          : draftEndpoint.label,
        options: draftEndpoint.models.map((model) => ({
          ref: { provider: draftEndpoint.providerId, modelId: model.id },
          label: model.name?.trim() || model.id,
          contextWindow: model.contextWindow,
        })),
      });
    }

    return [...byId.values()];
  }, [providersQuery.data, draftEndpoint]);

  const setDraftField = (updater: (prev: ModelRoutingConfig) => ModelRoutingConfig) => {
    setDraft((prev) => {
      const base = prev ?? routingQuery.data?.routing;
      return base ? updater(base) : prev;
    });
    setDirty(true);
    setPreflightError(null);
    if (updateMutation.isError) updateMutation.reset();
  };

  const setRoleRef = (
    role: Exclude<ModelRole, "chat">,
    value: ProviderModelRef | null,
  ) => {
    setDraftField((prev) =>
      role === "subagent"
        ? { ...prev, subagent: value }
        : role === "dreaming"
          ? { ...prev, dreaming: value }
          : { ...prev, compaction: value },
    );
  };

  const moveFallback = (index: number, delta: -1 | 1) => {
    setDraftField((prev) => {
      const next = [...prev.chat.fallbacks];
      const target = index + delta;
      if (target < 0 || target >= next.length) return prev;
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item!);
      return { ...prev, chat: { ...prev.chat, fallbacks: next } };
    });
  };

  const save = async () => {
    if (!view || view.chat.primary.provider === "" || view.chat.primary.modelId === "") return;
    setPreflightError(null);
    setSavingAll(true);
    try {
      // 如果上方协议接口有刚识别尚未保存的配置，先静默落库再写角色路由。
      if (draftEndpoint?.hasUnsavedChanges && draftEndpoint.canSave) {
        const saved = await draftEndpoint.ensureSaved();
        if (!saved) return;
      }
      if (!dirty) return;
      await new Promise<void>((resolve) => {
        updateMutation.mutate(view, {
          onSuccess: () => {
            setDirty(false);
            resolve();
          },
          onError: () => resolve(),
        });
      });
    } catch (error) {
      const apiError = toApiError(error);
      setPreflightError(providerErrorText(apiError.code, apiError.message));
    } finally {
      setSavingAll(false);
    }
  };

  const saveError =
    preflightError ??
    (updateMutation.isError
      ? (() => {
          const apiError = toApiError(updateMutation.error);
          return providerErrorText(apiError.code, apiError.message);
        })()
      : null);

  const resolved = routingQuery.data?.resolved;
  const resolvedText = (role: ModelRole): string | null => {
    const ref = resolved?.[role];
    return ref ? `${ref.provider} / ${ref.modelId}` : null;
  };

  if (routingQuery.isPending || providersQuery.isPending) {
    return (
      <section className="rounded-2xl border border-border bg-card p-4 sm:p-5">
        <div className="mb-4 flex items-center gap-2">
          <Route className="size-4 text-text-muted" />
          <h2 className="text-sm font-semibold tracking-tight text-foreground">
            角色模型动态分配
          </h2>
        </div>
        <div className="space-y-3">
          <Skeleton className="h-10 w-full rounded-xl" />
          <Skeleton className="h-10 w-full rounded-xl" />
          <Skeleton className="h-10 w-full rounded-xl" />
          <Skeleton className="h-10 w-full rounded-xl" />
        </div>
      </section>
    );
  }

  if (routingQuery.isError && !routingQuery.data) {
    return (
      <section className="rounded-2xl border border-border bg-card p-4 sm:p-5">
        <div className="mb-3 flex items-center gap-2">
          <Route className="size-4 text-text-muted" />
          <h2 className="text-sm font-semibold tracking-tight text-foreground">
            角色模型动态分配
          </h2>
        </div>
        <div className="flex items-start justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <span>路由配置加载失败：{toApiError(routingQuery.error).message}</span>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 rounded-full px-2.5 text-destructive"
            onClick={() => void routingQuery.refetch()}
          >
            重试
          </Button>
        </div>
      </section>
    );
  }

  if (!view) return null;

  const noModels = groups.every((group) => group.options.length === 0);
  const canSubmit =
    !noModels &&
    !savingAll &&
    !updateMutation.isPending &&
    (dirty || Boolean(draftEndpoint?.hasUnsavedChanges && draftEndpoint.canSave));

  return (
    <section className="flex min-w-0 flex-col rounded-2xl border border-border bg-card p-4 sm:p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex min-w-0 items-center gap-2 text-sm font-semibold tracking-tight text-foreground">
          <Route className="size-4 shrink-0 text-text-muted" />
          <span>角色模型动态分配</span>
        </h2>
        {resolvedText("chat") && (
          <span className="max-w-full truncate font-mono text-[11px] text-text-muted">
            当前主模型：{resolvedText("chat")}
          </span>
        )}
      </div>

      {noModels && (
        <p className="mb-4 rounded-xl border border-attention-border bg-attention-bg px-3 py-2 text-xs text-attention">
          还没有可用模型：请在上方填写 Base URL 自动识别可用模型，或手动补充模型 ID。
        </p>
      )}

      {/* 4 行清晰分配：主对话（含可选降级备选链） + 子代理 / 记忆整合 / 上下文压缩 */}
      <div className="divide-y divide-hairline">
        {/* 行 1：主对话 + 降级备选链 */}
        <div className="pb-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <div className="min-w-0">
              <p className="text-[13px] font-medium text-foreground">主对话</p>
              <p className="mt-0.5 text-[11.5px] text-text-muted">
                日常回复默认使用的主模型
              </p>
            </div>
            <div className="w-full min-w-0 sm:w-72 sm:shrink-0">
              <ModelRefSelect
                value={view.chat.primary}
                groups={groups}
                onChange={(ref) => {
                  if (ref) {
                    setDraftField((prev) => ({
                      ...prev,
                      chat: { ...prev.chat, primary: ref },
                    }));
                  }
                }}
                emptyLabel="选择主对话模型"
                ariaLabel="主对话模型"
                disabled={noModels}
              />
            </div>
          </div>

          {/* 降级备选链（可选） */}
          <div className="mt-3 rounded-xl border border-hairline bg-shell/70 px-3 py-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-text-muted">
                降级备选链（可选，主模型不可用时按顺序切换）
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 rounded-full px-2 text-[11px] text-text-secondary hover:text-foreground"
                onClick={() =>
                  setDraftField((prev) => ({
                    ...prev,
                    chat: {
                      ...prev.chat,
                      fallbacks: [...prev.chat.fallbacks, { provider: "", modelId: "" }],
                    },
                  }))
                }
                disabled={noModels}
              >
                <Plus className="size-3" />
                添加备选
              </Button>
            </div>

            {view.chat.fallbacks.length > 0 && (
              <ol className="mt-2 space-y-1.5">
                {view.chat.fallbacks.map((fallback, index) => {
                  const isEmpty = fallback.provider === "" || fallback.modelId === "";
                  const duplicate =
                    !isEmpty &&
                    (sameRef(fallback, view.chat.primary) ||
                      view.chat.fallbacks.some(
                        (other, i) => i !== index && sameRef(other, fallback),
                      ));
                  return (
                    <li
                      key={index}
                      className={cn(
                        "flex items-center gap-1.5 rounded-lg border px-2 py-1.5",
                        duplicate
                          ? "border-attention-border bg-attention-bg"
                          : "border-border bg-card",
                      )}
                    >
                      <span className="w-4 shrink-0 text-center font-mono text-[10px] text-text-muted">
                        {index + 1}
                      </span>
                      <div className="min-w-0 flex-1">
                        <ModelRefSelect
                          value={isEmpty ? null : fallback}
                          groups={groups}
                          onChange={(ref) =>
                            setDraftField((prev) => ({
                              ...prev,
                              chat: {
                                ...prev.chat,
                                fallbacks: prev.chat.fallbacks.map((item, i) =>
                                  i === index ? (ref ?? { provider: "", modelId: "" }) : item,
                                ),
                              },
                            }))
                          }
                          emptyLabel="选择备选模型"
                          ariaLabel={`备选模型 ${index + 1}`}
                        />
                        {duplicate && (
                          <p className="mt-1 px-1 text-[10.5px] text-attention">
                            与主模型或其他备选重复
                          </p>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-0.5">
                        <button
                          type="button"
                          onClick={() => moveFallback(index, -1)}
                          disabled={index === 0}
                          className="flex size-7 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-selected hover:text-foreground disabled:opacity-40"
                          aria-label="上移"
                        >
                          <ArrowUp className="size-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => moveFallback(index, 1)}
                          disabled={index === view.chat.fallbacks.length - 1}
                          className="flex size-7 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-selected hover:text-foreground disabled:opacity-40"
                          aria-label="下移"
                        >
                          <ArrowDown className="size-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setDraftField((prev) => ({
                              ...prev,
                              chat: {
                                ...prev.chat,
                                fallbacks: prev.chat.fallbacks.filter((_, i) => i !== index),
                              },
                            }))
                          }
                          className="flex size-7 items-center justify-center rounded-md text-text-muted transition-colors hover:text-destructive"
                          aria-label="移除备选"
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
        </div>

        {/* 行 2-4：子代理 / 记忆整合 / 上下文压缩 */}
        {SECONDARY_ROLES.map(({ role, label, hint }) => {
          const ref = view[role];
          const effective = resolvedText(role);
          return (
            <div
              key={role}
              className="flex flex-col gap-2 py-3.5 last:pb-0 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
            >
              <div className="min-w-0">
                <p className="text-[13px] font-medium text-foreground">{label}</p>
                <p className="mt-0.5 truncate text-[11.5px] text-text-muted">
                  {ref === null && effective ? `${hint} · 跟随 ${effective}` : hint}
                </p>
              </div>
              <div className="w-full min-w-0 sm:w-72 sm:shrink-0">
                <ModelRefSelect
                  value={ref}
                  groups={groups}
                  onChange={(next) => setRoleRef(role, next)}
                  emptyLabel="继承主对话"
                  ariaLabel={label}
                  disabled={noModels}
                />
              </div>
            </div>
          );
        })}
      </div>

      {saveError && (
        <p className="mt-4 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {saveError}
        </p>
      )}

      {/* 极简底部栏：无重启热生效提示 + 纯白主按钮 */}
      <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-hairline pt-4">
        <p className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-text-muted">
          {updateMutation.isSuccess && !dirty ? (
            <>
              <CheckCircle2 className="size-3.5 shrink-0 text-online" />
              <span className="text-online">已保存并立即热生效</span>
            </>
          ) : (
            <span>保存后无重启立即热生效</span>
          )}
        </p>

        <Button
          type="button"
          size="sm"
          className="h-9 rounded-full bg-primary px-5 text-xs font-medium text-primary-foreground hover:opacity-90"
          onClick={() => void save()}
          disabled={!canSubmit}
        >
          {savingAll || updateMutation.isPending ? (
            <Spinner className="size-3.5" />
          ) : null}
          保存并生效
        </Button>
      </div>
    </section>
  );
}
