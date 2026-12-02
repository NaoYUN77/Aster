import { Globe, Info, KeyRound, ShieldCheck, Trash2 } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { userFacingMessage } from "@/api/errors";
import {
  listSavedSecrets,
  revokeSecret,
  type SavedSecretMetadata,
  type SecretUsageScope,
} from "@/api/secrets";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { playCue } from "@/lib/sound";
import { formatExpiry } from "@/lib/time";
import { cn } from "@/lib/utils";
import { useConnectionStore } from "@/store/connection";

const USAGE_LABEL: Record<SecretUsageScope, string> = {
  browser: "浏览器盲填",
  http: "HTTP 请求",
  both: "通用",
};

export const SECRETS_QUERY_ROOT = "secrets";

function SecretRow({
  secret,
  revoking,
  onRevoke,
}: {
  secret: SavedSecretMetadata;
  revoking: boolean;
  onRevoke: () => void;
}) {
  return (
    <div className="flex items-start gap-3 rounded-2xl border border-border bg-shell px-3.5 py-3">
      <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-xl border border-border bg-card text-text-muted">
        <KeyRound className="size-4" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="truncate text-[13px] font-medium text-foreground">
            {secret.purpose}
          </span>
          <Badge
            variant={secret.persisted ? "warning" : "secondary"}
            className="rounded-full text-[10px]"
          >
            {secret.persisted ? "持久加密" : "临时"}
          </Badge>
          <Badge variant="outline" className="rounded-full text-[10px]">
            {USAGE_LABEL[secret.usage]}
          </Badge>
        </div>
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {secret.targetDomains.map((domain) => (
            <Badge key={domain} variant="outline" className="rounded-full font-mono text-[10px]">
              <Globe className="size-3" />
              {domain}
            </Badge>
          ))}
        </div>
        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-text-muted">
          <span className="truncate font-mono">
            字段：{secret.fieldKeys.join(", ")}
          </span>
          <span className="shrink-0">
            {secret.lastUsedAt
              ? `最近使用 ${formatExpiry(Date.parse(secret.lastUsedAt))}`
              : `创建于 ${formatExpiry(Date.parse(secret.createdAt))}`}
          </span>
        </div>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        onClick={onRevoke}
        disabled={revoking}
        className="h-8 shrink-0 rounded-full px-2.5 text-destructive hover:bg-destructive/10 hover:text-destructive"
      >
        <Trash2 className="size-3.5" />
        吊销
      </Button>
    </div>
  );
}

/**
 * 「安全注入凭据管理」卡片：列出已存凭据元数据（绝不含明文），
 * 支持一键吊销（DELETE /api/v1/secrets/:id）并即时刷新。
 */
export function SavedSecretsSection() {
  const baseUrl = useConnectionStore((state) => state.baseUrl);
  const queryClient = useQueryClient();

  const query = useQuery({
    queryKey: [SECRETS_QUERY_ROOT, baseUrl],
    queryFn: listSavedSecrets,
    enabled: baseUrl !== "",
    staleTime: 5_000,
    refetchOnWindowFocus: true,
    retry: 1,
  });

  const revokeMutation = useMutation({
    mutationFn: (id: string) => revokeSecret(id),
    onSuccess: (_result, id) => {
      playCue("success");
      toast.success("凭据已吊销", { description: `句柄 ${id} 已彻底删除` });
      void queryClient.invalidateQueries({ queryKey: [SECRETS_QUERY_ROOT, baseUrl] });
    },
    onError: (error) => {
      playCue("error");
      toast.error(userFacingMessage(error));
    },
  });

  const secrets = query.data?.secrets ?? [];
  const unavailable = query.isError;

  return (
    <section
      aria-label="安全注入凭据管理"
      className="rounded-2xl border border-border bg-card p-4 sm:p-5"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <div className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-border bg-shell text-text-muted">
            <ShieldCheck className="size-4" />
          </div>
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-foreground">安全注入凭据管理</h2>
            <p className="mt-1 text-xs leading-relaxed text-text-secondary">
              这里只显示凭据元数据（用途 / 域名 / 字段名），明文永远不离开服务端加密保险箱。
            </p>
          </div>
        </div>
        {secrets.length > 0 && (
          <span className={cn("shrink-0 font-mono text-[11px] tabular-nums text-text-muted")}>
            {secrets.length} 条
          </span>
        )}
      </div>

      <div className="mt-4 space-y-2.5">
        {query.isPending ? (
          [0, 1].map((index) => (
            <div key={index} className="flex items-start gap-3 rounded-2xl border border-border bg-shell px-3.5 py-3">
              <Skeleton className="size-8 rounded-xl" />
              <div className="flex-1 space-y-2">
                <Skeleton className="h-4 w-36" />
                <Skeleton className="h-3 w-52" />
              </div>
            </div>
          ))
        ) : unavailable ? (
          <div className="flex items-start gap-2 rounded-2xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs text-destructive">
            <Info className="mt-0.5 size-3.5 shrink-0" />
            <span className="flex-1">
              {userFacingMessage(query.error) || "无法加载凭据列表，请稍后重试"}
            </span>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 rounded-full px-2.5 text-destructive"
              onClick={() => void query.refetch()}
            >
              重试
            </Button>
          </div>
        ) : secrets.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-border bg-shell/60 px-4 py-6 text-center">
            <p className="text-xs text-text-secondary">
              暂无已保存凭据。安全注入弹窗里勾选「加密保存供后续复用」后会出现在这里。
            </p>
          </div>
        ) : (
          secrets.map((secret) => (
            <SecretRow
              key={secret.id}
              secret={secret}
              revoking={revokeMutation.isPending && revokeMutation.variables === secret.id}
              onRevoke={() => {
                if (revokeMutation.isPending) return;
                revokeMutation.mutate(secret.id);
              }}
            />
          ))
        )}
      </div>
    </section>
  );
}
