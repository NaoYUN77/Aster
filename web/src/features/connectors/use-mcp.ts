import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { toApiError } from "@/api/errors";
import {
  MCP_SERVERS_QUERY_ROOT,
  completeMcpOAuth,
  createMcpServer,
  deleteMcpServer,
  importMcpServers,
  listMcpServers,
  mcpOAuthErrorText,
  startMcpOAuth,
  testMcpServer,
  updateMcpServer,
  type McpImportResult,
  type McpServerInput,
  type McpServerMutationResult,
  type McpSignInCompleteResult,
  type McpSignInStartResult,
  type McpTestResult,
} from "@/api/mcp";
import { openAuthUrl } from "@/lib/open-auth-url";
import { playCue } from "@/lib/sound";
import { useAuthStore } from "@/store/auth";
import { useConnectionStore } from "@/store/connection";

export function mcpServersQueryKey(baseUrl: string) {
  return [MCP_SERVERS_QUERY_ROOT, baseUrl] as const;
}

export function useMcpServers(enabled = true) {
  const status = useAuthStore((state) => state.status);
  const baseUrl = useConnectionStore((state) => state.baseUrl);

  return useQuery({
    queryKey: mcpServersQueryKey(baseUrl),
    queryFn: listMcpServers,
    enabled: enabled && status === "authenticated" && baseUrl !== "",
    staleTime: 15_000,
    retry: 1,
  });
}

export function useStartMcpOAuth() {
  const queryClient = useQueryClient();
  const baseUrl = useConnectionStore((state) => state.baseUrl);

  return useMutation({
    mutationFn: async ({
      serverName,
      mode,
    }: {
      serverName: string;
      mode?: "web" | "loopback";
    }): Promise<McpSignInStartResult> => {
      const result = await startMcpOAuth(serverName, mode ? { mode } : {});
      if (result.kind === "redirect") {
        await openAuthUrl(result.authorizationUrl);
      }
      return result;
    },
    onSuccess: (result) => {
      if (result.kind === "authorized") {
        playCue("success");
        toast.success(
          result.reconnected
            ? `${result.serverName} 已授权并热重连（${result.toolCount} 个工具可用）`
            : `${result.serverName} 已完成授权`,
        );
        void queryClient.invalidateQueries({ queryKey: mcpServersQueryKey(baseUrl) });
      }
    },
    onError: (error) => {
      const apiError = toApiError(error);
      toast.error(mcpOAuthErrorText(apiError.code, apiError.message));
    },
  });
}

export function useCompleteMcpOAuth() {
  const queryClient = useQueryClient();
  const baseUrl = useConnectionStore((state) => state.baseUrl);

  return useMutation({
    mutationFn: ({
      serverName,
      state,
      redirectUrl,
    }: {
      serverName: string;
      state: string;
      redirectUrl: string;
    }): Promise<McpSignInCompleteResult> =>
      completeMcpOAuth(serverName, { state, redirectUrl }),
    onSuccess: (result) => {
      playCue("success");
      toast.success(
        result.reconnected
          ? `${result.serverName} 授权成功并已热重连（${result.toolCount} 个工具可用）`
          : `${result.serverName} 令牌已保存`,
      );
      void queryClient.invalidateQueries({ queryKey: mcpServersQueryKey(baseUrl) });
    },
    onError: (error) => {
      const apiError = toApiError(error);
      toast.error(mcpOAuthErrorText(apiError.code, apiError.message));
    },
  });
}

function toastMcpError(error: unknown): void {
  const apiError = toApiError(error);
  playCue("error");
  toast.error(mcpOAuthErrorText(apiError.code, apiError.message));
}

export function useSaveMcpServer() {
  const queryClient = useQueryClient();
  const baseUrl = useConnectionStore((state) => state.baseUrl);

  return useMutation({
    mutationFn: ({
      originalName,
      input,
      isEdit,
    }: {
      originalName: string | null;
      input: McpServerInput;
      isEdit: boolean;
    }): Promise<McpServerMutationResult> =>
      isEdit && originalName !== null
        ? updateMcpServer(originalName, input)
        : createMcpServer(input),
    onSuccess: (result) => {
      playCue("success");
      toast.success(`${result.server.name} 已保存并热重载`);
      void queryClient.invalidateQueries({ queryKey: mcpServersQueryKey(baseUrl) });
    },
    onError: toastMcpError,
  });
}

export function useDeleteMcpServer() {
  const queryClient = useQueryClient();
  const baseUrl = useConnectionStore((state) => state.baseUrl);

  return useMutation({
    mutationFn: (name: string) => deleteMcpServer(name),
    onSuccess: (result) => {
      playCue("success");
      toast.success(`${result.name} 已移除并断开`);
      void queryClient.invalidateQueries({ queryKey: mcpServersQueryKey(baseUrl) });
    },
    onError: toastMcpError,
  });
}

export function useImportMcpServers() {
  const queryClient = useQueryClient();
  const baseUrl = useConnectionStore((state) => state.baseUrl);

  return useMutation({
    mutationFn: (rawJson: string): Promise<McpImportResult> =>
      importMcpServers(rawJson),
    onSuccess: (result) => {
      playCue("success");
      toast.success(`已导入 ${result.imported.length} 个 MCP 服务`, {
        description: result.imported.join("、"),
      });
      void queryClient.invalidateQueries({ queryKey: mcpServersQueryKey(baseUrl) });
    },
    onError: toastMcpError,
  });
}

/** dry-run 探测；不 toast（结果直接渲染在弹窗内）。 */
export function useTestMcpServer() {
  return useMutation({
    mutationFn: (input: McpServerInput): Promise<McpTestResult> =>
      testMcpServer(input),
  });
}
