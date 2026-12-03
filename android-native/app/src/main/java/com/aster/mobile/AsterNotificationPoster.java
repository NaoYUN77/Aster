package com.aster.mobile;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.os.Build;
import android.util.Log;

import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;

import java.util.concurrent.atomic.AtomicInteger;

/**
 * Service-independent notification poster shared by the WorkManager poll fallback. The keep-alive
 * service posts its own toasts inline (it owns channel creation); this helper exists so the worker
 * can notify even when the service has never run in this process.
 */
public final class AsterNotificationPoster {

    private static final String TAG = "AsterNotificationPoster";
    /** Mirrors {@link AsterKeepAliveService#CHANNEL_ALERTS_V2} — fresh id, explicit sound + vibration. */
    private static final String CHANNEL_ALERTS_V2 = AsterKeepAliveService.CHANNEL_ALERTS_V2;
    private static final String CHANNEL_ALERTS_SILENT = "aster_alerts_silent";
    private static final AtomicInteger nextId = new AtomicInteger(5000);

    private AsterNotificationPoster() {}

    public static void post(Context context, String title, String body) {
        boolean muted = AsterKeepAliveService.prefs(context)
            .getBoolean(AsterKeepAliveService.PREF_MUTED, false);
        post(context, title, body, muted);
    }

    public static void post(Context context, String title, String body, boolean muted) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
                return;
            }
        }
        ensureAlertChannels(context);

        Intent launch = new Intent(context, MainActivity.class);
        launch.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_NEW_TASK);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent openApp = PendingIntent.getActivity(context, 0, launch, flags);

        String channelId = muted ? CHANNEL_ALERTS_SILENT : CHANNEL_ALERTS_V2;
        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, channelId)
            .setSmallIcon(context.getApplicationInfo().icon)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
            .setAutoCancel(true)
            .setPriority(muted ? NotificationCompat.PRIORITY_DEFAULT : NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setContentIntent(openApp);

        if (muted) {
            builder.setSilent(true);
        }

        try {
            NotificationManagerCompat.from(context).notify(nextId.incrementAndGet(), builder.build());
        } catch (SecurityException e) {
            Log.w(TAG, "Missing POST_NOTIFICATIONS permission", e);
        }
    }

    private static void ensureAlertChannels(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null) return;
        if (manager.getNotificationChannel(CHANNEL_ALERTS_V2) == null) {
            NotificationChannel alerts = new NotificationChannel(
                CHANNEL_ALERTS_V2,
                "Aster 提醒",
                NotificationManager.IMPORTANCE_HIGH
            );
            alerts.setDescription("敏感操作审批、定时提醒与后台任务通知");
            alerts.setSound(
                RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION),
                new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build()
            );
            alerts.enableVibration(true);
            alerts.setVibrationPattern(new long[]{0, 180, 120, 220});
            manager.createNotificationChannel(alerts);
        }
        if (manager.getNotificationChannel(CHANNEL_ALERTS_SILENT) == null) {
            NotificationChannel silent = new NotificationChannel(
                CHANNEL_ALERTS_SILENT,
                "Aster 静音提醒",
                NotificationManager.IMPORTANCE_DEFAULT
            );
            silent.setDescription("静音模式下的系统通知");
            silent.setSound(null, null);
            silent.enableVibration(false);
            manager.createNotificationChannel(silent);
        }
    }
}
