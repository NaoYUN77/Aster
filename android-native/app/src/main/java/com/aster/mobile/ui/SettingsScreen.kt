package com.aster.mobile.ui

import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ArrowBack
import androidx.compose.material.icons.outlined.BatteryChargingFull
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Notifications
import androidx.compose.material.icons.outlined.Palette
import androidx.compose.material.icons.outlined.Storage
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.aster.mobile.state.PikoViewModel
import com.aster.mobile.state.ThemeMode
import com.aster.mobile.ui.theme.Piko
import com.aster.mobile.ui.theme.PikoDarkColors
import com.aster.mobile.ui.theme.LocalPikoColors

/**
 * SettingsPage.tsx port — Radical Calm grouped cards instead of the old nested
 * 420dp WebView box: 外观 theme switch, 模型与接口配置 nav row (opens a
 * full-height loopback page in-tab), 节点与私网配对, 后台保活与系统通知.
 */
@Composable
fun SettingsScreen(vm: PikoViewModel, ui: PikoViewModel.UiState) {
    var showModels by remember { mutableStateOf(false) }
    val dark = LocalPikoColors.current === PikoDarkColors

    Column(Modifier.fillMaxSize().background(Piko.stage)) {
        // Header.
        Row(
            Modifier
                .fillMaxWidth()
                .border(width = 1.dp, color = Piko.hairline)
                .background(Piko.stage)
                .padding(horizontal = 14.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (showModels) {
                Box(
                    Modifier
                        .size(32.dp)
                        .clip(CircleShape)
                        .border(1.dp, Piko.border, CircleShape)
                        .background(Piko.card)
                        .clickable { showModels = false },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(Icons.Outlined.ArrowBack, "返回", tint = Piko.foreground, modifier = Modifier.size(16.dp))
                }
                Spacer(Modifier.width(10.dp))
                Text(
                    "模型接口与角色分配",
                    color = Piko.foreground,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.SemiBold,
                )
            } else {
                Text("设置", color = Piko.foreground, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                Spacer(Modifier.weight(1f))
                Surface(
                    shape = RoundedCornerShape(999.dp),
                    color = Piko.card,
                    border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border),
                ) {
                    Text(
                        "Android · EasyTier",
                        color = Piko.textSecondary,
                        fontSize = 11.sp,
                        fontFamily = FontFamily.Monospace,
                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                    )
                }
            }
        }
        Box(Modifier.fillMaxWidth().height(1.dp).background(Piko.hairline))

        if (showModels) {
            // Full-height loopback page — zero nested scrolling.
            Box(Modifier.weight(1f).fillMaxWidth()) {
                LoopbackWebTab(baseUrl = ui.baseUrl, path = "/settings/models", title = "模型", dark = dark)
            }
            return@Column
        }

        Column(
            Modifier
                .weight(1f)
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            AppearanceCard(ui.themeMode, onSelect = { vm.setThemeMode(it) })
            ModelsNavCard(onOpen = { showModels = true })
            PairingCard(vm, ui)
            KeepAliveCard(vm, ui)
            Spacer(Modifier.height(20.dp))
        }
    }
}

/* ---------------- section shell ---------------- */

@Composable
private fun SectionCard(
    icon: ImageVector,
    title: String,
    badge: String? = null,
    content: @Composable () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = Piko.card,
        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.hairline),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(16.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(icon, null, tint = Piko.textMuted, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(8.dp))
                Text(title, color = Piko.foreground, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                badge?.let {
                    Spacer(Modifier.width(8.dp))
                    Surface(
                        shape = RoundedCornerShape(999.dp),
                        color = Piko.shell,
                        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.hairline),
                    ) {
                        Text(
                            it,
                            color = Piko.textMuted,
                            fontSize = 10.5.sp,
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                        )
                    }
                }
            }
            Spacer(Modifier.height(14.dp))
            content()
        }
    }
}

/* ---------------- appearance ---------------- */

@Composable
private fun AppearanceCard(mode: ThemeMode, onSelect: (ThemeMode) -> Unit) {
    SectionCard(icon = Icons.Outlined.Palette, title = "外观") {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("界面主题", color = Piko.foreground, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                Text(
                    "默认暗黑极简，支持浅色与系统同步",
                    color = Piko.textMuted,
                    fontSize = 12.sp,
                )
            }
            Spacer(Modifier.width(10.dp))
            Row(
                Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .border(1.dp, Piko.border, RoundedCornerShape(999.dp))
                    .background(Piko.shell)
                    .padding(2.dp),
            ) {
                listOf(
                    ThemeMode.DARK to "深色",
                    ThemeMode.LIGHT to "浅色",
                    ThemeMode.SYSTEM to "系统",
                ).forEach { (m, label) ->
                    val active = mode == m
                    Box(
                        Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .background(if (active) Piko.primary else androidx.compose.ui.graphics.Color.Transparent)
                            .clickable { onSelect(m) }
                            .padding(horizontal = 10.dp, vertical = 4.dp),
                    ) {
                        Text(
                            label,
                            color = if (active) Piko.primaryForeground else Piko.textMuted,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                        )
                    }
                }
            }
        }
    }
}

/* ---------------- models nav ---------------- */

@Composable
private fun ModelsNavCard(onOpen: () -> Unit) {
    Surface(
        onClick = onOpen,
        shape = RoundedCornerShape(16.dp),
        color = Piko.card,
        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.hairline),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            Modifier.fillMaxWidth().padding(16.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(Icons.Outlined.Storage, null, tint = Piko.textMuted, modifier = Modifier.size(16.dp))
            Spacer(Modifier.width(8.dp))
            Column(Modifier.weight(1f)) {
                Text("模型接口与角色分配", color = Piko.foreground, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                Text("厂商、Key 与主/降级模型路由", color = Piko.textMuted, fontSize = 12.sp)
            }
            Icon(Icons.Outlined.ChevronRight, null, tint = Piko.textMuted, modifier = Modifier.size(18.dp))
        }
    }
}

/* ---------------- pairing ---------------- */

@Composable
private fun PairingCard(vm: PikoViewModel, ui: PikoViewModel.UiState) {
    var pairInput by remember { mutableStateOf("") }
    var testing by remember { mutableStateOf(false) }
    var testResult by remember { mutableStateOf<PikoViewModel.ConnTestResult?>(null) }
    var copied by remember { mutableStateOf(false) }
    val clipboard = LocalClipboardManager.current

    val sseLabel = when (ui.connection) {
        PikoViewModel.ConnectionState.CONNECTED -> "已连接"
        PikoViewModel.ConnectionState.CONNECTING -> "连接中"
        else -> "未连接"
    }
    val sseDot = if (ui.connection == PikoViewModel.ConnectionState.CONNECTED) Piko.online else Piko.warning

    SectionCard(icon = Icons.Outlined.Storage, title = "节点与私网配对", badge = "无密码直连") {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.size(6.dp).clip(CircleShape).background(sseDot))
            Spacer(Modifier.width(6.dp))
            Text(sseLabel, color = if (sseDot == Piko.online) Piko.online else Piko.warning, fontSize = 12.sp, fontWeight = FontWeight.Medium)
        }
        Spacer(Modifier.height(10.dp))

        Text("当前网关地址", color = Piko.textMuted, fontSize = 11.5.sp, fontWeight = FontWeight.Medium)
        Spacer(Modifier.height(6.dp))
        Row(
            Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(12.dp))
                .border(1.dp, Piko.border, RoundedCornerShape(12.dp))
                .background(Piko.shell)
                .padding(start = 10.dp, top = 4.dp, bottom = 4.dp, end = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                ui.baseUrl.ifBlank { "未配置" },
                color = Piko.foreground,
                fontSize = 12.sp,
                fontFamily = FontFamily.Monospace,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (ui.baseUrl.isNotBlank()) {
                Box(
                    Modifier
                        .size(28.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .border(1.dp, Piko.hairline, RoundedCornerShape(8.dp))
                        .background(Piko.card)
                        .clickable {
                            clipboard.setText(androidx.compose.ui.text.AnnotatedString(ui.baseUrl))
                            copied = true
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        if (copied) Icons.Outlined.Check else Icons.Outlined.ContentCopy,
                        "复制地址",
                        tint = if (copied) Piko.online else Piko.textMuted,
                        modifier = Modifier.size(13.dp),
                    )
                }
                Spacer(Modifier.width(4.dp))
            }
            PikoPillButton(if (testing) "测试中…" else "测试连接", PillStyle.Outline) {
                if (!testing) {
                    testing = true
                    testResult = null
                    vm.testConnection(null) {
                        testResult = it
                        testing = false
                    }
                }
            }
        }

        testResult?.let { result ->
            Spacer(Modifier.height(8.dp))
            Row(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .border(
                        1.dp,
                        if (result.ok) Piko.online.copy(alpha = 0.3f) else Piko.destructive.copy(alpha = 0.3f),
                        RoundedCornerShape(12.dp),
                    )
                    .background(
                        if (result.ok) Piko.online.copy(alpha = 0.1f) else Piko.destructive.copy(alpha = 0.1f)
                    )
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    if (result.ok) "连接成功 · 版本 ${result.version} · ${result.latencyMs} ms"
                    else "连接失败：${result.message}",
                    color = if (result.ok) Piko.online else Piko.destructive,
                    fontSize = 12.sp,
                )
            }
        }

        Spacer(Modifier.height(14.dp))
        Box(Modifier.fillMaxWidth().height(1.dp).background(Piko.hairline))
        Spacer(Modifier.height(14.dp))

        Text("配对新节点（粘贴 EasyTier 配对链接或本机地址）", color = Piko.textMuted, fontSize = 11.5.sp, fontWeight = FontWeight.Medium)
        Spacer(Modifier.height(6.dp))
        OutlinedTextField(
            value = pairInput,
            onValueChange = { pairInput = it },
            placeholder = {
                Text("aster://pair?net=… 或 http://localhost:8787", color = Piko.textMuted, fontSize = 12.sp)
            },
            minLines = 2,
            shape = RoundedCornerShape(12.dp),
            textStyle = androidx.compose.ui.text.TextStyle(
                color = Piko.foreground,
                fontSize = 12.sp,
                fontFamily = FontFamily.Monospace,
            ),
            colors = OutlinedTextFieldDefaults.colors(
                focusedContainerColor = Piko.composer,
                unfocusedContainerColor = Piko.composer,
                focusedBorderColor = Piko.foreground.copy(alpha = 0.4f),
                unfocusedBorderColor = Piko.border,
            ),
            modifier = Modifier.fillMaxWidth(),
        )
        Spacer(Modifier.height(8.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            PikoPillButton("粘贴剪贴板", PillStyle.Outline) {
                val clip = runCatching { clipboard.getText()?.text?.trim() }
                    .getOrNull().orEmpty()
                if (clip.isNotEmpty()) pairInput = clip
            }
            PikoPillButton("保存并连接", PillStyle.Primary, enabled = pairInput.isNotBlank()) {
                if (pairInput.isNotBlank()) vm.pair(pairInput)
            }
        }
        Spacer(Modifier.height(6.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            PikoPillButton("重新连接", PillStyle.Outline, enabled = ui.baseUrl.isNotBlank()) {
                ui.baseUrl.takeIf { it.isNotBlank() }?.let { vm.pair(it) }
            }
            PikoPillButton("断开", PillStyle.Destructive) { vm.disconnect() }
        }
    }
}

/* ---------------- keep-alive & notifications ---------------- */

@Composable
private fun KeepAliveCard(vm: PikoViewModel, ui: PikoViewModel.UiState) {
    val ctx = LocalContext.current
    SectionCard(icon = Icons.Outlined.Notifications, title = "后台保活与系统通知") {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("常驻连接", color = Piko.foreground, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                Text(
                    "锁屏或切后台时保持实时连接，及时送达任务与审批通知",
                    color = Piko.textMuted, fontSize = 11.sp,
                )
            }
            PikoSwitch(checked = ui.keepAliveEnabled, onToggle = { vm.setKeepAliveEnabled(!ui.keepAliveEnabled) })
        }
        Spacer(Modifier.height(12.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("系统通知权限", color = Piko.foreground, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                    Spacer(Modifier.width(8.dp))
                    Surface(
                        shape = RoundedCornerShape(999.dp),
                        color = Piko.shell,
                        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.hairline),
                    ) {
                        Text(
                            if (ui.notificationsGranted) "已开启" else "未授权",
                            color = Piko.textSecondary,
                            fontSize = 10.5.sp,
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                        )
                    }
                }
            }
            PikoPillButton("电池白名单", PillStyle.Outline) {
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
        Spacer(Modifier.height(10.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Outlined.BatteryChargingFull, null, tint = Piko.textMuted, modifier = Modifier.size(14.dp))
            Spacer(Modifier.width(6.dp))
            Text(
                "加入电池优化白名单后，后台保活更稳定",
                color = Piko.textMuted,
                fontSize = 11.sp,
            )
        }
    }
}

/** Radical Calm switch: 36×20dp track, 16dp thumb — monochrome, no M3 colors. */
@Composable
private fun PikoSwitch(checked: Boolean, onToggle: () -> Unit) {
    Box(
        Modifier
            .size(width = 36.dp, height = 20.dp)
            .clip(RoundedCornerShape(999.dp))
            .background(if (checked) Piko.primary else Piko.border)
            .clickable(onClick = onToggle)
            .padding(2.dp),
        contentAlignment = if (checked) Alignment.CenterEnd else Alignment.CenterStart,
    ) {
        Box(
            Modifier
                .size(16.dp)
                .clip(CircleShape)
                .background(if (checked) Piko.primaryForeground else Piko.card),
        )
    }
}
