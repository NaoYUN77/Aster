import { useEffect, useState, type FormEvent } from "react";
import { CheckCircle2, ExternalLink, X } from "lucide-react";
import type { McpServerSummary, McpSignInStartResult } from "@/api/mcp";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { openAuthUrl } from "@/lib/open-auth-url";
import { useCompleteMcpOAuth, useStartMcpOAuth } from "./use-mcp";

type RedirectSession = Extract<McpSignInStartResult, { kind: "redirect" }>;

/**
 * 两步式 MCP OAuth 授权弹窗（与 Stitch 定稿一致）：
 * - 步骤 1：发起 /oauth/start 并打开浏览器授权页，等待服务端自动回调热重连（SSE mcp.changed 自动闭合）；
 * - 步骤 2（可选）：若跨网/移动端无法直达回调，粘贴浏览器回调 URL 调用 /oauth/complete 立即热重连。
 */
export function McpOAuthDialog({
  server,
  open,
  onOpenChange,
}: {
  server: McpServerSummary | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const startMutation = useStartMcpOAuth();
  const completeMutation = useCompleteMcpOAuth();

  const [session, setSession] = useState<RedirectSession | null>(null);
  const [pastedUrl, setPastedUrl] = useState("");
  const [wasAuthRequired, setWasAuthRequired] = useState(false);

  // 打开新服务弹窗时重置本地会话态
  useEffect(() => {
    if (!open || !server) {
      setSession(null);
      setPastedUrl("");
      setWasAuthRequired(false);
      return;
    }
    setWasAuthRequired(server.authStatus === "auth_required");
  }, [open, server?.name]);

  // 服务端通过自动回调 + SSE `mcp.changed` 完成授权后自动关闭弹窗
  useEffect(() => {
    if (!open || !server || !session) return;
    if (wasAuthRequired && server.authStatus === "authorized" && server.available) {
      onOpenChange(false);
    }
  }, [open, server?.authStatus, server?.available, session, wasAuthRequired, onOpenChange]);

  if (!server) return null;

  const handleOpenAuthorization = async () => {
    if (session) {
      await openAuthUrl(session.authorizationUrl);
      return;
    }
    const result = await startMutation.mutateAsync({
      serverName: server.name,
      mode: "web",
    });
    if (result.kind === "redirect") {
      setSession(result);
    } else {
      onOpenChange(false);
    }
  };

  const handleSubmitPastedUrl = async (event: FormEvent) => {
    event.preventDefault();
    if (!session) return;
    const trimmed = pastedUrl.trim();
    if (!trimmed) return;
    await completeMutation.mutateAsync({
      serverName: server.name,
      state: session.state,
      redirectUrl: trimmed,
    });
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        hideClose
        className="w-[min(480px,calc(100vw-24px))] max-w-none gap-0 overflow-hidden rounded-2xl border border-border bg-card p-0 text-foreground shadow-2xl"
      >
        <DialogDescription className="sr-only">
          在浏览器中完成 MCP OAuth 授权，或手动粘贴回调链接完成热重连。
        </DialogDescription>
        {/* Header */}
        <div className="flex items-center justify-between gap-2 border-b border-hairline px-5 py-4">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <DialogTitle className="truncate text-[14.5px] font-semibold tracking-tight text-foreground">
              授权 MCP 服务 · {server.name}
            </DialogTitle>
            <span className="shrink-0 rounded-full border border-hairline bg-shell px-2 py-0.5 font-mono text-[10.5px] text-text-secondary">
              HTTP · OAuth 2.0
            </span>
          </div>
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            aria-label="关闭授权弹窗"
            className="flex size-7 shrink-0 items-center justify-center rounded-lg text-text-muted transition-colors hover:bg-selected hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="space-y-3.5 p-5">
          {/* Step 1 */}
          <div className="rounded-xl border border-hairline bg-shell p-4">
            <div className="flex items-center gap-2">
              <span className="rounded-md border border-border bg-card px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-text-secondary">
                步骤 1
              </span>
              <h3 className="text-[13px] font-semibold text-foreground">
                在浏览器中完成授权
              </h3>
            </div>

            <Button
              type="button"
              onClick={() => void handleOpenAuthorization()}
              disabled={startMutation.isPending}
              className="mt-3 h-9 w-full rounded-full bg-primary text-xs font-semibold text-primary-foreground hover:opacity-90"
            >
              {startMutation.isPending ? (
                <Spinner className="size-3.5" />
              ) : (
                <ExternalLink className="size-3.5" />
              )}
              {session ? "重新打开授权页面" : "打开授权页面"}
            </Button>

            <div className="mt-2.5 flex items-center gap-2 text-[11.5px] text-text-secondary">
              {session ? (
                <>
                  <span className="size-1.5 shrink-0 rounded-full bg-online animate-pulse" aria-hidden />
                  <span>等待服务端自动回调中… 完成后将自动热重连</span>
                </>
              ) : (
                <>
                  <CheckCircle2 className="size-3.5 shrink-0 text-text-muted" aria-hidden />
                  <span>点击后将在系统浏览器打开授权页，回调成功即自动上线</span>
                </>
              )}
            </div>
          </div>

          {/* Step 2 (optional manual paste fallback) */}
          <form
            onSubmit={(event) => void handleSubmitPastedUrl(event)}
            className="rounded-xl border border-hairline bg-shell p-4"
          >
            <div className="flex items-center gap-2">
              <span className="rounded-md border border-border bg-card px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-text-muted">
                步骤 2（可选）
              </span>
              <h3 className="text-[13px] font-semibold text-foreground">
                无法自动跳转？粘贴回调链接
              </h3>
            </div>

            <div className="mt-3 flex flex-col gap-2 sm:flex-row">
              <input
                type="url"
                value={pastedUrl}
                onChange={(event) => setPastedUrl(event.target.value)}
                disabled={!session || completeMutation.isPending}
                placeholder="http://127.0.0.1:.../callback?code=...&state=..."
                aria-label="MCP 回调链接"
                className="h-9 min-w-0 flex-1 rounded-xl border border-border bg-card px-3 font-mono text-[11.5px] text-foreground placeholder:text-text-muted focus:border-foreground/40 focus:outline-none disabled:opacity-55"
              />
              <Button
                type="submit"
                variant="outline"
                disabled={!session || pastedUrl.trim() === "" || completeMutation.isPending}
                className="h-9 shrink-0 rounded-xl border-border bg-card px-3.5 text-xs font-medium hover:bg-selected"
              >
                {completeMutation.isPending ? <Spinner className="size-3.5" /> : "提交并热重连"}
              </Button>
            </div>
            {!session && (
              <p className="mt-2 text-[11px] text-text-muted">
                请先点击上方「打开授权页面」生成本次授权会话。
              </p>
            )}
          </form>

          <p className="text-center text-[11px] text-text-muted">
            令牌加密保存于服务端，授权成功后工具将立即上线，无需重启 Piko。
          </p>
        </div>
      </DialogContent>
    </Dialog>
  );
}
