package com.aster.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.BarChart
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material3.Icon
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
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.aster.mobile.state.PikoViewModel
import com.aster.mobile.ui.theme.Piko

private data class NavItem(val label: String, val icon: ImageVector)

private val NAV_ITEMS = listOf(
    NavItem("对话", Icons.Outlined.ChatBubbleOutline),
    NavItem("连接", Icons.Outlined.Link),
    NavItem("用量", Icons.Outlined.BarChart),
    NavItem("设置", Icons.Outlined.Settings),
)

/**
 * Route decision — pair form vs. main scaffold. Pure and unit-tested: a missing
 * CONNECTING branch here once dropped the UI into ChatScreen while `api` was
 * still null (the force-unwrapped api NPE crash).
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

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun PikoRoot(vm: PikoViewModel, onRequestNotifications: () -> Unit = {}) {
    val ui by vm.ui.collectAsState()
    var tab by rememberSaveable { mutableStateOf(0) }
    var browserFullScreen by rememberSaveable { mutableStateOf(false) }
    val snackbar = remember { SnackbarHostState() }
    val imeVisible = WindowInsets.isImeVisible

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
        containerColor = Piko.stage,
        snackbarHost = {
            SnackbarHost(snackbar) { data ->
                Snackbar(
                    data,
                    containerColor = Piko.card,
                    contentColor = Piko.foreground,
                )
            }
        },
        // While the soft keyboard is up the nav bar yields its strip back to the
        // composer — the scaffold already rides on imePadding, so the bar would
        // otherwise sit on top of the IME and waste vertical space.
        bottomBar = {
            // The full-screen browser overlay owns the whole window — the nav
            // bar yields so the remote keyboard bar can sit flush above Gboard.
            if (!imeVisible && !browserFullScreen) {
                RadicalCalmNavBar(tab, onSelect = { tab = it })
            }
        },
    ) { padding ->
        Box(Modifier.fillMaxSize().padding(padding)) {
            when (tab) {
                0 -> ChatScreen(
                    vm,
                    ui,
                    onRequestNotifications,
                    onBrowserFullScreenChange = { browserFullScreen = it },
                )
                1 -> ConnectorsScreen(vm, ui)
                2 -> UsageScreen(vm, ui)
                else -> SettingsScreen(vm, ui)
            }
        }
    }
}

/**
 * AppShell.tsx mobile nav port: flat shell bar + 1dp hairline on top, each active
 * tab carries a 2dp centered white short bar above its icon — no M3 pill.
 */
@Composable
private fun RadicalCalmNavBar(selected: Int, onSelect: (Int) -> Unit) {
    Column(Modifier.fillMaxWidth().background(Piko.shell).navigationBarsPadding()) {
        Box(Modifier.fillMaxWidth().height(1.dp).background(Piko.hairline))
        Row(Modifier.fillMaxWidth().padding(top = 4.dp)) {
            NAV_ITEMS.forEachIndexed { i, item ->
                val active = selected == i
                Column(
                    Modifier
                        .weight(1f)
                        .heightIn(min = 48.dp)
                        .clickable(
                            interactionSource = remember { MutableInteractionSource() },
                            indication = null,
                        ) { onSelect(i) },
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    // 2dp active short bar, centered above the icon.
                    Box(
                        Modifier
                            .width(24.dp)
                            .height(2.dp)
                            .clip(
                                androidx.compose.foundation.shape.RoundedCornerShape(
                                    bottomStart = 2.dp,
                                    bottomEnd = 2.dp,
                                )
                            )
                            .background(if (active) Piko.primary else Color.Transparent),
                    )
                    Spacer(Modifier.height(6.dp))
                    Icon(
                        item.icon,
                        contentDescription = item.label,
                        tint = if (active) Piko.foreground else Piko.textMuted,
                        modifier = Modifier.size(19.dp),
                    )
                    Spacer(Modifier.height(2.dp))
                    Text(
                        item.label,
                        color = if (active) Piko.foreground else Piko.textMuted,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Medium,
                        maxLines = 1,
                    )
                }
            }
        }
    }
}
