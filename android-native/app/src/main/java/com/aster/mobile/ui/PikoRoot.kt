package com.aster.mobile.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material.icons.outlined.DataUsage
import androidx.compose.material.icons.outlined.Hub
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Snackbar
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import com.aster.mobile.state.PikoViewModel
import com.aster.mobile.ui.theme.PikoColors

private val tabs = listOf("对话", "连接", "用量", "设置")
private val tabIcons = listOf(
    Icons.Outlined.ChatBubbleOutline,
    Icons.Outlined.Hub,
    Icons.Outlined.DataUsage,
    Icons.Outlined.Settings,
)

/**
 * Route decision — pair form vs. main scaffold. Pure and unit-tested: a missing
 * CONNECTING branch here once dropped the UI into ChatScreen while `api` was
 * still null (the api!! NPE crash).
 *
 * - CONNECTING without an established session (no baseUrl, no cached messages)
 *   stays on [PairScreen] so the spinner and phase text remain visible.
 * - CONNECTING with a previous session (SWR cache or a live baseUrl from an
 *   earlier connect in this process) opens chat instantly; the top capsule
 *   shows 连接中 while reconnect lands.
 */
internal fun shouldShowPairScreen(
    connection: PikoViewModel.ConnectionState,
    baseUrl: String,
    hasCachedMessages: Boolean,
): Boolean = when (connection) {
    PikoViewModel.ConnectionState.UNPAIRED,
    PikoViewModel.ConnectionState.ERROR -> true
    PikoViewModel.ConnectionState.CONNECTING -> baseUrl.isBlank() && !hasCachedMessages
    PikoViewModel.ConnectionState.CONNECTED -> false
}

@Composable
fun PikoRoot(vm: PikoViewModel) {
    val ui by vm.ui.collectAsState()
    var tab by rememberSaveable { mutableStateOf(0) }
    val snackbar = remember { SnackbarHostState() }

    LaunchedEffect(ui.toast) {
        ui.toast?.let { snackbar.showSnackbar(it) }
    }

    if (shouldShowPairScreen(ui.connection, ui.baseUrl, ui.serverMessages.isNotEmpty())) {
        val savedTarget = remember { vm.savedPairTarget() }
        PairScreen(
            ui = ui,
            savedTarget = savedTarget,
            onPair = vm::pair,
            onDismissError = vm::clearError,
        )
        return
    }

    Scaffold(
        // Lifting the whole scaffold (content + bottom bar) above the IME keeps the
        // composer flush with the keyboard — no nav-bar-sized gap, no double padding.
        modifier = Modifier.imePadding(),
        containerColor = PikoColors.Background,
        snackbarHost = {
            SnackbarHost(snackbar) { data ->
                Snackbar(
                    data,
                    containerColor = PikoColors.Bubble,
                    contentColor = PikoColors.Text,
                )
            }
        },
        bottomBar = {
            NavigationBar(
                containerColor = PikoColors.Card,
                contentColor = PikoColors.Text,
            ) {
                tabs.forEachIndexed { i, label ->
                    NavigationBarItem(
                        selected = tab == i,
                        onClick = { tab = i },
                        icon = { Icon(tabIcons[i], contentDescription = label) },
                        label = { Text(label) },
                        colors = NavigationBarItemDefaults.colors(
                            selectedIconColor = PikoColors.Online,
                            selectedTextColor = PikoColors.Text,
                            unselectedIconColor = PikoColors.TextFaint,
                            unselectedTextColor = PikoColors.TextFaint,
                            indicatorColor = PikoColors.Bubble,
                        ),
                    )
                }
            }
        },
    ) { padding ->
        Box(Modifier.fillMaxSize().padding(padding)) {
            when (tab) {
                0 -> ChatScreen(vm, ui)
                1 -> LoopbackWebTab(
                    baseUrl = ui.baseUrl,
                    path = "/connectors",
                    title = "连接",
                )
                2 -> LoopbackWebTab(
                    baseUrl = ui.baseUrl,
                    path = "/usage",
                    title = "用量",
                )
                else -> SettingsScreen(vm, ui)
            }
        }
    }
}
