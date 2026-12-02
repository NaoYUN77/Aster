import { ExternalLink, Globe, KeyRound, Terminal } from "lucide-react";
import type { McpServerSummary } from "@/api/mcp";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export function McpServerCard({
  server,
  onAuthorize,
}: {
  server: McpServerSummary;
  onAuthorize: (server: McpServerSummary) => void;
}) {
  const needsAuth = server.hasOAuth && server.authStatus === "auth_required";
  const isAuthorized = server.hasOAuth && server.authStatus === "authorized";
  const isHttp = server.transport === "http";

  const statusMeta = needsAuth
    ? { label: "需授权", dot: "bg-attention animate-pulse", text: "text-attention" }
    : server.available
      ? {
          label: server.hasOAuth ? "已授权" : "本地直连",
          dot: "bg-online",
          text: "text-online",
        }
      : isAuthorized
        ? { label: "重连中", dot: "bg-warning", text: "text-warning" }
        : { label: "离线", dot: "bg-text-muted", text: "text-text-muted" };

  return (
    <article
      className={cn(
        "flex min-w-0 flex-col justify-between rounded-2xl border bg-card p-4 transition-colors",
        needsAuth ? "border-attention-border" : "border-border",
      )}
    >
      <div className="min-w-0">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-xl border border-hairline bg-shell text-foreground">
              {isHttp ? <Globe className="size-4" /> : <Terminal className="size-4" />}
            </span>
            <div className="min-w-0">
              <h3 className="truncate text-sm font-semibold tracking-tight text-foreground" title={server.name}>
                {server.name}
              </h3>
              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                <span className="rounded-md border border-hairline bg-shell px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase text-text-secondary">
                  {server.transport}
                </span>
                <span className="font-mono text-[11px] tabular-nums text-text-muted">
                  {server.toolCount} 工具
                </span>
              </div>
            </div>
          </div>

          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-1.5 text-[11.5px] font-medium",
              statusMeta.text,
            )}
          >
            <span className={cn("size-1.5 rounded-full", statusMeta.dot)} aria-hidden />
            {statusMeta.label}
          </span>
        </div>

        {server.url ? (
          <p
            className="mt-3 truncate font-mono text-[11.5px] text-text-muted"
            title={server.url}
          >
            {server.url}
          </p>
        ) : (
          <p className="mt-3 text-[12px] text-text-secondary">
            本地子进程直连，无需 OAuth 认证。
          </p>
        )}

        {server.lastErrorCode && needsAuth && (
          <p className="mt-2 rounded-lg border border-attention-border/70 bg-attention-bg px-2.5 py-1.5 text-[11px] text-attention">
            访问令牌未就绪或已失效，请重新授权
          </p>
        )}
      </div>

      <div className="mt-4 flex items-center justify-between gap-2 border-t border-hairline pt-3">
        <span className="font-mono text-[11px] text-text-muted">
          {server.hasOAuth ? "OAuth 2.0" : "本地进程"}
        </span>

        {server.hasOAuth ? (
          needsAuth ? (
            <Button
              type="button"
              size="sm"
              onClick={() => onAuthorize(server)}
              className="h-7 rounded-full bg-primary px-3 text-xs font-medium text-primary-foreground hover:opacity-90"
            >
              <KeyRound className="size-3" />
              去授权
            </Button>
          ) : (
            <button
              type="button"
              onClick={() => onAuthorize(server)}
              className="inline-flex h-7 items-center gap-1 rounded-full border border-border bg-shell px-3 text-[11.5px] font-medium text-text-secondary transition-colors hover:bg-selected hover:text-foreground"
            >
              重新授权
              <ExternalLink className="size-3" />
            </button>
          )
        ) : (
          <span className="text-[11px] text-text-muted">自动托管</span>
        )}
      </div>
    </article>
  );
}
