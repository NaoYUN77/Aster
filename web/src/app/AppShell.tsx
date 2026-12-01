import {
  createContext,
  useContext,
  useState,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router-dom";
import {
  BarChart3,
  Link2,
  LogOut,
  MessageCircle,
  Moon,
  Settings,
  Sun,
  X,
} from "lucide-react";
import asterIdleUrl from "@/assets/companion/aster-idle.png";
import { SoundToggle } from "@/components/SoundToggle";
import { Badge } from "@/components/ui/badge";
import { useConnectors } from "@/features/connectors/use-connectors";
import { USE_MOCK } from "@/lib/env";
import { stopAndroidKeepAlive } from "@/lib/android-keepalive";
import { platformLabel } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/store/auth";
import { useApprovalStore } from "@/store/approvals";
import { useChatStore } from "@/store/chat";
import { useSubagentStore } from "@/store/subagents";
import { useThemeStore } from "@/store/theme";

const CONNECTION_META = {
  open: { label: "已连接", dot: "bg-online", text: "text-text-secondary" },
  connecting: { label: "连接中", dot: "bg-warning", text: "text-warning" },
  reconnecting: { label: "重连中", dot: "bg-warning", text: "text-warning" },
  closed: { label: "未连接", dot: "bg-destructive", text: "text-destructive" },
} as const;

type MobileNavContextValue = {
  openMobileNav: () => void;
};

const MobileNavContext = createContext<MobileNavContextValue>({
  openMobileNav: () => {},
});

export function useMobileNav() {
  return useContext(MobileNavContext);
}

const NAV_ITEMS = [
  { path: "/", label: "对话", shortLabel: "对话", icon: MessageCircle },
  { path: "/connectors", label: "连接器", shortLabel: "连接", icon: Link2 },
  { path: "/usage", label: "用量", shortLabel: "用量", icon: BarChart3 },
  { path: "/settings", label: "设置", shortLabel: "设置", icon: Settings },
] as const;

export function AppShell({ children }: { children: ReactNode }) {
  const [mobileOpen, setMobileOpen] = useState(false);

  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const sseState = useChatStore((state) => state.sseState);
  const resetChat = useChatStore((state) => state.reset);
  const logout = useAuthStore((state) => state.logout);
  const resolvedTheme = useThemeStore((state) => state.resolved);
  const toggleTheme = useThemeStore((state) => state.toggle);
  const connectorsQuery = useConnectors();

  const connectedCount =
    connectorsQuery.data?.connectors.filter((c) => c.status === "connected")
      .length ?? 0;

  const conn = CONNECTION_META[sseState];
  const pulsing = sseState === "connecting" || sseState === "reconnecting";

  const handleNav = (to: string) => {
    setMobileOpen(false);
    navigate(to);
  };

  const handleLogout = async () => {
    setMobileOpen(false);
    void stopAndroidKeepAlive();
    await logout();
    resetChat();
    useApprovalStore.getState().clear();
    useSubagentStore.getState().clear();
    queryClient.clear();
    navigate("/login", { replace: true });
  };

  const isActive = (path: string) =>
    path === "/" ? location.pathname === "/" : location.pathname.startsWith(path);

  return (
    <MobileNavContext.Provider value={{ openMobileNav: () => setMobileOpen(true) }}>
      <div className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-shell text-foreground md:flex-row">
        {/* Desktop 64px icon rail (default accepted appearance) */}
        <aside
          className="hidden h-full w-16 shrink-0 flex-col border-r border-hairline bg-shell md:flex"
          aria-label="主导航"
        >
          <nav className="flex flex-1 flex-col items-center gap-1 px-1.5 pt-3" aria-label="主导航">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const active = isActive(item.path);
              return (
                <button
                  key={item.path}
                  type="button"
                  onClick={() => handleNav(item.path)}
                  title={item.label}
                  className={cn(
                    "relative flex w-full flex-col items-center justify-center gap-0.5 rounded-[18px] py-1.5 text-[11px] font-medium transition-colors",
                    active
                      ? "bg-selected text-foreground"
                      : "text-text-secondary hover:bg-selected/70 hover:text-foreground",
                  )}
                >
                  <Icon
                    className={cn(
                      "size-[18px] shrink-0",
                      active ? "text-primary" : "text-text-secondary",
                    )}
                  />
                  <span>{item.shortLabel}</span>
                  {item.path === "/connectors" && connectedCount > 0 && (
                    <span className="absolute right-1 top-1 size-1.5 rounded-full bg-primary" />
                  )}
                </button>
              );
            })}
          </nav>

          <div className="flex flex-col items-center gap-2 px-2 pb-3 pt-2">
            <span
              className={cn("size-2.5 rounded-full", conn.dot, pulsing && "animate-pulse")}
              title={`实时通道：${conn.label} · ${platformLabel()}`}
              aria-label={`${conn.label} · ${platformLabel()}`}
            />
            <button
              type="button"
              onClick={toggleTheme}
              className="flex size-8 items-center justify-center rounded-full text-text-secondary transition-colors hover:bg-selected hover:text-foreground"
              aria-label={resolvedTheme === "dark" ? "切换到浅色模式" : "切换到深色模式"}
              title={resolvedTheme === "dark" ? "浅色模式" : "深色模式"}
            >
              {resolvedTheme === "dark" ? (
                <Sun className="size-4" />
              ) : (
                <Moon className="size-4" />
              )}
            </button>
            <SoundToggle className="size-8 rounded-full text-text-secondary" />
          </div>
        </aside>

        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {children}
        </div>

        {/* Mobile bottom tab bar */}
        <nav
          className="flex shrink-0 items-stretch justify-around border-t border-hairline bg-stage px-1 pb-[max(env(safe-area-inset-bottom),0px)] pt-1 md:hidden"
          aria-label="主导航"
        >
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = isActive(item.path);
            return (
              <button
                key={item.path}
                type="button"
                onClick={() => handleNav(item.path)}
                className={cn(
                  "flex min-h-12 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 text-[11px] font-medium",
                  active ? "text-primary" : "text-text-secondary",
                )}
              >
                <Icon className="size-[20px]" />
                <span>{item.shortLabel}</span>
              </button>
            );
          })}
        </nav>

        {/* Mobile overflow drawer: theme / sound / logout (hamburger still available on non-chat pages) */}
        {mobileOpen && (
          <div
            className="fixed inset-0 z-50 flex bg-black/35 backdrop-blur-[1px] md:hidden"
            onClick={(event) => {
              if (event.target === event.currentTarget) setMobileOpen(false);
            }}
          >
            <div className="flex h-full w-[272px] max-w-[82vw] flex-col bg-stage shadow-2xl safe-top safe-bottom">
              <div className="flex items-center justify-between border-b border-hairline px-4 py-3.5">
                <div className="flex items-center gap-2.5">
                  <img
                    src={asterIdleUrl}
                    alt="Aster"
                    className="size-8 shrink-0 object-contain"
                    draggable={false}
                  />
                  <div>
                    <div className="flex items-center gap-1.5">
                      <span className="text-[15px] font-semibold tracking-tight">Aster</span>
                      {USE_MOCK && (
                        <Badge
                          variant="secondary"
                          className="border-0 bg-chip px-1.5 py-0 text-[10px] font-medium text-foreground"
                        >
                          Mock
                        </Badge>
                      )}
                    </div>
                    <div className={cn("mt-0.5 flex items-center gap-1.5 text-[11px]", conn.text)}>
                      <span
                        className={cn(
                          "size-1.5 rounded-full",
                          conn.dot,
                          pulsing && "animate-pulse",
                        )}
                      />
                      <span>
                        {conn.label} · {platformLabel()}
                      </span>
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setMobileOpen(false)}
                  className="flex size-10 items-center justify-center rounded-full text-text-secondary hover:bg-selected hover:text-foreground"
                  aria-label="关闭导航"
                >
                  <X className="size-4" />
                </button>
              </div>

              <nav className="flex-1 space-y-1 p-3" aria-label="移动导航">
                {NAV_ITEMS.map((item) => {
                  const Icon = item.icon;
                  const active = isActive(item.path);
                  return (
                    <button
                      key={item.path}
                      type="button"
                      onClick={() => handleNav(item.path)}
                      className={cn(
                        "flex min-h-11 w-full items-center gap-3 rounded-2xl px-3.5 text-sm font-medium transition-colors",
                        active
                          ? "bg-selected text-foreground"
                          : "text-foreground/80 hover:bg-selected/70",
                      )}
                    >
                      <Icon className={cn("size-4 shrink-0", active ? "text-primary" : "")} />
                      <span className="min-w-0 flex-1 truncate text-left">{item.label}</span>
                    </button>
                  );
                })}
              </nav>

              <div className="space-y-1.5 border-t border-hairline p-3">
                <div className="flex items-center justify-between rounded-2xl bg-selected px-3.5 py-2">
                  <span className="text-xs font-medium text-text-secondary">外观</span>
                  <button
                    type="button"
                    onClick={toggleTheme}
                    className="inline-flex h-8 items-center gap-1.5 rounded-full bg-card px-3 text-xs font-medium text-foreground"
                  >
                    {resolvedTheme === "dark" ? (
                      <>
                        <Sun className="size-3.5" />
                        <span>切换浅色</span>
                      </>
                    ) : (
                      <>
                        <Moon className="size-3.5" />
                        <span>切换深色</span>
                      </>
                    )}
                  </button>
                </div>
                <div className="flex items-center justify-between rounded-2xl bg-selected px-3.5 py-2">
                  <span className="text-xs font-medium text-text-secondary">提示音</span>
                  <SoundToggle className="size-9 rounded-full" />
                </div>
                <button
                  type="button"
                  onClick={() => void handleLogout()}
                  className="flex min-h-11 w-full items-center justify-center gap-2 rounded-2xl bg-destructive/10 text-sm font-medium text-destructive transition-colors hover:bg-destructive/15"
                >
                  <LogOut className="size-4" />
                  <span>退出登录</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </MobileNavContext.Provider>
  );
}
