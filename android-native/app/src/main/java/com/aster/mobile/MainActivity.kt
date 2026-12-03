package com.aster.mobile

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.core.content.ContextCompat
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import com.aster.mobile.state.PikoViewModel
import com.aster.mobile.ui.PikoRoot
import com.aster.mobile.ui.theme.PikoTheme

class MainActivity : ComponentActivity() {

    private val vm: PikoViewModel by viewModels()

    private val notificationPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            vm.setNotificationsGranted(granted)
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        installSplashScreen()
        super.onCreate(savedInstanceState)
        // Dark scrim + transparent bars so the system bars melt into #0B0B0D.
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
        )
        requestNotificationPermissionIfNeeded()
        handleDeepLink(intent)

        setContent {
            PikoTheme {
                PikoRoot(vm)
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleDeepLink(intent)
    }

    /** `aster://pair?...` opened from a browser/chat → prefill + auto-pair. */
    private fun handleDeepLink(intent: Intent?) {
        val data = intent?.data ?: return
        if (data.scheme == "aster" && data.host == "pair") {
            runCatching { vm.pair(data.toString()) }
            intent.data = null
        }
    }

    override fun onResume() {
        super.onResume()
        // Foreground: park the native keep-alive SSE (the UI holds its own stream).
        AsterKeepAliveService.setAppForeground(true)
        vm.setNotificationsGranted(hasNotificationPermission())
    }

    override fun onPause() {
        super.onPause()
        // Backgrounded: wake the keep-alive worker instantly so alerts resume.
        AsterKeepAliveService.setAppForeground(false)
    }

    private fun hasNotificationPermission(): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !hasNotificationPermission()) {
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }
}
