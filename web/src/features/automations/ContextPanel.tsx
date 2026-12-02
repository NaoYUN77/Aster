import { useNavigate } from "react-router-dom";
import type { ContextOccupancySnapshot } from "@/api/usage";
import { useConnectors } from "@/features/connectors/use-connectors";
import { useMcpServers } from "@/features/connectors/use-mcp";
import { CONNECTOR_CATALOG, connectorName } from "@/features/connectors/catalog";
import { formatCompactTokens, formatPercent } from "@/features/usage/format";
import { cn } from "@/lib/utils";

function contextRows(occupancy: ContextOccupancySnapshot | undefined) {
  if (!occupancy) {
    return {
      used: 0,
      windowSize: null as number | null,
      remaining: null as number | null,
      ratio: null as number | null,
      model: null as string | null,
      rows: [] as { label: string; tokens: number; swatch: string }[],
    };
  }
  const used = occupancy.usedTokens;
  const windowSize = occupancy.contextWindow;
  const remaining =
    windowSize != null ? Math.max(0, windowSize - used) : null;
  const uncached = occupancy.inputTokens + occupancy.cacheWriteTokens;
  return {
    used,
    windowSize,
    remaining,
    ratio: occupancy.ratio,
    model: occupancy.modelId ?? occupancy.provider,
    rows: [
      { label: "缓存命中输入", tokens: occupancy.cacheReadTokens, swatch: "bg-foreground" },
      { label: "新增提示输入", tokens: uncached, swatch: "bg-foreground/50" },
      { label: "本轮模型输出", tokens: occupancy.outputTokens, swatch: "bg-neutral-block" },
      ...(remaining != null
        ? [{ label: "剩余窗口", tokens: remaining, swatch: "bg-border" }]
        : []),
    ],
  };
}

export function ContextPanel({
  occupancy,
}: {
  occupancy: ContextOccupancySnapshot | undefined;
}) {
  const navigate = useNavigate();
  const connectorsQuery = useConnectors();
  const mcpQuery = useMcpServers();
  const mcpServers = mcpQuery.data?.items ?? [];
  const mcpReadyCount = mcpServers.filter((s) => s.available).length;
  const mcpAuthCount = mcpServers.filter(
    (s) => s.hasOAuth && s.authStatus === "auth_required",
  ).length;
  const { used, windowSize, ratio, model, rows } = contextRows(occupancy);
  const denom = windowSize != null && windowSize > 0 ? windowSize : Math.max(used, 1);
  const segments = [
    { tokens: occupancy?.cacheReadTokens ?? 0, className: "bg-foreground" },
    {
      tokens: (occupancy?.inputTokens ?? 0) + (occupancy?.cacheWriteTokens ?? 0),
      className: "bg-foreground/50",
    },
    { tokens: occupancy?.outputTokens ?? 0, className: "bg-neutral-block" },
  ];

  const connected =
    connectorsQuery.data?.connectors.filter((c) => c.status === "connected").length ?? 0;
  const catalogIds = CONNECTOR_CATALOG.map((c) => c.id);
  const byId = new Map(
    (connectorsQuery.data?.connectors ?? []).map((c) => [c.id, c]),
  );
  const list = catalogIds.map((id) => {
    const item = byId.get(id);
    const connectedStatus = item?.status === "connected";
    return {
      id,
      name: connectorName(id),
      connected: connectedStatus,
    };
  });

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 pb-3">
      <section className="rounded-xl border border-border bg-card p-3.5">
        <div className="flex items-start justify-between gap-2">
          <div>
            <p className="text-[12px] text-text-secondary">单次请求 Context</p>
            <p className="mt-1 font-mono text-[20px] font-semibold tabular-nums leading-none text-foreground">
              {formatCompactTokens(used)}
              {windowSize != null ? ` / ${formatCompactTokens(windowSize)}` : ""}
            </p>
          </div>
          <div className="text-right">
            <p className="font-mono text-[12px] font-medium tabular-nums text-text-secondary">
              {formatPercent(ratio ?? (windowSize ? used / windowSize : null), 0)}
            </p>
            {model && (
              <p className="mt-1 max-w-[9rem] truncate font-mono text-[11px] text-text-muted" title={model}>
                {model}
              </p>
            )}
          </div>
        </div>
        <div className="mt-3 flex h-1.5 overflow-hidden rounded-full bg-border">
          {segments.map((seg, index) => {
            const width = Math.max(0, (seg.tokens / denom) * 100);
            if (width <= 0) return null;
            return (
              <span
                key={index}
                className={cn("h-full", seg.className)}
                style={{ width: `${width}%` }}
              />
            );
          })}
        </div>
        <ul className="mt-3 space-y-1.5">
          {rows.map((row) => (
            <li
              key={row.label}
              className="flex items-center justify-between text-[12px] text-text-secondary"
            >
              <span className="flex items-center gap-2">
                <span className={cn("size-1.5 rounded-full", row.swatch)} />
                {row.label}
              </span>
              <span className="font-mono tabular-nums text-foreground">
                {formatCompactTokens(row.tokens)}
              </span>
            </li>
          ))}
        </ul>
      </section>

      <section className="rounded-xl border border-border bg-card p-3.5">
        <div className="mb-2 flex items-center justify-between">
          <p className="text-[13px] font-medium text-foreground">
            已连接工具{" "}
            <span className="font-mono text-[12px] text-text-secondary">
              {connected}/{list.length || CONNECTOR_CATALOG.length}
            </span>
          </p>
          <button
            type="button"
            onClick={() => navigate("/connectors")}
            className="text-[12px] font-medium text-text-secondary transition-colors hover:text-foreground"
          >
            管理 ↗
          </button>
        </div>
        <ul>
          {list.map((item, index) => (
            <li
              key={item.id}
              className={cn(
                "flex items-center justify-between py-2 text-[13px]",
                index < list.length - 1 && "border-b border-hairline",
              )}
            >
              <span className="text-foreground">{item.name}</span>
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 text-[11.5px]",
                  item.connected ? "text-online" : "text-text-muted",
                )}
              >
                {item.connected && <span className="size-1.5 rounded-full bg-online" />}
                {item.connected ? "已连接" : "未连接"}
              </span>
            </li>
          ))}
        </ul>
      </section>

      {mcpServers.length > 0 && (
        <section className="rounded-xl border border-border bg-card p-3.5">
          <div className="mb-2 flex items-center justify-between gap-2">
            <p className="text-[13px] font-medium text-foreground">
              MCP 服务{" "}
              <span className="font-mono text-[12px] text-text-secondary">
                {mcpReadyCount}/{mcpServers.length}
              </span>
            </p>
            <button
              type="button"
              onClick={() => navigate("/connectors/mcp")}
              className={cn(
                "text-[12px] font-medium transition-colors",
                mcpAuthCount > 0
                  ? "text-attention hover:opacity-85"
                  : "text-text-secondary hover:text-foreground",
              )}
            >
              {mcpAuthCount > 0 ? `去授权 (${mcpAuthCount}) ↗` : "管理 ↗"}
            </button>
          </div>
          <ul>
            {mcpServers.map((server, index) => {
              const needsAuth = server.hasOAuth && server.authStatus === "auth_required";
              return (
                <li
                  key={server.name}
                  className={cn(
                    "flex items-center justify-between gap-2 py-2 text-[12.5px]",
                    index < mcpServers.length - 1 && "border-b border-hairline",
                  )}
                >
                  <span className="min-w-0 truncate font-mono text-foreground" title={server.name}>
                    {server.name}
                  </span>
                  <span
                    className={cn(
                      "inline-flex shrink-0 items-center gap-1.5 text-[11.5px]",
                      needsAuth
                        ? "text-attention"
                        : server.available
                          ? "text-online"
                          : "text-text-muted",
                    )}
                  >
                    <span
                      className={cn(
                        "size-1.5 rounded-full",
                        needsAuth
                          ? "bg-attention animate-pulse"
                          : server.available
                            ? "bg-online"
                            : "bg-text-muted",
                      )}
                    />
                    {needsAuth ? "需授权" : server.available ? `${server.toolCount} 工具` : "离线"}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}
