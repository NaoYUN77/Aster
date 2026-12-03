package com.aster.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Log;

import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.FutureTask;

/**
 * JNI bridge to {@code crates/aster-easytier-jni}. Starts the shared EasyTier
 * {@code --no-tun} client from an {@code aster://pair} link and exposes the
 * loopback origin ({@code http://127.0.0.1:<port>}) the WebView and keep-alive
 * service should use. Never uses {@code VpnService}.
 *
 * {@link #connect} is strictly idempotent: all starts funnel through a
 * single-thread executor guarded by the class monitor. A call whose pairing
 * link matches the already-running (or still-starting) tunnel reuses it and
 * returns the stored {@code localUrl} immediately — a freshly started tunnel
 * is never torn down and rebuilt just because two callers raced.
 */
public final class AsterEasyTier {

    private static final String TAG = "AsterEasyTier";

    static final String PREFS_NAME = "aster_easytier";
    static final String PREF_PAIR_LINK = "pairLink";
    static final String PREF_LOCAL_PORT = "localPort";
    static final String PREF_LOCAL_URL = "localUrl";

    private static boolean loadAttempted;
    private static boolean loaded;

    /** Serializes every tunnel start/stop so connect races collapse into one rebuild. */
    private static final ExecutorService CONNECT_EXECUTOR = Executors.newSingleThreadExecutor();

    /** Pairing link whose tunnel is currently healthy; cleared on disconnect(). */
    private static String activePairLink = "";
    /** In-flight connect task + the link it is bringing up; null once settled. */
    private static FutureTask<String> inFlight = null;
    private static String inFlightLink = "";

    private AsterEasyTier() {}

    public static synchronized boolean isAvailable() {
        ensureLoaded();
        return loaded;
    }

    private static void ensureLoaded() {
        if (loadAttempted) return;
        loadAttempted = true;
        try {
            System.loadLibrary("aster_easytier_jni");
            loaded = true;
        } catch (UnsatisfiedLinkError e) {
            Log.w(TAG, "EasyTier JNI library is not packaged on this ABI", e);
            loaded = false;
        }
    }

    /** Start (or restart) the userspace client. Returns the bound loopback port. */
    public static native int startFromPairLink(String link);

    public static native void stop();

    public static native boolean isRunning();

    public static native String renderConfig(String link, String bind);

    /**
     * Start the tunnel, persist the pairing link and loopback origin, and return
     * {@code http://127.0.0.1:<port>}. Idempotent per pairing link:
     *
     * 1. Same link already running and healthy → reuse the live tunnel.
     * 2. Same link currently starting → coalesce onto the in-flight task.
     * 3. Otherwise (new link, or the node died) → one serialized rebuild.
     */
    public static String connect(Context context, String link) {
        if (!isAvailable()) {
            throw new IllegalStateException("EasyTier 原生库不可用（需要 arm64-v8a JNI）");
        }
        final String normalized = link == null ? "" : link.trim();
        if (normalized.isEmpty()) {
            throw new IllegalArgumentException("配对链接不能为空");
        }
        final Context appContext = context.getApplicationContext();

        final FutureTask<String> task;
        synchronized (AsterEasyTier.class) {
            if (normalized.equals(activePairLink) && safeIsRunning()) {
                String url = localUrlFromPreferences(appContext);
                if (url != null && !url.trim().isEmpty()) {
                    return url;
                }
                // Running but the stored origin is missing — drop through to a rebuild.
            }
            if (inFlight != null && normalized.equals(inFlightLink)) {
                task = inFlight;
            } else {
                task = new FutureTask<>(() -> doConnect(appContext, normalized));
                inFlight = task;
                inFlightLink = normalized;
                CONNECT_EXECUTOR.execute(task);
            }
        }
        try {
            return task.get();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("等待 EasyTier 启动被中断", e);
        } catch (ExecutionException e) {
            Throwable cause = e.getCause();
            if (cause instanceof RuntimeException) {
                throw (RuntimeException) cause;
            }
            throw new IllegalStateException(
                cause == null || cause.getMessage() == null ? "无法启动 EasyTier 组网" : cause.getMessage(),
                cause);
        } finally {
            synchronized (AsterEasyTier.class) {
                if (inFlight == task) {
                    inFlight = null;
                    inFlightLink = "";
                }
            }
        }
    }

    private static String doConnect(Context context, String link) {
        int port = startFromPairLink(link);
        if (port <= 0 || port > 65535) {
            throw new IllegalStateException("EasyTier 未返回有效的本地端口");
        }
        String url = "http://127.0.0.1:" + port;
        synchronized (AsterEasyTier.class) {
            activePairLink = link;
        }
        persist(context, link, port, url);
        return url;
    }

    public static void disconnect() {
        synchronized (AsterEasyTier.class) {
            activePairLink = "";
        }
        // Queue behind any in-flight connect so stop() cannot tear the tunnel down
        // mid-start; the same single thread owns every lifecycle transition.
        CONNECT_EXECUTOR.execute(() -> {
            if (!isAvailable()) return;
            try {
                stop();
            } catch (Exception e) {
                Log.w(TAG, "Failed to stop EasyTier client", e);
            }
        });
    }

    /**
     * Rejoin the last saved pairing network. Used by BootReceiver, WorkManager and
     * the keep-alive service so a reboot can restore {@code 127.0.0.1:<port>}
     * before SSE or poll starts. Safe to call concurrently with connect() — a
     * duplicate restore reuses the running or already-starting tunnel.
     */
    public static boolean ensureRunning(Context context) {
        if (!isAvailable()) return false;
        String link = prefs(context).getString(PREF_PAIR_LINK, "");
        if (link == null || link.trim().isEmpty()) {
            return false;
        }
        String normalized = link.trim();
        synchronized (AsterEasyTier.class) {
            if (normalized.equals(activePairLink) && safeIsRunning()) {
                return true;
            }
        }
        try {
            connect(context, normalized);
            return true;
        } catch (Exception e) {
            Log.w(TAG, "Failed to restore EasyTier tunnel", e);
            return false;
        }
    }

    private static boolean safeIsRunning() {
        try {
            return isRunning();
        } catch (Exception e) {
            Log.w(TAG, "isRunning check failed", e);
            return false;
        }
    }

    public static String localUrlFromPreferences(Context context) {
        return prefs(context).getString(PREF_LOCAL_URL, "");
    }

    public static String pairLinkFromPreferences(Context context) {
        return prefs(context).getString(PREF_PAIR_LINK, "");
    }

    static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    private static void persist(Context context, String link, int port, String url) {
        prefs(context).edit()
            .putString(PREF_PAIR_LINK, link)
            .putInt(PREF_LOCAL_PORT, port)
            .putString(PREF_LOCAL_URL, url)
            .apply();
        // Keep-alive / WorkManager resume from this origin after process death.
        AsterKeepAliveService.prefs(context)
            .edit()
            .putString(AsterKeepAliveService.PREF_BASE_URL, url)
            .apply();
    }
}
