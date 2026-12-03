package com.aster.mobile

import android.app.Application

class PikoApp : Application() {
    override fun onCreate() {
        super.onCreate()
        // Re-arm the WorkManager safety net on every cold start (idempotent KEEP policy).
        AsterSyncWorker.schedule(this)
    }
}
