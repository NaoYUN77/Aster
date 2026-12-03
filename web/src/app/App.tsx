import { useEffect, useState } from "react";
import { Navigate, Outlet, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { setUnauthorizedHandler } from "@/api/client";
import { BrowserWindowModal } from "@/features/browser/BrowserWindowModal";
import { ChatPage } from "@/features/chat/ChatPage";
import { useChatEvents } from "@/features/chat/use-chat-events";
import { ConnectorsPage } from "@/features/connectors/ConnectorsPage";
import { FloatingApprovalCapsule } from "@/features/approvals/FloatingApprovalCapsule";
import { CredentialRequestDialog } from "@/features/connectors/CredentialRequestDialog";
import { useConnectorResumeRefresh } from "@/features/connectors/use-connector-resume";
import { SettingsPage } from "@/features/settings/SettingsPage";
import { UsagePage } from "@/features/usage/UsagePage";
import { initNotificationListeners } from "@/lib/notifications";
import { startAndroidKeepAlive, stopAndroidKeepAlive } from "@/lib/android-keepalive";
import { isCapacitor, platform } from "@/lib/platform";
import { initAudioUnlock } from "@/lib/sound";
import { useAuthStore } from "@/store/auth";
import { isBrowserActive, useBrowserStore } from "@/store/browser";
import { useChatStore } from "@/store/chat";
import { useConnectionStore } from "@/store/connection";
import { useNotificationStore } from "@/store/notifications";
import { useSoundStore } from "@/store/sound";
import { AppShell } from "./AppShell";
import { ErrorBoundary } from "./ErrorBoundary";
import { Splash } from "./Splash";

let lastUnauthorizedAt = 0;

/** 引导超过这个时间就放弃等待，避免壳层停在启动页。 */
const BOOTSTRAP_TIMEOUT_MS = 4_000;

function useBootstrap(): boolean {
  const bootstrapConnection = useConnectionStore((state) => state.bootstrap);
  const bootstrapAuth = useAuthStore((state) => state.bootstrap);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const finish = () => {
      if (!cancelled) setReady(true);
    };
    const fallback = (error?: unknown) => {
      if (error !== undefined) console.warn("[Piko] 启动引导失败，进入设置页节点配对", error);
      useConnectionStore.setState({ ready: true, needsServer: platform() !== "web" });
      useAuthStore.setState({
        status: "anonymous",
        token: null,
        ownerId: null,
        expiresAt: null,
      });
      finish();
    };

    void (async () => {
      // 不用 Promise.allSettled：它是 ES2020 运行时 API，旧 WebView 没有。
      const boot = Promise.all([bootstrapConnection(), bootstrapAuth()]);
      const timeout = new Promise<"timeout">((resolve) => {
        window.setTimeout(() => resolve("timeout"), BOOTSTRAP_TIMEOUT_MS);
      });

      try {
        const outcome = await Promise.race([boot, timeout]);
        if (outcome === "timeout") fallback();
        else finish();
      } catch (error) {
        fallback(error);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [bootstrapAuth, bootstrapConnection]);

  return ready;
}

/**
 * Spec 02 无登录页架构：
 * - 组网成员资格即唯一边界，不再拦截登录；
 * - 原生端首次未配对节点时，直接引导进入「设置 → 节点配对」完成配置。
 */
function WorkspaceShell() {
  const needsServer = useConnectionStore((state) => state.needsServer);
  const location = useLocation();

  if (needsServer && !location.pathname.startsWith("/settings")) {
    return <Navigate to="/settings" replace />;
  }

  return <AuthenticatedShell />;
}

/** 访问旧路径 /browser 时重定向回对话页；若浏览器正活跃则顺手打开放大窗口。 */
function LegacyBrowserRedirect() {
  useEffect(() => {
    const state = useBrowserStore.getState();
    if (isBrowserActive(state.status) || state.pendingHandoff !== null) {
      state.setWindowOpen(true);
    }
  }, []);
  return <Navigate to="/" replace />;
}

/** 常驻外壳：SSE 与按需浏览器窗口 / 安全注入弹窗在对话/连接/用量/设置页之间保持。 */
function AuthenticatedShell() {
  const navigate = useNavigate();
  const location = useLocation();
  useChatEvents();
  useConnectorResumeRefresh();

  const authStatus = useAuthStore((s) => s.status);
  const baseUrl = useConnectionStore((s) => s.baseUrl);
  const notifyHydrated = useNotificationStore((s) => s.hydrated);
  const notifyEnabled = useNotificationStore((s) => s.enabled);
  const notifyPermission = useNotificationStore((s) => s.permission);
  const keepAliveEnabled = useNotificationStore((s) => s.keepAliveEnabled);
  const muted = useSoundStore((s) => s.muted);

  useEffect(() => {
    void useSoundStore.getState().hydrate();
    void useNotificationStore.getState().hydrate();
    const stopAudio = initAudioUnlock();
    const stopNotify = initNotificationListeners(() => navigate("/"));
    return () => {
      stopAudio();
      stopNotify();
    };
  }, [navigate]);

  useEffect(() => {
    if (!isCapacitor() || !notifyHydrated) return;
    const shouldRun =
      authStatus === "authenticated" &&
      baseUrl !== "" &&
      keepAliveEnabled &&
      notifyEnabled &&
      notifyPermission === "granted";

    if (shouldRun) {
      void startAndroidKeepAlive({
        baseUrl,
        muted,
        notifyEnabled,
      });
    } else {
      void stopAndroidKeepAlive();
    }
  }, [authStatus, baseUrl, notifyHydrated, keepAliveEnabled, notifyEnabled, notifyPermission, muted]);

  return (
    <AppShell>
      <ErrorBoundary>
        <Outlet />
      </ErrorBoundary>
      <BrowserWindowModal />
      <FloatingApprovalCapsule />
      <CredentialRequestDialog suppressInjection={location.pathname === "/"} />
    </AppShell>
  );
}

export function App() {
  const ready = useBootstrap();

  useEffect(() => {
    setUnauthorizedHandler(() => {
      const now = Date.now();
      if (now - lastUnauthorizedAt < 3000) return;
      lastUnauthorizedAt = now;
      useChatStore.getState().reset();
      toast.error("服务器拒绝了请求（401）。请在「设置 → 节点配对」确认已通过配对链接直连组网");
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  if (!ready) return <Splash />;

  return (
    <ErrorBoundary>
      <Routes>
        <Route element={<WorkspaceShell />}>
          <Route path="/" element={<ChatPage />} />
          <Route path="/browser" element={<LegacyBrowserRedirect />} />
          <Route path="/connectors" element={<ConnectorsPage />} />
          <Route path="/connectors/mcp" element={<ConnectorsPage />} />
          <Route path="/usage" element={<UsagePage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/settings/models" element={<SettingsPage />} />
        </Route>
        <Route path="/setup" element={<Navigate to="/settings" replace />} />
        <Route path="/login" element={<Navigate to="/" replace />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </ErrorBoundary>
  );
}
