package com.aster.mobile;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

import androidx.core.content.ContextCompat;

/**
 * Spec 02 §5.5 — survives reboots and app updates without the user ever opening the app.
 *
 * On BOOT_COMPLETED / MY_PACKAGE_REPLACED: if keep-alive was enabled before, restart the
 * foreground service (it resumes from its SharedPreferences config and event cursor) and re-arm
 * the WorkManager safety net.
 */
public class BootReceiver extends BroadcastReceiver {

    private static final String TAG = "BootReceiver";

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent != null ? intent.getAction() : null;
        if (!Intent.ACTION_BOOT_COMPLETED.equals(action)
            && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) {
            return;
        }

        // Restore the userspace tunnel before the keep-alive service or worker
        // try to hit http://127.0.0.1 — otherwise the loopback port is closed.
        AsterEasyTier.ensureRunning(context);
        AsterSyncWorker.schedule(context);

        if (!AsterKeepAliveService.isEnabledInPreferences(context)) {
            return;
        }
        String baseUrl = AsterKeepAliveService.baseUrlFromPreferences(context);
        if (baseUrl == null || baseUrl.trim().isEmpty()) {
            return;
        }
        try {
            Intent service = new Intent(context, AsterKeepAliveService.class);
            service.setAction(AsterKeepAliveService.ACTION_START);
            ContextCompat.startForegroundService(context, service);
        } catch (Exception e) {
            // Android 12+ restricts background FGS starts; the WorkManager tick will revive the
            // service within 15 minutes regardless, so this is a best-effort fast path only.
            Log.w(TAG, "Boot-time service restart deferred to WorkManager", e);
        }
    }
}
