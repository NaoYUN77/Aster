package com.aster.mobile;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(AsterKeepAlivePlugin.class);
        registerPlugin(AsterEasyTierPlugin.class);
        super.onCreate(savedInstanceState);
        // Restore the EasyTier loopback forward (if a pairing link was saved) before
        // arming WorkManager, so a cold start can talk to http://127.0.0.1:<port>.
        AsterEasyTier.ensureRunning(this);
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
}
