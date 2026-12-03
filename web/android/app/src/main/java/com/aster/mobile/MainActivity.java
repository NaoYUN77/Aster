package com.aster.mobile;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public class MainActivity extends BridgeActivity {

    /**
     * EasyTier warm-up runs off the UI thread: the JNI start can take seconds and
     * must run in parallel with WebView initialization instead of blocking it.
     * A single thread also serializes restore with any other eager start attempt.
     */
    private final ExecutorService easyTierWarmup = Executors.newSingleThreadExecutor();

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(AsterKeepAlivePlugin.class);
        registerPlugin(AsterEasyTierPlugin.class);
        super.onCreate(savedInstanceState);
        // Restore the EasyTier loopback forward (if a pairing link was saved) on a
        // background thread, in parallel with the WebView, so a cold start can
        // talk to http://127.0.0.1:<port> without stalling the UI thread.
        final android.content.Context appContext = getApplicationContext();
        easyTierWarmup.execute(() -> AsterEasyTier.ensureRunning(appContext));
        // Arm the WorkManager safety net on every cold start; registration is idempotent.
        AsterSyncWorker.schedule(this);
    }

    @Override
    public void onResume() {
        super.onResume();
        AsterKeepAliveService.setAppForeground(true);
    }

    @Override
    public void onPause() {
        AsterKeepAliveService.setAppForeground(false);
        super.onPause();
    }

    @Override
    public void onDestroy() {
        easyTierWarmup.shutdown();
        super.onDestroy();
    }
}
