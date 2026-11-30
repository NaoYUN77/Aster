package com.aster.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Log;

/**
 * JNI bridge to {@code crates/aster-easytier-jni}. Starts the shared EasyTier
 * {@code --no-tun} client from an {@code aster://pair} link and exposes the
 * loopback origin ({@code http://127.0.0.1:<port>}) the WebView and keep-alive
 * service should use. Never uses {@code VpnService}.
 */
public final class AsterEasyTier {

    private static final String TAG = "AsterEasyTier";

    static final String PREFS_NAME = "aster_easytier";
    static final String PREF_PAIR_LINK = "pairLink";
    static final String PREF_LOCAL_PORT = "localPort";
    static final String PREF_LOCAL_URL = "localUrl";

    private static boolean loadAttempted;
    private static boolean loaded;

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
     * {@code http://127.0.0.1:<port>}.
     */
    public static String connect(Context context, String link) {
        if (!isAvailable()) {
            throw new IllegalStateException("EasyTier 原生库不可用（需要 arm64-v8a JNI）");
        }
        if (link == null || link.trim().isEmpty()) {
            throw new IllegalArgumentException("配对链接不能为空");
        }
        int port = startFromPairLink(link.trim());
        if (port <= 0 || port > 65535) {
            throw new IllegalStateException("EasyTier 未返回有效的本地端口");
        }
        String url = "http://127.0.0.1:" + port;
        persist(context, link.trim(), port, url);
        return url;
    }

    public static void disconnect() {
        if (!isAvailable()) return;
        try {
            stop();
        } catch (Exception e) {
            Log.w(TAG, "Failed to stop EasyTier client", e);
        }
    }

    /**
     * Rejoin the last saved pairing network. Used by BootReceiver, WorkManager and
     * the keep-alive service so a reboot can restore {@code 127.0.0.1:<port>}
     * before SSE or poll starts.
     */
    public static boolean ensureRunning(Context context) {
        if (!isAvailable()) return false;
        try {
            if (isRunning()) return true;
        } catch (Exception e) {
            Log.w(TAG, "isRunning check failed", e);
        }
        String link = prefs(context).getString(PREF_PAIR_LINK, "");
        if (link == null || link.trim().isEmpty()) {
            return false;
        }
        try {
            connect(context, link);
            return true;
        } catch (Exception e) {
            Log.w(TAG, "Failed to restore EasyTier tunnel", e);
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
