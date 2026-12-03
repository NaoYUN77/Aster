import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Info, Menu, Plus, RefreshCw, Unplug } from "lucide-react";
import {
  connectorErrorText,
  type ConnectorId,
} from "@/api/connectors";
import { toApiError } from "@/api/errors";
import type { McpServerSummary } from "@/api/mcp";
import { useMobileNav } from "@/app/AppShell";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { mergeCatalog } from "./catalog";
import { ConnectorCard } from "./ConnectorCard";
import { ConnectorDetail } from "./ConnectorDetail";
import { ConnectorOAuthDialog } from "./ConnectorOAuthDialog";
import { McpOAuthDialog } from "./McpOAuthDialog";
import { McpServerCard } from "./McpServerCard";
import { McpServerDialog } from "./McpServerDialog";
import { SavedSecretsSection } from "./SavedSecretsSection";
import { SkillsSection } from "./SkillsSection";
import {
  useCancelConnectorAuthorization,
  useConnectConnector,
  useConnectors,
  useDisconnectConnector,
} from "./use-connectors";
import { useDeleteMcpServer, useMcpServers } from "./use-mcp";

export type ConnectionsSubPage = "connectors" | "mcp" | "skills" | "secrets";

const SUB_PAGE_PATH: Record<ConnectionsSubPage, string> = {
  connectors: "/connectors",
  mcp: "/connectors/mcp",
  skills: "/connectors/skills",
  secrets: "/connectors/secrets",
};

function subPageOf(pathname: string): ConnectionsSubPage {
  if (pathname.startsWith("/connectors/mcp")) return "mcp";
  if (pathname.startsWith("/connectors/skills")) return "skills";
  if (pathname.startsWith("/connectors/secrets")) return "secrets";
  return "connectors";
}

function TabButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cn(
        "inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-full px-3 text-xs font-medium transition-colors",
        active
          ? "bg-primary text-primary-foreground"
          : "text-text-secondary hover:text-foreground",
      )}
    >
      {children}
    </button>
  );
}

function CountChip({ active, children }: { active: boolean; children: React.ReactNode }) {
  return (
    <span
      className={cn(
        "font-mono text-[11px] tabular-nums",
        active ? "text-primary-foreground/80" : "text-text-muted",
      )}
    >
      {children}
    </span>
  );
}

/**
 * 「连接」四子页入口（保持左侧与移动端底部 4 个主导航不变）：
 * - `/connectors`         → 连接器（11 项内置 OAuth 连接器单列扁平展示）
 * - `/connectors/mcp`     → MCP 服务（增删改 + JSON 导入 + 两步式 OAuth 授权）
 * - `/connectors/skills`  → 技能（Agent 部署，纯展示管理）
 * - `/connectors/secrets` → 凭据（安全注入凭据元数据）
 */
export function ConnectorsPage() {
  const { openMobileNav } = useMobileNav();
  const location = useLocation();
  const navigate = useNavigate();

  const activeSubPage = subPageOf(location.pathname);

  const query = useConnectors();
  const mcpQuery = useMcpServers();
  const connectMutation = useConnectConnector();
  const disconnectMutation = useDisconnectConnector();
  const cancelMutation = useCancelConnectorAuthorization();
  const deleteMcpMutation = useDeleteMcpServer();
  const [selectedId, setSelectedId] = useState<ConnectorId | null>(null);
  const [configuringId, setConfiguringId] = useState<ConnectorId | null>(null);
  const [authMcpName, setAuthMcpName] = useState<string | null>(null);
  const [mcpDialogOpen, setMcpDialogOpen] = useState(false);
  const [editingMcp, setEditingMcp] = useState<McpServerSummary | null>(null);

  const handleDisconnect = (id: ConnectorId) => {
    if (disconnectMutation.isPending) return;
    disconnectMutation.mutate(id);
  };
  const handleCancel = (id: ConnectorId) => {
    if (cancelMutation.isPending) return;
    cancelMutation.mutate(id);
  };

  const connectors = mergeCatalog(query.data?.connectors ?? []);
  const connectedCount = connectors.filter((c) => c.status === "connected").length;
  const selected = connectors.find((connector) => connector.id === selectedId) ?? null;
  const configuring =
    connectors.find((connector) => connector.id === configuringId) ?? null;
  const loading = query.isPending;
  const apiError = query.error ? toApiError(query.error) : null;
  const disabled = apiError?.code === "CONNECTORS_DISABLED";
  const showCards = !disabled && !(query.isError && !query.data);

  const mcpServers = mcpQuery.data?.items ?? [];
  const mcpReadyCount = mcpServers.filter((s) => s.available).length;
  const mcpNeedsAuthCount = mcpServers.filter(
    (s) => s.hasOAuth && s.authStatus === "auth_required",
  ).length;
  const activeMcpServer =
    authMcpName !== null
      ? (mcpServers.find((s) => s.name === authMcpName) ?? null)
      : null;

  // 从系统浏览器授权完回到 App 时主动对齐一次服务端状态。
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "visible") {
        void query.refetch();
        void mcpQuery.refetch();
      }
    };
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [query.refetch, mcpQuery.refetch]);

  const switchSubPage = (next: ConnectionsSubPage) => {
    const target = SUB_PAGE_PATH[next];
    if (location.pathname !== target) navigate(target);
  };

  const openMcpDialog = (server: McpServerSummary | null) => {
    setEditingMcp(server);
    setMcpDialogOpen(true);
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-stage text-foreground">
      <header className="shrink-0 border-b border-hairline bg-stage/90 backdrop-blur safe-top">
        <div className="mx-auto flex min-h-14 w-full max-w-5xl flex-wrap items-center justify-between gap-2.5 px-3 py-2 sm:px-6">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5 sm:gap-3">
            <button
              type="button"
              onClick={openMobileNav}
              className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-foreground md:hidden"
              aria-label="打开导航"
            >
              <Menu className="size-4" />
            </button>
            <h1 className="shrink-0 text-base font-semibold tracking-tight">连接</h1>

            {/* 四段胶囊：连接器 / MCP / 技能 / 凭据 */}
            <div
              role="tablist"
              aria-label="连接子页面"
              className="inline-flex items-center rounded-full border border-border bg-shell p-1"
            >
              <TabButton
                active={activeSubPage === "connectors"}
                onClick={() => switchSubPage("connectors")}
              >
                <span>连接器</span>
                <CountChip active={activeSubPage === "connectors"}>
                  {connectedCount}/{connectors.length}
                </CountChip>
              </TabButton>

              <TabButton
                active={activeSubPage === "mcp"}
                onClick={() => switchSubPage("mcp")}
              >
                {mcpNeedsAuthCount > 0 && (
                  <span
                    className="size-1.5 shrink-0 rounded-full bg-attention animate-pulse"
                    aria-label={`${mcpNeedsAuthCount} 个 MCP 服务需授权`}
                  />
                )}
                <span>MCP</span>
                <CountChip active={activeSubPage === "mcp"}>
                  {mcpReadyCount}/{mcpServers.length}
                </CountChip>
              </TabButton>

              <TabButton
                active={activeSubPage === "skills"}
                onClick={() => switchSubPage("skills")}
              >
                <span>技能</span>
              </TabButton>

              <TabButton
                active={activeSubPage === "secrets"}
                onClick={() => switchSubPage("secrets")}
              >
                <span>凭据</span>
              </TabButton>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {activeSubPage === "mcp" && (
              <>
                <button
                  type="button"
                  onClick={() => void mcpQuery.refetch()}
                  disabled={mcpQuery.isFetching}
                  aria-label="刷新 MCP 服务列表"
                  title="刷新 MCP 服务"
                  className="flex size-7 items-center justify-center rounded-lg border border-border bg-card text-text-muted transition-colors hover:bg-selected hover:text-foreground disabled:opacity-50"
                >
                  <RefreshCw className={cn("size-3.5", mcpQuery.isFetching && "animate-spin")} />
                </button>
                <Button
                  type="button"
                  size="sm"
                  className="h-7 rounded-full px-3 text-xs"
                  onClick={() => openMcpDialog(null)}
                >
                  <Plus className="size-3.5" />
                  添加 MCP
                </Button>
              </>
            )}
          </div>
        </div>
      </header>

      <main className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-5xl space-y-4 px-3 py-4 sm:px-6 sm:py-6">
          {activeSubPage === "connectors" && (
            <>
              {query.isError && (
                <div className="flex items-start gap-2 rounded-2xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs text-destructive">
                  {disabled ? (
                    <Unplug className="mt-0.5 size-3.5 shrink-0" />
                  ) : (
                    <Info className="mt-0.5 size-3.5 shrink-0" />
                  )}
                  <span className="flex-1">
                    {connectorErrorText(apiError?.code)}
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
              )}

              {showCards && (
                <div className="flex flex-col gap-2.5">
                  {loading
                    ? [0, 1, 2].map((index) => (
                        <div
                          key={index}
                          className="rounded-2xl border border-border bg-card p-4"
                        >
                          <div className="flex items-start gap-3">
                            <Skeleton className="size-10 rounded-xl" />
                            <div className="flex-1 space-y-2">
                              <Skeleton className="h-4 w-24" />
                              <Skeleton className="h-3 w-32" />
                            </div>
                          </div>
                          <Skeleton className="mt-5 h-8 w-20 rounded-full" />
                        </div>
                      ))
                    : connectors.map((connector) => (
                        <ConnectorCard
                          key={connector.id}
                          connector={connector}
                          manualAuthUrl={
                            connectMutation.variables === connector.id
                              ? (connectMutation.data?.manualAuthUrl ?? null)
                              : null
                          }
                          connecting={
                            connectMutation.isPending &&
                            connectMutation.variables === connector.id
                          }
                          disconnecting={
                            disconnectMutation.isPending &&
                            disconnectMutation.variables === connector.id
                          }
                          cancelling={
                            cancelMutation.isPending &&
                            cancelMutation.variables === connector.id
                          }
                          onConnect={() => setConfiguringId(connector.id)}
                          onDisconnect={() => handleDisconnect(connector.id)}
                          onCancel={() => handleCancel(connector.id)}
                          onOpen={() => setSelectedId(connector.id)}
                        />
                      ))}
                </div>
              )}
            </>
          )}

          {activeSubPage === "mcp" && (
            <>
              {mcpQuery.isError && !mcpQuery.data && (
                <div className="flex items-start gap-2 rounded-2xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs text-destructive">
                  <Info className="mt-0.5 size-3.5 shrink-0" />
                  <span className="flex-1">
                    无法加载 MCP 服务列表：{toApiError(mcpQuery.error).message}
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-7 rounded-full px-2.5 text-destructive"
                    onClick={() => void mcpQuery.refetch()}
                  >
                    重试
                  </Button>
                </div>
              )}

              {mcpQuery.isPending ? (
                <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
                  {[0, 1, 2].map((index) => (
                    <div
                      key={index}
                      className="rounded-2xl border border-border bg-card p-4"
                    >
                      <div className="flex items-start gap-3">
                        <Skeleton className="size-9 rounded-xl" />
                        <div className="flex-1 space-y-2">
                          <Skeleton className="h-4 w-28" />
                          <Skeleton className="h-3 w-20" />
                        </div>
                      </div>
                      <Skeleton className="mt-5 h-7 w-24 rounded-full" />
                    </div>
                  ))}
                </div>
              ) : mcpServers.length === 0 ? (
                <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border bg-card/40 px-6 py-14 text-center">
                  <p className="text-sm font-medium text-foreground">暂未配置 MCP 服务</p>
                  <Button
                    type="button"
                    size="sm"
                    className="mt-4 h-8 rounded-full px-4 text-xs"
                    onClick={() => openMcpDialog(null)}
                  >
                    <Plus className="size-3.5" />
                    添加 MCP
                  </Button>
                </div>
              ) : (
                <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
                  {mcpServers.map((server) => (
                    <McpServerCard
                      key={server.name}
                      server={server}
                      onAuthorize={(target) => setAuthMcpName(target.name)}
                      onEdit={
                        server.managed === false
                          ? undefined
                          : (target) => openMcpDialog(target)
                      }
                      onDelete={
                        server.managed === false
                          ? undefined
                          : (target) => {
                              if (deleteMcpMutation.isPending) return;
                              deleteMcpMutation.mutate(target.name);
                            }
                      }
                      deleting={
                        deleteMcpMutation.isPending &&
                        deleteMcpMutation.variables === server.name
                      }
                    />
                  ))}
                </div>
              )}
            </>
          )}

          {activeSubPage === "skills" && <SkillsSection />}

          {activeSubPage === "secrets" && <SavedSecretsSection />}
        </div>
      </main>

      <ConnectorDetail
        connector={selected}
        open={selected !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedId(null);
        }}
        isMock={query.data?.mock === true}
      />

      <ConnectorOAuthDialog
        connector={configuring}
        open={configuring !== null}
        onOpenChange={(open) => {
          if (!open) setConfiguringId(null);
        }}
      />

      <McpOAuthDialog
        server={activeMcpServer}
        open={activeMcpServer !== null}
        onOpenChange={(open) => {
          if (!open) setAuthMcpName(null);
        }}
      />

      <McpServerDialog
        open={mcpDialogOpen}
        onOpenChange={(open) => {
          setMcpDialogOpen(open);
          if (!open) setEditingMcp(null);
        }}
        editing={editingMcp}
      />
    </div>
  );
}
