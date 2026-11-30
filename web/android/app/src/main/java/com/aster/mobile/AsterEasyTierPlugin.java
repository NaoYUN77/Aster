package com.aster.mobile;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Capacitor bridge for the embedded EasyTier --no-tun client. The web setup page
 * pastes an {@code aster://pair} link; this plugin starts the JNI wrapper and
 * returns the loopback HTTP origin the API client should use.
 */
@CapacitorPlugin(name = "AsterEasyTier")
public class AsterEasyTierPlugin extends Plugin {

    @PluginMethod
    public void startFromPairLink(PluginCall call) {
        String link = call.getString("link", "");
        if (link == null || link.trim().isEmpty()) {
            call.reject("配对链接不能为空");
            return;
        }
        try {
            String localUrl = AsterEasyTier.connect(getContext(), link.trim());
            int port = 0;
            int colon = localUrl.lastIndexOf(':');
            if (colon >= 0) {
                try {
                    port = Integer.parseInt(localUrl.substring(colon + 1));
                } catch (NumberFormatException ignored) {
                    // leave port 0; localUrl is the source of truth
                }
            }
            JSObject result = new JSObject();
            result.put("localUrl", localUrl);
            result.put("localPort", port);
            call.resolve(result);
        } catch (Exception e) {
            call.reject(e.getMessage() == null ? "无法启动 EasyTier 组网" : e.getMessage());
        }
    }

    @PluginMethod
    public void stop(PluginCall call) {
        AsterEasyTier.disconnect();
        JSObject result = new JSObject();
        result.put("stopped", true);
        call.resolve(result);
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        JSObject result = new JSObject();
        boolean running = false;
        if (AsterEasyTier.isAvailable()) {
            try {
                running = AsterEasyTier.isRunning();
            } catch (Exception ignored) {
                running = false;
            }
        }
        result.put("running", running);
        result.put("available", AsterEasyTier.isAvailable());
        String localUrl = AsterEasyTier.localUrlFromPreferences(getContext());
        if (localUrl != null && !localUrl.isEmpty()) {
            result.put("localUrl", localUrl);
        }
        call.resolve(result);
    }
}
