import { useMemo, useState } from "react";
import {
  Check,
  ChevronDown,
  Cpu,
  RefreshCw,
  RotateCcw,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogTitle, SheetContent } from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { toApiError, errorText } from "@/api/errors";
import type { ProviderAwareSelectable } from "@/api/providers";
import type { ModelKind, ModelsResponse } from "@/api/types";
import { useMediaQuery } from "@/lib/use-media-query";
import { cn, formatContextWindow } from "@/lib/utils";
import { useChatStore } from "@/store/chat";
import { ModelBadge } from "./ModelBadge";
import { useModelSelection, useModelsQuery } from "./use-models";

const SUPPLIER_LABEL: Record<string, string> = {
  opencode: "OpenCode",
  commandcode: "Command Code",
};

const FAMILY_LABEL: Record<string, string> = {
  deepseek: "DeepSeek",
  glm: "GLM",
  "gemini-flash": "Gemini Flash",
  other: "其他",
};

type Group = {
  key: string;
  label: string;
  families: Array<{ family: string; label: string; items: ProviderAwareSelectable[] }>;
};

/**
 * 两层分组：先按厂商，再按 family。
 * - 携带 `providerLabel` 的条目（env/dynamic 厂商模型）归入该厂商分组；
 * - 旧目录条目没有 providerLabel，退回 `supplier`（opencode/commandcode）分组，
 *   分组顺序沿用 scope.suppliers，行为与之前完全一致。
 */
function groupSelectable(models: ModelsResponse): Group[] {
  // schema.d.ts 尚未重新生成：supplier/family 放宽为 string，providerLabel/origin 可选。
  const selectable = models.selectable as ProviderAwareSelectable[];

  const keyOf = (model: ProviderAwareSelectable) =>
    model.providerLabel !== undefined && model.providerLabel !== ""
      ? `provider:${model.providerLabel}`
      : `supplier:${model.supplier}`;
  const labelOf = (model: ProviderAwareSelectable) =>
    model.providerLabel !== undefined && model.providerLabel !== ""
      ? model.providerLabel
      : (SUPPLIER_LABEL[model.supplier] ?? model.supplier);

  const byKey = new Map<string, Group>();
  for (const model of selectable) {
    const key = keyOf(model);
    if (!byKey.has(key)) {
      byKey.set(key, { key, label: labelOf(model), families: [] });
    }
  }

  // scope.suppliers 的顺序优先；provider 分组按首次出现顺序排在后面。
  const preferred = models.scope.suppliers.map((supplier) => `supplier:${supplier}`);
  const groups = [...byKey.values()].sort((a, b) => {
    const ai = preferred.indexOf(a.key);
    const bi = preferred.indexOf(b.key);
    if (ai === -1 && bi === -1) return 0;
    if (ai === -1) return 1;
    if (bi === -1) return -1;
    return ai - bi;
  });

  for (const group of groups) {
    const items = selectable.filter((model) => keyOf(model) === group.key);
    // scope.families 只是建议顺序；厂商自有 family（如 "other"）按出现顺序补上。
    const familyOrder = [
      ...new Set([...models.scope.families, ...items.map((model) => model.family)]),
    ];
    for (const family of familyOrder) {
      const familyItems = items.filter((model) => model.family === family);
      if (familyItems.length === 0) continue;
      group.families.push({
        family,
        label: FAMILY_LABEL[family] ?? family,
        items: familyItems,
      });
    }
  }
  return groups;
}

function KindHint({ kind }: { kind: ModelKind }) {
  if (kind === "primary") {
    return <span className="text-[11px] text-muted-foreground">当前使用默认链的首个模型</span>;
  }
  if (kind === "manual") {
    return <span className="text-[11px] text-muted-foreground">已手动指定；失败时按默认链降级</span>;
  }
  return <span className="text-[11px] text-muted-foreground">自动降级后的粘性选择</span>;
}

type PickerBodyProps = {
  data: ModelsResponse | undefined;
  loading: boolean;
  queryError: boolean;
  onReload: () => void;
  onSelect: (modelId: string, provider: string) => void;
  onPrimary: () => void;
  /** 形如 `provider/modelId`；provider 缺失的旧调用以通配符形式按 modelId 匹配。 */
  pendingKey: string | null;
  pendingPrimary: boolean;
  mutationError: string | null;
  activeReply: boolean;
  onClose: () => void;
};

// 导出供静态渲染契约测试使用（vitest 跑在 node 环境，见 ModelPicker.test.tsx）。
export function PickerBody({
  data,
  loading,
  queryError,
  onReload,
  onSelect,
  onPrimary,
  pendingKey,
  pendingPrimary,
  mutationError,
  activeReply,
}: PickerBodyProps) {
  const groups = useMemo(() => (data ? groupSelectable(data) : []), [data]);

  if (loading && !data) {
    return (
      <div className="space-y-3 p-4">
        <Skeleton className="h-16 w-full rounded-lg" />
        <Skeleton className="h-4 w-24" />
        <Skeleton className="h-10 w-full rounded-lg" />
        <Skeleton className="h-10 w-full rounded-lg" />
      </div>
    );
  }

  if (queryError && !data) {
    return (
      <div className="space-y-3 p-5 text-center">
        <p className="text-sm text-muted-foreground">模型目录加载失败</p>
        <Button variant="outline" size="sm" onClick={onReload}>
          <RefreshCw className="size-3.5" />
          重试
        </Button>
      </div>
    );
  }

  if (!data) {
    return <div className="p-5 text-center text-sm text-muted-foreground">没有模型信息</div>;
  }

  const current = data.current;
  const canSelect = data.canSelect && data.selectable.length > 0;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center justify-between px-4 pt-3">
        <div>
          <h2 className="text-sm font-semibold">模型</h2>
          <p className="text-[11px] text-muted-foreground">实时目录 · 与 $model 共用同一策略</p>
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onReload}
          disabled={loading}
          aria-label="刷新模型列表"
          title="刷新"
        >
          {loading ? <Spinner className="size-3.5" /> : <RefreshCw className="size-3.5" />}
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="px-4 pb-4 pt-3">
          <div className="rounded-lg border border-border bg-muted/35 p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-sm font-medium">
                {current.name || current.label}
              </span>
              <ModelBadge kind={current.kind} />
            </div>
            <p className="mt-1 truncate font-mono text-[11px] text-muted-foreground" title={current.id}>
              {current.id}
            </p>
            <div className="mt-1.5">
              <KindHint kind={current.kind} />
            </div>
          </div>

          {!canSelect && (
            <p className="mt-3 rounded-lg bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
              当前配置未启用模型切换
            </p>
          )}

          {data.chain.length > 0 && (
            <section className="mt-4">
              <h3 className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                默认链
              </h3>
              <ol className="space-y-1">
                {data.chain.map((model, index) => {
                  // 跨厂商同 id 的模型不能同时高亮：provider + id 都匹配才算当前项。
                  const isCurrent =
                    model.provider === current.provider && model.id === current.id;
                  return (
                    <li
                      key={`${model.provider}/${model.id}/${index}`}
                      className={cn(
                        "flex items-center gap-2 rounded-md px-2 py-1.5 text-xs",
                        isCurrent ? "bg-primary/8 text-foreground" : "text-muted-foreground",
                      )}
                    >
                      <span className="w-4 shrink-0 text-center font-mono text-[10px] text-muted-foreground/70">
                        {index + 1}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{model.name || model.label}</span>
                        <span className="block truncate font-mono text-[10px] text-muted-foreground/80">
                          {model.id}
                        </span>
                      </span>
                      {isCurrent && <span className="size-1.5 rounded-full bg-primary" title="当前" />}
                    </li>
                  );
                })}
              </ol>
            </section>
          )}

          {canSelect && (
            <section className="mt-4">
              <div className="mb-1.5 flex items-center justify-between">
                <h3 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                  可选模型
                </h3>
                <span className="text-[11px] text-muted-foreground/70">
                  {data.selectable.length} 个
                </span>
              </div>

              <div className="space-y-3">
                {groups.map((group) => (
                  <div key={group.key}>
                    <p className="mb-1 px-1 text-[11px] font-medium text-foreground/80">
                      {group.label}
                    </p>
                    <div className="space-y-2">
                      {group.families.map((family) => (
                        <div key={family.family}>
                          <p className="px-1 pb-1 text-[10px] uppercase tracking-wide text-muted-foreground/70">
                            {family.label}
                          </p>
                          <div className="space-y-1">
                            {family.items.map((model) => {
                              const isCurrentItem =
                                model.provider === current.provider &&
                                model.id === current.id;
                              const modelKey = `${model.provider}/${model.id}`;
                              const isPending =
                                pendingKey === modelKey || pendingKey === `*/${model.id}`;
                              return (
                                <button
                                  key={modelKey}
                                  type="button"
                                  disabled={pendingPrimary || pendingKey !== null}
                                  onClick={() => onSelect(model.id, model.provider)}
                                  className={cn(
                                    "flex w-full items-center gap-2 rounded-md border px-2.5 py-2 text-left transition-colors",
                                    isCurrentItem
                                      ? "border-primary/30 bg-primary/8"
                                      : "border-transparent hover:border-border hover:bg-accent/60",
                                    "disabled:cursor-not-allowed disabled:opacity-60",
                                  )}
                                >
                                  <span className="min-w-0 flex-1">
                                    <span className="block truncate text-xs font-medium">
                                      {model.name || model.label}
                                    </span>
                                    <span className="block truncate font-mono text-[10px] text-muted-foreground">
                                      {model.id}
                                    </span>
                                  </span>
                                  {model.contextWindow !== undefined && (
                                    <Badge variant="outline" className="shrink-0">
                                      {formatContextWindow(model.contextWindow)}
                                    </Badge>
                                  )}
                                  {isPending ? (
                                    <Spinner className="size-3.5 shrink-0" />
                                  ) : isCurrentItem ? (
                                    <Check className="size-4 shrink-0 text-primary" />
                                  ) : null}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {mutationError && (
            <p className="mt-3 rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {mutationError}
            </p>
          )}

          {activeReply && canSelect && (
            <p className="mt-3 text-[11px] text-muted-foreground">
              当前回复进行中，切换会在下一次回复生效。
            </p>
          )}
        </div>
      </div>

      <div className="shrink-0 border-t border-border/70 p-3">
        <Button
          variant="outline"
          size="sm"
          className="w-full"
          disabled={!canSelect || current.kind === "primary" || pendingPrimary || pendingKey !== null}
          onClick={onPrimary}
        >
          {pendingPrimary ? <Spinner className="size-3.5" /> : <RotateCcw className="size-3.5" />}
          切回主模型
        </Button>
        <p className="mt-2 text-center text-[10px] text-muted-foreground/80">
          选择只改变后续回复，不产生聊天消息，也不调用模型。
        </p>
      </div>
    </div>
  );
}

export function ModelPicker({
  placement = "header",
}: {
  placement?: "header" | "composer";
} = {}) {
  const [open, setOpen] = useState(false);
  const isDesktop = useMediaQuery("(min-width: 768px)");
  const models = useModelsQuery();
  const mutation = useModelSelection();
  const activeStatus = useChatStore((state) => state.activeStatus);

  const current = models.data?.current;
  const label = current ? current.name || current.label : models.isLoading ? "加载模型…" : "模型";

  // 与后端 select(modelId, provider) 对齐：pending 也按 provider+id 定位，
  // 不带 provider 的旧调用退化为按 id 通配所有厂商。
  const variables = mutation.variables;
  const pendingKey =
    mutation.isPending && variables !== undefined && variables.action === "select"
      ? `${variables.provider ?? "*"}/${variables.modelId}`
      : null;
  const pendingPrimary =
    mutation.isPending && mutation.variables?.action === "primary";

  const mutationError = mutation.error
    ? errorText(toApiError(mutation.error).code, toApiError(mutation.error).message)
    : null;

  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (next) {
      mutation.reset();
      void models.refetch();
    }
  };

  const select = (modelId: string, provider: string) => {
    mutation.mutate(
      { action: "select", modelId, provider },
      { onSuccess: () => setOpen(false) },
    );
  };

  const primary = () => {
    mutation.mutate({ action: "primary" }, { onSuccess: () => setOpen(false) });
  };

  const body = (
    <PickerBody
      data={models.data}
      loading={models.isFetching}
      queryError={models.isError}
      onReload={() => void models.refetch()}
      onSelect={select}
      onPrimary={primary}
      pendingKey={pendingKey}
      pendingPrimary={pendingPrimary}
      mutationError={mutationError}
      activeReply={activeStatus !== null}
      onClose={() => setOpen(false)}
    />
  );

  const inComposer = placement === "composer";

  const triggerButton = (onClick?: () => void) => (
    <Button
      type="button"
      variant={inComposer ? "ghost" : "outline"}
      size="sm"
      className={cn(
        "gap-1 rounded-full px-2.5 transition-colors",
        inComposer
          ? "h-7 max-w-[12rem] bg-card text-foreground/85 shadow-2xs hover:bg-accent hover:text-accent-foreground sm:max-w-[15rem]"
          : "h-9 max-w-[13.5rem]",
      )}
      aria-label="模型选择"
      onClick={onClick}
    >
      {!inComposer && <Cpu className="size-3.5 shrink-0 text-muted-foreground" />}
      <span className="max-w-[7.5rem] truncate text-xs font-medium sm:max-w-[10.5rem]">
        {label}
      </span>
      {current && current.kind !== "primary" ? (
        <ModelBadge kind={current.kind} />
      ) : !current ? (
        <span className="size-1.5 rounded-full bg-muted-foreground/40" />
      ) : null}
      <ChevronDown
        className={cn(
          "size-3 shrink-0 text-muted-foreground transition-transform",
          open && "rotate-180",
        )}
      />
    </Button>
  );

  if (!isDesktop) {
    return (
      <>
        {triggerButton(() => changeOpen(true))}
        <Dialog open={open} onOpenChange={changeOpen}>
          <SheetContent>
            <DialogTitle className="sr-only">模型</DialogTitle>
            <div className="flex h-[min(34rem,82vh)] min-h-0 flex-col">{body}</div>
          </SheetContent>
        </Dialog>
      </>
    );
  }

  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger asChild>{triggerButton()}</PopoverTrigger>
      <PopoverContent
        className="w-[min(23rem,calc(100vw-24px))] overflow-hidden rounded-2xl"
        side={inComposer ? "top" : "bottom"}
        align={inComposer ? "start" : "end"}
        sideOffset={10}
      >
        <div className="flex h-[min(32rem,70vh)] min-h-0 flex-col">{body}</div>
      </PopoverContent>
    </Popover>
  );
}
