import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { toApiError } from "@/api/errors";
import {
  MCP_SERVERS_QUERY_ROOT,
  completeMcpOAuth,
  listMcpServers,
  mcpOAuthErrorText,
  startMcpOAuth,
  type McpSignInCompleteResult,
  type McpSignInStartResult,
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
