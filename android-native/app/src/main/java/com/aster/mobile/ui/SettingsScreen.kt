package com.aster.mobile.ui

import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.aster.mobile.state.PikoViewModel
import com.aster.mobile.ui.theme.PikoColors

/**
 * Settings tab: pairing/tunnel card + keep-alive controls on top, then the
 * loopback WebView fallback for the model & provider management page
 * (`/settings/models`) so nothing is missing vs the Capacitor shell.
 */
@Composable
fun SettingsScreen(vm: PikoViewModel, ui: PikoViewModel.UiState) {
    val ctx = LocalContext.current
    var pairInput by remember { mutableStateOf("") }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        // ---- pairing & tunnel ----
        SettingsCard(title = "节点与隧道") {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text(
                        when (ui.connection) {
                            PikoViewModel.ConnectionState.CONNECTED -> "已连接"
                            PikoViewModel.ConnectionState.CONNECTING -> "连接中…"
                            else -> "未连接"
                        },
                        color = if (ui.connection == PikoViewModel.ConnectionState.CONNECTED)
                            PikoColors.Online else PikoColors.Amber,
                        fontSize = 14.sp,
                    )
                    if (ui.baseUrl.isNotBlank()) {
                        Text(ui.baseUrl, color = PikoColors.TextFaint, fontSize = 11.sp)
                    }
                }
                CapsuleButton("重新连接") {
                    ui.baseUrl.takeIf { it.isNotBlank() }
                        ?.let { vm.pair(it) }
                }
                CapsuleButton("断开", amber = true) { vm.disconnect() }
            }
            Spacer(Modifier.height(8.dp))
            androidx.compose.material3.OutlinedTextField(
                value = pairInput,
                onValueChange = { pairInput = it },
                placeholder = {
                    Text("aster://pair?… 换新链接", color = PikoColors.TextFaint, fontSize = 12.sp)
                },
                singleLine = true,
                shape = RoundedCornerShape(12.dp),
                colors = androidx.compose.material3.OutlinedTextFieldDefaults.colors(
                    focusedContainerColor = PikoColors.Input,
                    unfocusedContainerColor = PikoColors.Input,
                    focusedBorderColor = PikoColors.Border,
                    unfocusedBorderColor = PikoColors.Border,
                    focusedTextColor = PikoColors.Text,
                    unfocusedTextColor = PikoColors.Text,
                ),
                modifier = Modifier.fillMaxWidth(),
            )
            Spacer(Modifier.height(8.dp))
            Row {
                CapsuleButton("使用新链接配对") {
                    if (pairInput.isNotBlank()) vm.pair(pairInput)
                }
            }
        }

        // ---- keep-alive ----
        SettingsCard(title = "后台保活与通知") {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("常驻连接", color = PikoColors.Text, fontSize = 14.sp)
                    Text(
                        "后台通过前台服务监听审批与提醒",
                        color = PikoColors.TextFaint, fontSize = 11.sp,
                    )
                }
                Switch(
                    checked = ui.keepAliveEnabled,
                    onCheckedChange = { vm.setKeepAliveEnabled(it) },
                    colors = SwitchDefaults.colors(
                        checkedTrackColor = PikoColors.Online.copy(alpha = 0.4f),
                        checkedThumbColor = PikoColors.Online,
                        uncheckedTrackColor = PikoColors.Bubble,
                        uncheckedThumbColor = PikoColors.TextDim,
                    ),
                )
            }
            Spacer(Modifier.height(6.dp))
            Row {
                CapsuleButton("电池白名单") {
                    runCatching {
                        val pm = ctx.getSystemService(PowerManager::class.java)
                        if (pm?.isIgnoringBatteryOptimizations(ctx.packageName) != true) {
                            ctx.startActivity(
                                Intent(
                                    Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                                    Uri.parse("package:${ctx.packageName}"),
                                )
                            )
                        } else {
                            vm.toast("已在电池白名单中")
                        }
                    }
                }
            }
        }

        // ---- models & providers via loopback WebView ----
        SettingsCard(title = "模型与厂商") {
            Text(
                "加载服务端托管的完整配置页（环回 WebView 兜底）",
                color = PikoColors.TextFaint, fontSize = 11.sp,
            )
            Spacer(Modifier.height(8.dp))
            androidx.compose.foundation.layout.Box(
                Modifier.fillMaxWidth().height(420.dp),
            ) {
                LoopbackWebTab(baseUrl = ui.baseUrl, path = "/settings/models", title = "模型")
            }
        }

        Spacer(Modifier.height(24.dp))
    }
}

@Composable
private fun SettingsCard(title: String, content: @Composable () -> Unit) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = PikoColors.Card,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(14.dp)) {
            Text(title, color = PikoColors.TextDim, fontSize = 12.sp)
            Spacer(Modifier.height(10.dp))
            content()
        }
    }
}
