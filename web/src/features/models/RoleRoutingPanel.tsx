import { useEffect, useMemo, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Plus,
  Route,
  Save,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { toApiError } from "@/api/errors";
import {
  providerErrorText,
  type ModelRole,
  type ModelRoutingConfig,
  type ProviderModelRef,
} from "@/api/providers";
import { cn, formatContextWindow } from "@/lib/utils";
import { useModelRouting, useProviders, useUpdateModelRouting } from "./use-providers";

/* ------------------------------------------------------------------ */
/* 选项：按厂商分组的模型清单（来自 GET /providers）                      */
/* ------------------------------------------------------------------ */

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

function sameRef(a: ProviderModelRef | null | undefined, b: ProviderModelRef | null | undefined): boolean {
  if (!a || !b) return a === b;
  return a.provider === b.provider && a.modelId === b.modelId;
}

const selectClass =
  "h-8 w-full min-w-0 rounded-lg border border-border bg-shell px-2.5 text-xs text-foreground outline-none transition-colors focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 disabled:opacity-50";

function ModelRefSelect({
  value,
  groups,
  onChange,
  placeholder = "选择模型",
  ariaLabel,
}: {
  value: ProviderModelRef | null;
  groups: OptionGroup[];
  onChange: (ref: ProviderModelRef | null) => void;
  placeholder?: string;
  ariaLabel: string;
}) {
  return (
    <select
      className={selectClass}
      value={value ? encodeRef(value) : ""}
      onChange={(event) => onChange(decodeRef(event.target.value))}
      aria-label={ariaLabel}
    >
      <option value="">{placeholder}</option>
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

const ROLE_META: Array<{ role: Exclude<ModelRole, "chat">; label: string; hint: string }> = [
  { role: "subagent", label: "后台子代理", hint: "工具调用与分派任务的默认模型" },
  { role: "dreaming", label: "记忆整理（Dreaming）", hint: "空闲时的记忆整理与摘要" },
  { role: "compaction", label: "上下文压缩", hint: "长会话压缩用的模型" },
];

export function RoleRoutingPanel() {
  const routingQuery = useModelRouting();
  const providersQuery = useProviders();
  const updateMutation = useUpdateModelRouting();

  const [draft, setDraft] = useState<ModelRoutingConfig | null>(null);
  const [dirty, setDirty] = useState(false);

  // 服务端数据到达且本地未编辑时同步；编辑中不被后台失效覆盖。
  useEffect(() => {
    if (!dirty && routingQuery.data) {
      setDraft(routingQuery.data.routing);
      if (updateMutation.isError) updateMutation.reset();
    }
  }, [dirty, routingQuery.data, updateMutation]);

  // 编辑前（或 SSR 场景 effect 尚未执行）直接以查询数据为底稿。
  const view = draft ?? routingQuery.data?.routing ?? null;

  const groups = useMemo<OptionGroup[]>(() => {
    const items = providersQuery.data?.items ?? [];
    return items
      .filter((provider) => provider.enabled && provider.models.length > 0)
      .map((provider) => ({
        providerId: provider.id,
        label: `${provider.label}${provider.source === "env" ? "（环境变量）" : ""}`,
        options: provider.models.map((model) => ({
          ref: { provider: provider.id, modelId: model.id },
          label: model.name?.trim() || model.id,
          contextWindow: model.contextWindow,
        })),
      }));
  }, [providersQuery.data]);

  const setDraftField = (updater: (prev: ModelRoutingConfig) => ModelRoutingConfig) => {
    setDraft((prev) => {
      const base = prev ?? routingQuery.data?.routing;
      return base ? updater(base) : prev;
    });
    setDirty(true);
    if (updateMutation.isError) updateMutation.reset();
  };

  /** 非 chat 角色赋值：显式分支，避免联合计算键的类型噪音。 */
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

  const save = () => {
    if (!view || view.chat.primary.provider === "" || view.chat.primary.modelId === "") return;
    updateMutation.mutate(view, {
      onSuccess: () => setDirty(false),
    });
  };

  // 保存失败内联展示（FALLBACK_CONTEXT_TOO_SMALL 等），随下一次编辑或成功清除。
  const saveError = updateMutation.isError
    ? (() => {
        const apiError = toApiError(updateMutation.error);
        return providerErrorText(apiError.code, apiError.message);
      })()
    : null;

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
          <h2 className="text-sm font-semibold tracking-tight text-foreground">角色路由</h2>
        </div>
        <div className="space-y-3">
          <Skeleton className="h-9 w-full rounded-lg" />
          <Skeleton className="h-9 w-2/3 rounded-lg" />
          <Skeleton className="h-9 w-full rounded-lg" />
        </div>
      </section>
    );
  }

  if (routingQuery.isError && !routingQuery.data) {
    return (
      <section className="rounded-2xl border border-border bg-card p-4 sm:p-5">
        <div className="mb-3 flex items-center gap-2">
          <Route className="size-4 text-text-muted" />
          <h2 className="text-sm font-semibold tracking-tight text-foreground">角色路由</h2>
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

  return (
    <section className="flex min-w-0 flex-col rounded-2xl border border-border bg-card p-4 sm:p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex min-w-0 items-center gap-2 text-sm font-semibold tracking-tight text-foreground">
          <Route className="size-4 shrink-0 text-text-muted" />
          <span>角色路由</span>
          <span className="shrink-0 rounded-full border border-hairline bg-shell px-2 py-0.5 text-[10.5px] font-normal text-text-muted">
            跨厂商兜底链
          </span>
        </h2>
        <Button
          type="button"
          size="sm"
          className="h-8 rounded-full px-3.5 text-xs"
          onClick={save}
          disabled={!dirty || updateMutation.isPending || noModels}
        >
          {updateMutation.isPending ? (
            <Spinner className="size-3.5" />
          ) : (
            <Save className="size-3.5" />
          )}
          保存路由
        </Button>
      </div>

      {noModels && (
        <p className="mb-3 rounded-xl border border-attention-border bg-attention-bg px-3 py-2 text-xs text-attention">
          还没有可用模型：先在上方添加或启用一个厂商。
        </p>
      )}

      <div className="space-y-4">
        {/* 主对话 */}
        <div className="rounded-xl border border-hairline bg-shell p-3.5">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="text-[13px] font-medium text-foreground">主对话</p>
              <p className="mt-0.5 text-[11px] text-text-muted">
                默认回复使用的模型；失败时按下方备选链依次降级
              </p>
            </div>
            {resolvedText("chat") && (
              <span className="shrink-0 font-mono text-[10.5px] text-text-muted">
                生效：{resolvedText("chat")}
              </span>
            )}
          </div>

          <ModelRefSelect
            value={view.chat.primary}
            groups={groups}
            onChange={(ref) => {
              if (ref) {
                setDraftField((prev) => ({ ...prev, chat: { ...prev.chat, primary: ref } }));
              }
            }}
            placeholder="选择主模型"
            ariaLabel="主对话模型"
          />

          <div className="mt-3">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="text-[11.5px] font-medium text-text-muted">
                降级备选（按顺序尝试，可为空）
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 rounded-full border-border bg-card px-2.5 text-[11px]"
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

            {view.chat.fallbacks.length === 0 ? (
              <p className="text-[11px] text-text-muted">未配置备选，主模型不可用时直接报错。</p>
            ) : (
              <ol className="space-y-1.5">
                {view.chat.fallbacks.map((fallback, index) => {
                  const isEmpty = fallback.provider === "" || fallback.modelId === "";
                  const duplicate =
                    !isEmpty &&
                    (sameRef(fallback, view.chat.primary) ||
                      view.chat.fallbacks.some((other, i) => i !== index && sameRef(other, fallback)));
                  return (
                    <li
                      key={index}
                      className={cn(
                        "flex items-center gap-1.5 rounded-lg border px-2 py-1.5",
                        duplicate ? "border-attention-border bg-attention-bg" : "border-border bg-card",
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
                          placeholder="选择备选模型"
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

        {/* 其余角色：继承主对话或单独指定 */}
        <div className="grid gap-3 sm:grid-cols-3">
          {ROLE_META.map(({ role, label, hint }) => {
            const ref = view[role];
            const inherit = ref === null;
            return (
              <div key={role} className="min-w-0 rounded-xl border border-hairline bg-shell p-3">
                <p className="text-[12.5px] font-medium text-foreground">{label}</p>
                <p className="mt-0.5 text-[11px] leading-relaxed text-text-muted">{hint}</p>
                <label className="mt-2.5 flex items-center gap-2 text-[11.5px] text-text-secondary">
                  <input
                    type="checkbox"
                    checked={inherit}
                    onChange={(event) =>
                      setRoleRef(
                        role,
                        event.target.checked ? null : { ...view.chat.primary },
                      )
                    }
                    className="size-3.5 accent-current"
                  />
                  继承主对话
                </label>
                <div className="mt-2">
                  {inherit ? (
                    <p className="truncate font-mono text-[10.5px] text-text-muted">
                      {resolvedText(role) ? `→ ${resolvedText(role)}` : "跟随主对话模型"}
                    </p>
                  ) : (
                    <ModelRefSelect
                      value={ref}
                      groups={groups}
                      onChange={(next) =>
                        setRoleRef(role, next ?? { ...view.chat.primary })
                      }
                      placeholder={`选择${label}模型`}
                      ariaLabel={label}
                    />
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {saveError && (
          <p className="rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {saveError}
          </p>
        )}

        {updateMutation.isSuccess && !dirty && (
          <p className="flex items-center gap-1.5 text-[11px] text-online">
            <CheckCircle2 className="size-3.5" />
            路由已保存并即时生效
          </p>
        )}
      </div>
    </section>
  );
}
