import { useState } from "react";
import {
  Boxes,
  CheckCircle2,
  Pencil,
  PlugZap,
  Plus,
  RefreshCw,
  Trash2,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { toApiError } from "@/api/errors";
import {
  providerErrorText,
  type ProviderRecordView,
  type ProviderTestResult,
} from "@/api/providers";
import { cn } from "@/lib/utils";
import { ProviderEditorDialog, SUPPORTED_API_LABEL } from "./ProviderEditorDialog";
import { RoleRoutingPanel } from "./RoleRoutingPanel";
import {
  useDeleteProvider,
  useProviderRefresh,
  useProviders,
  useProviderTest,
} from "./use-providers";

const SOURCE_META: Record<ProviderRecordView["source"], { label: string; readonly: boolean }> = {
  env: { label: "环境变量 · 只读", readonly: true },
  dynamic: { label: "自定义", readonly: false },
};

function authHint(provider: ProviderRecordView): string {
  const auth = provider.auth;
  if (auth.type === "none") return "免 Key";
  if (auth.mode === "env") return `$${auth.envVar}`;
  return auth.hint;
}

/** 状态点：启用且凭据就位 → online；停用或 env 凭据缺失 → attention。 */
function providerHealthy(provider: ProviderRecordView): boolean {
  if (!provider.enabled) return false;
  if (provider.auth.type === "api_key" && !provider.auth.hasCredential) return false;
  return true;
}

function ProviderRow({
  provider,
  testing,
  testResult,
  refreshing,
  deleting,
  confirmingDelete,
  onTest,
  onRefresh,
  onEdit,
  onAskDelete,
  onConfirmDelete,
  onCancelDelete,
}: {
  provider: ProviderRecordView;
  testing: boolean;
  testResult: ProviderTestResult | null;
  refreshing: boolean;
  deleting: boolean;
  confirmingDelete: boolean;
  onTest: () => void;
  onRefresh: () => void;
  onEdit: () => void;
  onAskDelete: () => void;
  onConfirmDelete: () => void;
  onCancelDelete: () => void;
}) {
  const meta = SOURCE_META[provider.source];
  const healthy = providerHealthy(provider);
  const readOnly = meta.readonly;

  return (
    <li className="rounded-2xl border border-border bg-card p-3.5 sm:p-4">
      <div className="flex flex-wrap items-start justify-between gap-2.5">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <span
            className={cn(
              "mt-1.5 size-2 shrink-0 rounded-full",
              healthy ? "bg-online" : "bg-attention",
            )}
            title={
              !provider.enabled
                ? "已停用"
                : healthy
                  ? "已启用"
                  : "缺少凭据环境变量"
            }
          />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="truncate text-[13.5px] font-medium text-foreground">
                {provider.label}
              </span>
              <span className="shrink-0 rounded-full border border-hairline bg-shell px-2 py-0.5 text-[10.5px] text-text-muted">
                {meta.label}
              </span>
              <span className="shrink-0 rounded-full border border-hairline bg-shell px-2 py-0.5 font-mono text-[10.5px] text-text-muted">
                {SUPPORTED_API_LABEL[provider.defaultApi] ?? provider.defaultApi}
              </span>
              <span className="shrink-0 rounded-full border border-hairline bg-shell px-2 py-0.5 text-[10.5px] text-text-muted">
                {provider.models.length} 个模型
              </span>
            </div>
            <p
              className="mt-1 truncate font-mono text-[11px] text-text-muted"
              title={provider.baseUrl}
            >
              {provider.baseUrl}
            </p>
            <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-text-muted">
              <span className="truncate font-mono" title={authHint(provider)}>
                {authHint(provider)}
              </span>
              <span className="text-text-muted/60">·</span>
              <span>{provider.enabled ? "已启用" : "已停用"}</span>
            </p>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
          {confirmingDelete ? (
            <>
              <span className="text-[11px] text-destructive">确认删除？</span>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                className="h-7 rounded-full px-2.5 text-[11px]"
                onClick={onConfirmDelete}
                disabled={deleting}
              >
                {deleting ? <Spinner className="size-3" /> : null}
                删除
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 rounded-full px-2.5 text-[11px]"
                onClick={onCancelDelete}
                disabled={deleting}
              >
                取消
              </Button>
            </>
          ) : (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 rounded-full border-border bg-shell px-2.5 text-[11px]"
                onClick={onTest}
                disabled={testing}
              >
                {testing ? <Spinner className="size-3" /> : <PlugZap className="size-3" />}
                测试连接
              </Button>
              {!readOnly && (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 rounded-full border-border bg-shell px-2.5 text-[11px]"
                    onClick={onRefresh}
                    disabled={refreshing}
                    title="从远端目录刷新模型列表"
                  >
                    {refreshing ? <Spinner className="size-3" /> : <RefreshCw className="size-3" />}
                    刷新模型
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 rounded-full border-border bg-shell px-2.5 text-[11px]"
                    onClick={onEdit}
                  >
                    <Pencil className="size-3" />
                    编辑
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 rounded-full px-2 text-[11px] text-destructive hover:bg-destructive/10"
                    onClick={onAskDelete}
                  >
                    <Trash2 className="size-3" />
                    删除
                  </Button>
                </>
              )}
            </>
          )}
        </div>
      </div>

      {testResult && (
        <div
          className={cn(
            "mt-2.5 flex items-start gap-2 rounded-xl border px-3 py-2 text-xs",
            testResult.ok
              ? "border-online/30 bg-online/10 text-online"
              : "border-attention-border bg-attention-bg text-attention",
          )}
        >
          {testResult.ok ? (
            <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" />
          ) : (
            <XCircle className="mt-0.5 size-3.5 shrink-0" />
          )}
          <span className="min-w-0 flex-1 break-words">
            {testResult.ok
              ? `连接成功 · ${testResult.latencyMs} ms${
                  testResult.discoveredModels !== undefined
                    ? ` · 远端目录 ${testResult.discoveredModels} 个模型`
                    : ""
                }`
              : `连接失败 · ${testResult.latencyMs} ms${
                  testResult.errorCode ? `（${testResult.errorCode}）` : ""
                }${testResult.message ? `：${testResult.message}` : ""}`}
          </span>
        </div>
      )}
    </li>
  );
}

export function ModelConfigPage() {
  const providersQuery = useProviders();
  const refreshMutation = useProviderRefresh();
  const deleteMutation = useDeleteProvider();
  const testMutation = useProviderTest();

  const [editorOpen, setEditorOpen] = useState(false);
  const [editingProvider, setEditingProvider] = useState<ProviderRecordView | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, ProviderTestResult>>({});
  const [testErrors, setTestErrors] = useState<Record<string, string>>({});

  const providers = providersQuery.data?.items ?? [];

  const openCreate = () => {
    setEditingProvider(null);
    setEditorOpen(true);
  };
  const openEdit = (provider: ProviderRecordView) => {
    setEditingProvider(provider);
    setEditorOpen(true);
  };

  const runTest = (provider: ProviderRecordView) => {
    const firstModel = provider.models[0]?.id;
    testMutation.mutate(
      {
        kind: "saved",
        providerId: provider.id,
        ...(firstModel ? { modelId: firstModel } : {}),
      },
      {
        onSuccess: (result) =>
          setTestResults((prev) => ({ ...prev, [provider.id]: result })),
        onError: (error) => {
          const apiError = toApiError(error);
          setTestResults((prev) => ({ ...prev, [provider.id]: { ok: false, latencyMs: 0 } }));
          setTestErrors((prev) => ({
            ...prev,
            [provider.id]: providerErrorText(apiError.code, apiError.message),
          }));
        },
      },
    );
  };

  return (
    <div className="space-y-4">
      {/* 区块 1：厂商列表 */}
      <section className="rounded-2xl border border-border bg-card p-4 sm:p-5">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex min-w-0 items-center gap-2 text-sm font-semibold tracking-tight text-foreground">
            <Boxes className="size-4 shrink-0 text-text-muted" />
            <span>模型厂商</span>
            {providers.length > 0 && (
              <span className="shrink-0 rounded-full border border-hairline bg-shell px-2 py-0.5 text-[10.5px] font-normal text-text-muted">
                {providers.length}
              </span>
            )}
          </h2>
          <Button
            type="button"
            size="sm"
            className="h-8 rounded-full px-3.5 text-xs"
            onClick={openCreate}
          >
            <Plus className="size-3.5" />
            添加厂商
          </Button>
        </div>

        {providersQuery.isPending ? (
          <div className="space-y-2.5">
            {[0, 1].map((index) => (
              <div key={index} className="rounded-2xl border border-border bg-card p-4">
                <div className="flex items-center gap-2.5">
                  <Skeleton className="size-2 rounded-full" />
                  <Skeleton className="h-4 w-28" />
                  <Skeleton className="h-4 w-16 rounded-full" />
                </div>
                <Skeleton className="mt-2.5 h-3 w-2/3" />
              </div>
            ))}
          </div>
        ) : providersQuery.isError && !providersQuery.data ? (
          <div className="flex items-start justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            <span>
              厂商列表加载失败：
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
        ) : providers.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border bg-shell/60 px-6 py-10 text-center">
            <p className="text-sm font-medium text-foreground">还没有配置厂商</p>
            <p className="mt-1.5 max-w-md text-xs leading-relaxed text-text-secondary">
              添加一个 OpenAI 兼容网关、官方厂商或本地推理服务（如 Ollama），即可在主对话与后台任务间自由路由。
            </p>
            <Button
              type="button"
              size="sm"
              className="mt-4 h-8 rounded-full px-4 text-xs"
              onClick={openCreate}
            >
              <Plus className="size-3.5" />
              添加第一个厂商
            </Button>
          </div>
        ) : (
          <ul className="space-y-2.5">
            {providers.map((provider) => {
              const testError = testErrors[provider.id];
              const rowResult =
                testError !== undefined
                  ? { ok: false as const, latencyMs: 0, message: testError }
                  : (testResults[provider.id] ?? null);
              return (
                <ProviderRow
                  key={provider.id}
                  provider={provider}
                  testing={testMutation.isPending && testMutation.variables?.kind === "saved" && testMutation.variables.providerId === provider.id}
                  testResult={rowResult}
                  refreshing={refreshMutation.isPending && refreshMutation.variables === provider.id}
                  deleting={deleteMutation.isPending && deleteMutation.variables === provider.id}
                  confirmingDelete={confirmDeleteId === provider.id}
                  onTest={() => runTest(provider)}
                  onRefresh={() => refreshMutation.mutate(provider.id)}
                  onEdit={() => openEdit(provider)}
                  onAskDelete={() => setConfirmDeleteId(provider.id)}
                  onConfirmDelete={() =>
                    deleteMutation.mutate(provider.id, {
                      onSettled: () => setConfirmDeleteId(null),
                    })
                  }
                  onCancelDelete={() => setConfirmDeleteId(null)}
                />
              );
            })}
          </ul>
        )}
      </section>

      {/* 区块 2：角色路由 */}
      <RoleRoutingPanel />

      <ProviderEditorDialog
        open={editorOpen}
        onOpenChange={setEditorOpen}
        provider={editingProvider}
      />
    </div>
  );
}
