import { useEffect, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  BatteryCharging,
  Bell,
  Check,
  CheckCircle2,
  Copy,
  FlaskConical,
  Link2,
  Menu,
  Play,
  PlugZap,
  Server,
  SlidersHorizontal,
  Smartphone,
  UserRound,
  Volume2,
  XCircle,
} from "lucide-react";
import { toast } from "sonner";
import { useMobileNav } from "@/app/AppShell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useConnectors } from "@/features/connectors/use-connectors";
import { ModelConfigPage } from "@/features/models/ModelConfigPage";
import {
  getAndroidKeepAliveStatus,
  requestAndroidBatteryExemption,
  type AndroidKeepAliveStatus,
} from "@/lib/android-keepalive";
import { parsePairLink, type PairLink } from "@/lib/pair-link";
import { isCapacitor, isNative, isTauri, platformLabel } from "@/lib/platform";
import { playCue, type SoundCue } from "@/lib/sound";
import { storageGet } from "@/lib/storage";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/store/auth";
import { useChatStore } from "@/store/chat";
import {
  useConnectionStore,
  type ConnectionTestResult,
} from "@/store/connection";
import { useNotificationStore } from "@/store/notifications";
import { useSoundStore } from "@/store/sound";
import { useThemeStore, type ThemeMode } from "@/store/theme";
import { EvalCapturesCard } from "./EvalCapturesCard";
import { ReplyStyleCard } from "./ReplyStyleCard";
import { ServerAddressForm } from "./ServerAddressForm";

const SSE_LABEL = {
  open: "已连接",
  connecting: "连接中",
  reconnecting: "重连中",
  closed: "未连接",
} as const;

function Section({
  icon,
  title,
  badge,
  right,
  children,
}: {
  icon: ReactNode;
  title: string;
  badge?: string;
  right?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="flex min-w-0 flex-col justify-between rounded-2xl border border-border bg-card p-4 sm:p-5">
      <div className="min-w-0">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex min-w-0 flex-wrap items-center gap-2 text-sm font-semibold tracking-tight text-foreground">
            <span className="shrink-0 text-text-muted">{icon}</span>
            <span>{title}</span>
            {badge && (
              <span className="shrink-0 rounded-full border border-hairline bg-shell px-2 py-0.5 text-[10.5px] font-normal text-text-muted">
                {badge}
              </span>
            )}
          </h2>
          {right}
        </div>
        {children}
      </div>
    </section>
  );
}

export function SettingsPage() {
  const { openMobileNav } = useMobileNav();
  const navigate = useNavigate();
  const location = useLocation();

  // 与 ConnectorsPage 相同的分段双子页：/settings → 常规，/settings/models → 模型与厂商。
  const activeSubPage: "general" | "models" = location.pathname.startsWith("/settings/models")
    ? "models"
    : "general";
  const switchSubPage = (next: "general" | "models") => {
    const target = next === "models" ? "/settings/models" : "/settings";
    if (location.pathname !== target) navigate(target);
  };

  const baseUrl = useConnectionStore((state) => state.baseUrl);
  const needsServer = useConnectionStore((state) => state.needsServer);
  const testConnection = useConnectionStore((state) => state.testConnection);
  const ownerId = useAuthStore((state) => state.ownerId);
  const sseState = useChatStore((state) => state.sseState);
  const muted = useSoundStore((state) => state.muted);
  const toggleSound = useSoundStore((state) => state.toggle);
  const notifyEnabled = useNotificationStore((state) => state.enabled);
  const keepAliveEnabled = useNotificationStore((state) => state.keepAliveEnabled);
  const notifyPermission = useNotificationStore((state) => state.permission);
  const requestNotifyPermission = useNotificationStore((state) => state.requestPermission);
  const setNotifyEnabled = useNotificationStore((state) => state.setEnabled);
  const setKeepAliveEnabled = useNotificationStore((state) => state.setKeepAliveEnabled);
  const sendNotification = useNotificationStore((state) => state.notify);
  const themeMode = useThemeStore((state) => state.mode);
  const setThemeMode = useThemeStore((state) => state.setMode);
  const connectorsQuery = useConnectors();

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [keepAliveStatus, setKeepAliveStatus] = useState<AndroidKeepAliveStatus | null>(null);
  const [pairInfo, setPairInfo] = useState<PairLink | null>(null);

  // EasyTier 配对连接时 baseUrl 是本地 127.0.0.1 转发口，主显示要换成真实 Peer 节点。
  useEffect(() => {
    let active = true;
    void storageGet("pairLink").then((stored) => {
      if (!active) return;
      const parsed = stored ? parsePairLink(stored) : null;
      setPairInfo(parsed?.ok === true ? parsed.params : null);
    });
    return () => {
      active = false;
    };
  }, [baseUrl]);

  const isLoopback = /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(baseUrl);
  const peerDisplay = pairInfo !== null && isLoopback ? pairInfo : null;

  useEffect(() => {
    if (!isCapacitor()) return;
    let active = true;
    const refresh = () => {
      void getAndroidKeepAliveStatus().then((status) => {
        if (active) setKeepAliveStatus(status);
      });
    };
    refresh();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false;
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [keepAliveEnabled, notifyEnabled, notifyPermission]);

  const connectedConnectors =
    connectorsQuery.data?.connectors.filter((c) => c.status === "connected") ?? [];

  const copyServerUrl = async () => {
    if (!baseUrl) return;
    try {
      await navigator.clipboard.writeText(baseUrl);
      setCopiedUrl(true);
      window.setTimeout(() => setCopiedUrl(false), 1600);
    } catch {
      /* 忽略剪贴板权限错误 */
    }
  };

  const runTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      setTestResult(await testConnection());
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-stage text-foreground">
      <header className="shrink-0 border-b border-hairline bg-stage/90 backdrop-blur safe-top">
        <div className="mx-auto flex min-h-14 w-full max-w-4xl flex-wrap items-center gap-2.5 px-3 py-2 sm:px-6">
          <button
            type="button"
            onClick={openMobileNav}
            className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-foreground md:hidden"
            aria-label="打开导航"
          >
            <Menu className="size-4" />
          </button>
          <h1 className="shrink-0 text-base font-semibold tracking-tight">设置</h1>

          {/* Radical Calm 顶部分段子页切换器：常规设置 vs 模型与厂商 */}
          <div
            role="tablist"
            aria-label="设置子页面"
            className="inline-flex items-center rounded-full border border-border bg-shell p-1"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeSubPage === "general"}
              onClick={() => switchSubPage("general")}
              className={cn(
                "inline-flex h-7 items-center whitespace-nowrap rounded-full px-3 text-xs font-medium transition-colors",
                activeSubPage === "general"
                  ? "bg-primary text-primary-foreground"
                  : "text-text-secondary hover:text-foreground",
              )}
            >
              常规设置
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeSubPage === "models"}
              onClick={() => switchSubPage("models")}
              className={cn(
                "inline-flex h-7 items-center whitespace-nowrap rounded-full px-3 text-xs font-medium transition-colors",
                activeSubPage === "models"
                  ? "bg-primary text-primary-foreground"
                  : "text-text-secondary hover:text-foreground",
              )}
            >
              模型与厂商
            </button>
          </div>

          <Badge
            variant="outline"
            className="ml-auto hidden rounded-full border-border bg-card font-mono text-[11px] font-normal text-text-secondary sm:inline-flex"
          >
            {platformLabel()} · EasyTier
          </Badge>
        </div>
      </header>

      <main className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-4xl space-y-4 px-3 py-4 sm:px-6 sm:py-6">
          {needsServer && (
            <div className="rounded-xl border border-attention-border bg-attention-bg px-4 py-3 text-xs text-attention">
              尚未配对 Piko 服务器节点。请在下方「节点配对与实时通道」粘贴 EasyTier 配对链接或本机地址即可直连（无需密码登录）。
            </div>
          )}

          {activeSubPage === "models" ? (
            <ModelConfigPage />
          ) : (
          <div className="grid gap-4 lg:grid-cols-2">
            {/* Card 1: 节点配对与实时通道（无登录页，配对统一收口于此） */}
            <Section
              icon={<Server className="size-4" />}
              title="节点配对与实时通道"
              badge="无密码直连"
              right={
                <span
                  className={cn(
                    "inline-flex items-center gap-1.5 text-[11.5px] font-medium",
                    sseState === "open" ? "text-online" : "text-warning",
                  )}
                >
                  <span
                    className={cn(
                      "size-1.5 rounded-full",
                      sseState === "open" ? "bg-online" : "bg-warning",
                    )}
                  />
                  {SSE_LABEL[sseState]}
                </span>
              }
            >
              <div className="space-y-3.5">
                <div>
                  <span className="mb-1.5 block text-[11.5px] font-medium text-text-muted">
                    当前节点
                  </span>
                  <div className="flex items-center gap-2 rounded-xl border border-border bg-shell px-2.5 py-2">
                    <code
                      className="min-w-0 flex-1 truncate font-mono text-xs text-foreground"
                      title={peerDisplay ? `${peerDisplay.peerUrl}` : baseUrl || "同源直连"}
                    >
                      {peerDisplay
                        ? peerDisplay.peerUrl
                        : baseUrl || "同源直连"}
                    </code>
                    {baseUrl && (
                      <button
                        type="button"
                        onClick={() => void copyServerUrl()}
                        className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-hairline bg-card text-text-muted transition-colors hover:text-foreground"
                        aria-label="复制服务器地址"
                        title="复制地址"
                      >
                        {copiedUrl ? (
                          <Check className="size-3.5 text-online" />
                        ) : (
                          <Copy className="size-3.5" />
                        )}
                      </button>
                    )}
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-7 shrink-0 rounded-lg border-border bg-card px-2.5 text-[11.5px]"
                      onClick={() => void runTest()}
                      disabled={testing || baseUrl === ""}
                    >
                      {testing ? <Spinner className="size-3" /> : <PlugZap className="size-3" />}
                      测试连接
                    </Button>
                  </div>
                  {peerDisplay && (
                    <p className="mt-1.5 font-mono text-[11px] leading-relaxed text-online">
                      网络 {peerDisplay.networkName} · Peer {peerDisplay.peerUrl}
                    </p>
                  )}
                </div>

                {testResult && (
                  <div
                    className={
                      testResult.ok
                        ? "flex items-start gap-2 rounded-xl border border-online/30 bg-online/10 px-3 py-2 text-xs text-online"
                        : "flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                    }
                  >
                    {testResult.ok ? (
                      <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" />
                    ) : (
                      <XCircle className="mt-0.5 size-3.5 shrink-0" />
                    )}
                    <span>
                      {testResult.ok
                        ? `连接成功 · 版本 ${testResult.version} · ${testResult.latencyMs} ms`
                        : `连接失败：${testResult.message}`}
                    </span>
                  </div>
                )}

                {/* 原生端或显式需要配对时在卡片内直接提供无密码配对输入；Web 端显示清晰说明 */}
                {isNative() || needsServer ? (
                  <div className="border-t border-hairline pt-3.5">
                    <ServerAddressForm
                      compact
                      initialUrl={baseUrl}
                      submitLabel="保存并连接"
                      onSaved={() => {
                        toast.success("节点配对已保存");
                        if (needsServer) navigate("/", { replace: true });
                      }}
                    />
                  </div>
                ) : (
                  <p className="border-t border-hairline pt-3 font-mono text-[11px] text-text-muted">
                    Web 端同源直连，桌面与 Android 客户端可在此粘贴 EasyTier 配对链接，无需密码登录。
                  </p>
                )}
              </div>
            </Section>

            {/* Card 2: 回复风格（内置预设 + 可选自定义补充） */}
            <Section icon={<SlidersHorizontal className="size-4" />} title="回复风格">
              <ReplyStyleCard />
            </Section>

            {/* Card 3: 外观与提示音 */}
            <Section icon={<Volume2 className="size-4" />} title="外观与系统提醒">
              <div className="space-y-4">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-[13px] font-medium text-foreground">界面主题</p>
                    <p className="mt-0.5 text-xs text-text-muted">
                      默认暗黑极简，支持浅色与系统同步
                    </p>
                  </div>
                  <div className="inline-flex shrink-0 items-center rounded-full border border-border bg-shell p-0.5">
                    {(
                      [
                        { id: "dark", label: "深色" },
                        { id: "light", label: "浅色" },
                        { id: "system", label: "系统" },
                      ] as Array<{ id: ThemeMode; label: string }>
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setThemeMode(opt.id)}
                        className={cn(
                          "h-7 rounded-full px-2.5 text-xs font-medium transition-colors",
                          themeMode === opt.id
                            ? "bg-primary text-primary-foreground"
                            : "text-text-muted hover:text-foreground",
                        )}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex items-center justify-between gap-3 border-t border-hairline pt-3.5">
                  <div className="min-w-0">
                    <p className="text-[13px] font-medium text-foreground">交互提示音</p>
                    <p className="mt-0.5 text-xs leading-relaxed text-text-muted">
                      审批请求、授权完成或异常时播放轻提示音
                    </p>
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      {(
                        [
                          { cue: "success", label: "完成" },
                          { cue: "attention", label: "提醒" },
                          { cue: "error", label: "失败" },
                        ] as Array<{ cue: SoundCue; label: string }>
                      ).map((item) => (
                        <button
                          key={item.cue}
                          type="button"
                          disabled={muted}
                          onClick={() => playCue(item.cue)}
                          className="inline-flex h-7 items-center gap-1 rounded-full border border-border bg-shell px-2.5 text-[11.5px] font-medium text-text-secondary transition-colors hover:bg-selected hover:text-foreground disabled:opacity-50"
                        >
                          <Play className="size-3" />
                          试听 · {item.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={!muted}
                    onClick={() => {
                      const willUnmute = muted;
                      toggleSound();
                      if (willUnmute) playCue("success");
                    }}
                    className="inline-flex min-h-9 shrink-0 items-center gap-2 rounded-full border border-border bg-shell py-1 pl-3 pr-1.5 transition-colors"
                  >
                    <span
                      className={cn(
                        "text-xs font-medium",
                        !muted ? "text-foreground" : "text-text-muted",
                      )}
                    >
                      {!muted ? "开启" : "关闭"}
                    </span>
                    <span
                      className={cn(
                        "flex h-5 w-9 items-center rounded-full p-0.5 transition-colors",
                        !muted ? "justify-end bg-primary" : "justify-start bg-border",
                      )}
                    >
                      <span
                        className={cn(
                          "size-4 rounded-full",
                          !muted ? "bg-primary-foreground" : "bg-card",
                        )}
                      />
                    </span>
                  </button>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-hairline pt-3.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <p className="text-[13px] font-medium text-foreground">系统通知</p>
                      <span className="rounded-full border border-hairline bg-shell px-2 py-0.5 text-[10.5px] text-text-secondary">
                        {notifyPermission === "granted"
                          ? notifyEnabled
                            ? "已开启"
                            : "已暂停"
                          : notifyPermission === "denied"
                            ? "已拒绝"
                            : notifyPermission === "unsupported"
                              ? "不支持"
                              : "未授权"}
                      </span>
                    </div>
                    <p className="mt-0.5 text-xs leading-relaxed text-text-muted">
                      {isTauri()
                        ? "关闭窗口时自动隐藏到托盘保持在线，不错过审批与定时通知"
                        : "前台展示轻量横幅，后台或切走窗口时弹出系统通知"}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    {notifyPermission === "granted" ? (
                      <>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-8 rounded-full border-border bg-shell px-3 text-xs"
                          onClick={async () => {
                            const ok = await sendNotification({
                              priority: "high",
                              cue: "attention",
                              title: "Piko 测试提醒",
                              body: "系统提醒弹窗与提示音已就绪，点击可回到对话页。",
                              forceSystem: true,
                            });
                            if (ok) toast.success("已发送测试系统通知");
                            else toast.info("系统通知当前处于暂停或不可用状态");
                          }}
                        >
                          <Bell className="size-3.5" />
                          测试
                        </Button>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={notifyEnabled}
                          onClick={() => setNotifyEnabled(!notifyEnabled)}
                          className="inline-flex min-h-9 shrink-0 items-center gap-2 rounded-full border border-border bg-shell py-1 pl-3 pr-1.5 transition-colors"
                        >
                          <span
                            className={cn(
                              "text-xs font-medium",
                              notifyEnabled ? "text-foreground" : "text-text-muted",
                            )}
                          >
                            {notifyEnabled ? "开启" : "关闭"}
                          </span>
                          <span
                            className={cn(
                              "flex h-5 w-9 items-center rounded-full p-0.5 transition-colors",
                              notifyEnabled ? "justify-end bg-primary" : "justify-start bg-border",
                            )}
                          >
                            <span
                              className={cn(
                                "size-4 rounded-full",
                                notifyEnabled ? "bg-primary-foreground" : "bg-card",
                              )}
                            />
                          </span>
                        </button>
                      </>
                    ) : notifyPermission === "default" ? (
                      <Button
                        type="button"
                        size="sm"
                        className="h-8 rounded-full bg-primary px-3.5 text-xs text-primary-foreground"
                        onClick={async () => {
                          const perm = await requestNotifyPermission();
                          if (perm === "granted") {
                            playCue("success");
                            toast.success("已开启系统提醒通知");
                          } else if (perm === "denied") {
                            toast.info("权限被拒绝，可在浏览器或系统设置中重新允许");
                          }
                        }}
                      >
                        <Bell className="size-3.5" />
                        授权通知
                      </Button>
                    ) : null}
                  </div>
                </div>

                {isCapacitor() && (
                  <div className="flex flex-wrap items-center justify-between gap-3 border-t border-hairline pt-3.5">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="text-[13px] font-medium text-foreground">Android 后台保活</p>
                        <span className="rounded-full border border-hairline bg-shell px-2 py-0.5 text-[10.5px] text-text-secondary">
                          {keepAliveStatus?.running ? "运行中" : keepAliveEnabled ? "待启动" : "已关闭"}
                        </span>
                      </div>
                      <p className="mt-0.5 text-xs leading-relaxed text-text-muted">
                        锁屏或切后台时保持实时连接，及时送达任务与审批通知
                      </p>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      {keepAliveStatus?.ignoringBatteryOptimizations ? (
                        <span className="inline-flex items-center gap-1 rounded-full border border-online/30 bg-online/10 px-2.5 py-1 text-[11px] font-medium text-online">
                          <Check className="size-3" />
                          电池白名单
                        </span>
                      ) : (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-8 rounded-full border-border bg-shell px-3 text-xs"
                          onClick={async () => {
                            const ok = await requestAndroidBatteryExemption();
                            if (!ok) {
                              toast.info("请在手机系统设置中将 Piko 设为「无限制/允许后台运行」");
                            }
                          }}
                        >
                          <BatteryCharging className="size-3.5" />
                          防杀后台
                        </Button>
                      )}
                      <button
                        type="button"
                        role="switch"
                        aria-checked={keepAliveEnabled}
                        onClick={() => setKeepAliveEnabled(!keepAliveEnabled)}
                        className="inline-flex min-h-9 shrink-0 items-center gap-2 rounded-full border border-border bg-shell py-1 pl-3 pr-1.5 transition-colors"
                      >
                        <span
                          className={cn(
                            "text-xs font-medium",
                            keepAliveEnabled ? "text-foreground" : "text-text-muted",
                          )}
                        >
                          {keepAliveEnabled ? "开启" : "关闭"}
                        </span>
                        <span
                          className={cn(
                            "flex h-5 w-9 items-center rounded-full p-0.5 transition-colors",
                            keepAliveEnabled ? "justify-end bg-primary" : "justify-start bg-border",
                          )}
                        >
                          <span
                            className={cn(
                              "size-4 rounded-full",
                              keepAliveEnabled ? "bg-primary-foreground" : "bg-card",
                            )}
                          />
                        </span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </Section>

            {/* Card 3: 评测样本（一键 Bad Case / Golden 捕获的摘要与清理） */}
            <Section icon={<FlaskConical className="size-4" />} title="评测样本">
              <EvalCapturesCard />
            </Section>

            {/* Card 4: 连接器摘要 */}
            <Section icon={<Link2 className="size-4" />} title="外部连接器">
              <p className="text-xs leading-relaxed text-text-secondary">
                {connectedConnectors.length > 0
                  ? `已连接 ${connectedConnectors.length} 项：${connectedConnectors.map((c) => c.name).join(" · ")}`
                  : "尚未连接外部账号，可在连接器页按需授权。"}
              </p>
              <Button
                variant="outline"
                size="sm"
                className="mt-4 h-9 w-full rounded-full border-border bg-shell text-xs"
                onClick={() => navigate("/connectors")}
              >
                <Link2 className="size-3.5" />
                管理连接器 ↗
              </Button>
            </Section>

            {/* Card 5: 工作区与客户端摘要 */}
            <Section icon={<UserRound className="size-4" />} title="工作区与客户端">
              <dl className="divide-y divide-hairline text-xs">
                <div className="flex items-center justify-between gap-3 py-2 first:pt-0">
                  <dt className="text-text-muted">所有者</dt>
                  <dd className="truncate font-mono text-foreground">{ownerId || "owner"}</dd>
                </div>
                <div className="flex items-center justify-between gap-3 py-2">
                  <dt className="text-text-muted">运行平台</dt>
                  <dd className="inline-flex items-center gap-1.5 text-foreground">
                    <Smartphone className="size-3 text-text-muted" />
                    {platformLabel()}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-3 py-2 last:pb-0">
                  <dt className="text-text-muted">认证边界</dt>
                  <dd className="font-mono text-text-secondary">EasyTier 私有组网</dd>
                </div>
              </dl>
            </Section>
          </div>
          )}
        </div>
      </main>
    </div>
  );
}
