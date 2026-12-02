import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  createProvider,
  deleteProvider,
  getModelRouting,
  listProviderPresets,
  listProviders,
  modelRoutingQueryKey,
  providerErrorText,
  providerPresetsQueryKey,
  providersQueryKey,
  refreshProviderModels,
  testProviderDraft,
  testSavedProvider,
  updateModelRouting,
  updateProvider,
  type ModelRoutingConfig,
  type ModelRoutingSaveResult,
  type ModelRoutingUpdate,
  type ProviderCreateInput,
  type ProviderTestInput,
  type ProviderTestResult,
  type ProviderUpdateInput,
} from "@/api/providers";
import { ApiError, toApiError } from "@/api/errors";
import { useAuthStore } from "@/store/auth";
import { useConnectionStore } from "@/store/connection";
import { modelsQueryKey } from "./use-models";

function providerToastError(error: unknown): void {
  const apiError = toApiError(error);
  toast.error(providerErrorText(apiError.code, apiError.message));
}

function useProviderScope() {
  const baseUrl = useConnectionStore((state) => state.baseUrl);
  const status = useAuthStore((state) => state.status);
  return { baseUrl, enabled: status === "authenticated" && baseUrl !== "" };
}

export function useProviderPresets() {
  const { baseUrl, enabled } = useProviderScope();
  return useQuery({
    queryKey: providerPresetsQueryKey(baseUrl),
    queryFn: listProviderPresets,
    enabled,
    staleTime: 60_000,
    retry: 1,
  });
}

export function useProviders() {
  const { baseUrl, enabled } = useProviderScope();
  return useQuery({
    queryKey: providersQueryKey(baseUrl),
    queryFn: listProviders,
    enabled,
    staleTime: 15_000,
    refetchOnWindowFocus: true,
    retry: (count, error) =>
      !(error instanceof ApiError && error.status === 401) && count < 1,
  });
}

export type ProviderTestVariables =
  | { kind: "draft"; input: ProviderTestInput }
  | { kind: "saved"; providerId: string; modelId?: string };

/**
 * 连通性测试：dry-run（保存前自检）与已保存厂商两种入口共用一个 mutation。
 * 契约的测试端点本身不抛业务错误（失败通过 `ok:false + errorCode/message` 返回），
 * onError 只覆盖网络/服务端异常。
 */
export function useProviderTest() {
  return useMutation<ProviderTestResult, unknown, ProviderTestVariables>({
    mutationFn: (variables) =>
      variables.kind === "draft"
        ? testProviderDraft(variables.input)
        : testSavedProvider(variables.providerId, variables.modelId),
  });
}

export function useProviderRefresh() {
  const queryClient = useQueryClient();
  const baseUrl = useConnectionStore((state) => state.baseUrl);

  return useMutation({
    mutationFn: (id: string) => refreshProviderModels(id),
    onSuccess: (result) => {
      toast.success(
        result.added > 0
          ? `已刷新模型列表，新增 ${result.added} 个模型`
          : "模型列表已是最新",
        {
          description:
            result.skipped > 0 ? `跳过 ${result.skipped} 个已存在或不支持的模型` : undefined,
        },
      );
      void queryClient.invalidateQueries({ queryKey: providersQueryKey(baseUrl) });
      void queryClient.invalidateQueries({ queryKey: modelsQueryKey(baseUrl) });
    },
    onError: providerToastError,
  });
}

export function useCreateProvider() {
  const queryClient = useQueryClient();
  const baseUrl = useConnectionStore((state) => state.baseUrl);

  return useMutation({
    mutationFn: (input: ProviderCreateInput) => createProvider(input),
    onSuccess: ({ provider }) => {
      toast.success(`已添加厂商「${provider.label}」`);
      void queryClient.invalidateQueries({ queryKey: providersQueryKey(baseUrl) });
      void queryClient.invalidateQueries({ queryKey: modelsQueryKey(baseUrl) });
      void queryClient.invalidateQueries({ queryKey: modelRoutingQueryKey(baseUrl) });
    },
    onError: providerToastError,
  });
}

export function useUpdateProvider() {
  const queryClient = useQueryClient();
  const baseUrl = useConnectionStore((state) => state.baseUrl);

  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: ProviderUpdateInput }) =>
      updateProvider(id, patch),
    onSuccess: ({ provider }) => {
      toast.success(`已保存「${provider.label}」的配置`);
      void queryClient.invalidateQueries({ queryKey: providersQueryKey(baseUrl) });
      void queryClient.invalidateQueries({ queryKey: modelsQueryKey(baseUrl) });
      void queryClient.invalidateQueries({ queryKey: modelRoutingQueryKey(baseUrl) });
    },
    onError: providerToastError,
  });
}

export function useDeleteProvider() {
  const queryClient = useQueryClient();
  const baseUrl = useConnectionStore((state) => state.baseUrl);

  return useMutation({
    mutationFn: (id: string) => deleteProvider(id),
    onSuccess: (_result, id) => {
      toast.success(`已删除厂商 ${id}`);
      void queryClient.invalidateQueries({ queryKey: providersQueryKey(baseUrl) });
      void queryClient.invalidateQueries({ queryKey: modelsQueryKey(baseUrl) });
      void queryClient.invalidateQueries({ queryKey: modelRoutingQueryKey(baseUrl) });
    },
    onError: providerToastError,
  });
}

export function useModelRouting() {
  const { baseUrl, enabled } = useProviderScope();
  return useQuery<ModelRoutingUpdate>({
    queryKey: modelRoutingQueryKey(baseUrl),
    queryFn: getModelRouting,
    enabled,
    staleTime: 15_000,
    refetchOnWindowFocus: true,
    retry: 1,
  });
}

export function useUpdateModelRouting() {
  const queryClient = useQueryClient();
  const baseUrl = useConnectionStore((state) => state.baseUrl);

  return useMutation<ModelRoutingSaveResult, unknown, ModelRoutingConfig>({
    mutationFn: (routing) => updateModelRouting(routing),
    onSuccess: (result) => {
      const { effective, ...update } = result;
      queryClient.setQueryData<ModelRoutingUpdate>(modelRoutingQueryKey(baseUrl), update);
      toast.success("模型路由已保存", {
        description:
          effective === "next_request" ? "当前回复继续用原模型，下一次回复生效" : undefined,
      });
      void queryClient.invalidateQueries({ queryKey: modelsQueryKey(baseUrl) });
    },
    // FALLBACK_CONTEXT_TOO_SMALL 等服务端错误由面板内联展示，不再 toast。
  });
}
