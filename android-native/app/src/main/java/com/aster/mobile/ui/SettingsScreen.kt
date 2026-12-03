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
import androidx.compose.material.icons.outlined.BatteryChargingFull
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.ContentCopy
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

/**
 * SettingsPage.tsx port — segmented `[常规设置 | 模型与厂商]` capsule in the
 * header switches between the pairing/appearance card group and the fully
 * native ModelsConfigScreen. Zero WebView anywhere in settings.
 */
@Composable
fun SettingsScreen(vm: PikoViewModel, ui: PikoViewModel.UiState) {
    var subPage by remember { mutableStateOf(0) }

    Column(Modifier.fillMaxSize().background(Piko.stage)) {
        // Header: title + segmented sub-page capsule, mirroring SettingsPage.tsx.
        Row(
            Modifier
                .fillMaxWidth()
                .border(width = 1.dp, color = Piko.hairline)
                .background(Piko.stage)
                .padding(horizontal = 14.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text("设置", color = Piko.foreground, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
            Spacer(Modifier.width(12.dp))
            SegmentedCapsule(
                options = listOf("常规设置", "模型与厂商"),
                selected = subPage,
                onSelect = { subPage = it },
            )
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
        Box(Modifier.fillMaxWidth().height(1.dp).background(Piko.hairline))

        if (subPage == 1) {
            // 100% native provider & role-routing page — no WebView.
            Box(Modifier.weight(1f).fillMaxWidth()) {
                ModelsConfigScreen(vm, ui)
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
            PairingCard(vm, ui)
            AppearanceAndAlertsCard(vm, ui)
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
    right: (@Composable () -> Unit)? = null,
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
                Spacer(Modifier.weight(1f))
                right?.invoke()
            }
            Spacer(Modifier.height(14.dp))
            content()
        }
    }
}

/* ---------------- appearance & system alerts ---------------- */

/** 「外观与系统提示音」card: theme + cue sounds + haptics + keep-alive + channel. */
@Composable
private fun AppearanceAndAlertsCard(vm: PikoViewModel, ui: PikoViewModel.UiState) {
    val ctx = LocalContext.current
    SectionCard(icon = Icons.Outlined.Palette, title = "外观与系统提示音") {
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
            SegmentedCapsule(
                options = listOf("深色", "浅色", "系统"),
                selected = when (ui.themeMode) {
                    ThemeMode.DARK -> 0
                    ThemeMode.LIGHT -> 1
                    ThemeMode.SYSTEM -> 2
                },
                onSelect = {
                    vm.setThemeMode(
                        when (it) {
                            0 -> ThemeMode.DARK
                            1 -> ThemeMode.LIGHT
                            else -> ThemeMode.SYSTEM
                        }
                    )
                },
            )
        }
        Spacer(Modifier.height(12.dp))
        Box(Modifier.fillMaxWidth().height(1.dp).background(Piko.hairline))
        Spacer(Modifier.height(12.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("前台交互提示音", color = Piko.foreground, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                Text(
                    "回复完成、审批请求与失败事件播放合成铃声",
                    color = Piko.textMuted, fontSize = 11.sp,
                )
            }
            PikoSwitch(checked = ui.soundEnabled, onToggle = { vm.setSoundEnabled(!ui.soundEnabled) })
        }
        Spacer(Modifier.height(12.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("触觉震动反馈", color = Piko.foreground, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                Text(
                    "审批与告警事件附带震动",
                    color = Piko.textMuted, fontSize = 11.sp,
                )
            }
            PikoSwitch(checked = ui.hapticsEnabled, onToggle = { vm.setHapticsEnabled(!ui.hapticsEnabled) })
        }
        Spacer(Modifier.height(12.dp))

        // Nested preview card — one-tap audition for each synthesized cue.
        Surface(
            shape = RoundedCornerShape(12.dp),
            color = Piko.shell,
            border = androidx.compose.foundation.BorderStroke(1.dp, Piko.hairline),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(Modifier.padding(12.dp)) {
                Text("提示音场景与一键试听", color = Piko.textSecondary, fontSize = 11.5.sp, fontWeight = FontWeight.Medium)
                Spacer(Modifier.height(10.dp))
                SoundPreviewRow(
                    dot = Piko.online,
                    title = "回复完成",
                    subtitle = "清脆上升双音叮咚",
                    cue = com.aster.mobile.PikoSynthesis.SoundCue.REPLY_DONE,
                    vm = vm,
                )
                Spacer(Modifier.height(10.dp))
                SoundPreviewRow(
                    dot = Piko.attention,
                    title = "审批 / 接管 / 定时提醒",
                    subtitle = "三连清脆铃音 + 震动",
                    cue = com.aster.mobile.PikoSynthesis.SoundCue.ATTENTION,
                    vm = vm,
                )
                Spacer(Modifier.height(10.dp))
                SoundPreviewRow(
                    dot = Piko.destructive,
                    title = "任务失败 / 断连告警",
                    subtitle = "清晰双低音提示",
                    cue = com.aster.mobile.PikoSynthesis.SoundCue.ERROR,
                    vm = vm,
                )
            }
        }
        Spacer(Modifier.height(12.dp))

        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(10.dp))
                .clickable {
                    if (android.os.Build.VERSION.SDK_INT >= 26) {
                        runCatching {
                            ctx.startActivity(
                                Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                                    .putExtra(Settings.EXTRA_APP_PACKAGE, ctx.packageName)
                                    .putExtra(
                                        Settings.EXTRA_CHANNEL_ID,
                                        com.aster.mobile.AsterKeepAliveService.CHANNEL_ALERTS_V2,
                                    )
                            )
                        }
                    }
                },
        ) {
            Column(Modifier.weight(1f)) {
                Text("后台通知铃声通道", color = Piko.foreground, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                Text(
                    "高优先级渠道，显式系统铃声与震动节奏",
                    color = Piko.textMuted, fontSize = 11.sp,
                )
            }
            Surface(
                shape = RoundedCornerShape(999.dp),
                color = Piko.online.copy(alpha = 0.12f),
                border = androidx.compose.foundation.BorderStroke(1.dp, Piko.online.copy(alpha = 0.35f)),
            ) {
                Text(
                    "v2 响铃已启用",
                    color = Piko.online,
                    fontSize = 10.5.sp,
                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                )
            }
        }
        Spacer(Modifier.height(12.dp))
        Box(Modifier.fillMaxWidth().height(1.dp).background(Piko.hairline))
        Spacer(Modifier.height(12.dp))

        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("后台常驻保活", color = Piko.foreground, fontSize = 13.sp, fontWeight = FontWeight.Medium)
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

/** One cue row inside the preview card: colored dot + label + ▶ 试听. */
@Composable
private fun SoundPreviewRow(
    dot: androidx.compose.ui.graphics.Color,
    title: String,
    subtitle: String,
    cue: com.aster.mobile.PikoSynthesis.SoundCue,
    vm: PikoViewModel,
) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(6.dp).clip(CircleShape).background(dot))
        Spacer(Modifier.width(8.dp))
        Column(Modifier.weight(1f)) {
            Text(title, color = Piko.foreground, fontSize = 12.5.sp, fontWeight = FontWeight.Medium)
            Text(subtitle, color = Piko.textMuted, fontSize = 11.sp)
        }
        PikoPillButton("▶ 试听", PillStyle.Outline) { vm.previewSound(cue) }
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
    val preview = com.aster.mobile.net.PairLink.previewLine(pairInput)
    val pairIsDirectUrl = runCatching {
        com.aster.mobile.net.PairLink.parse(pairInput) is com.aster.mobile.net.PairLink.Parsed.Direct
    }.getOrDefault(false)

    SectionCard(
        icon = Icons.Outlined.Storage,
        title = "节点配对与实时通道",
        badge = "无密码直连",
        right = {
            Box(Modifier.size(6.dp).clip(CircleShape).background(sseDot))
            Spacer(Modifier.width(5.dp))
            Text(
                sseLabel,
                color = if (sseDot == Piko.online) Piko.online else Piko.warning,
                fontSize = 11.5.sp,
                fontWeight = FontWeight.Medium,
            )
        },
    ) {

        // Real mesh node (EasyTier peer / direct host) — the local 127.0.0.1
        // forwarder port is never shown or copied.
        val savedTarget = remember(ui.baseUrl) { vm.savedPairTarget() }
        val node = remember(savedTarget, ui.baseUrl) {
            com.aster.mobile.net.PairLink.displayNode(
                savedTarget.takeIf { it.startsWith("aster://") },
                ui.baseUrl.ifBlank { savedTarget },
            )
        }

        Text("当前节点", color = Piko.textMuted, fontSize = 11.5.sp, fontWeight = FontWeight.Medium)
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
            Column(Modifier.weight(1f)) {
                Text(
                    node.primary.ifBlank { "未配置" },
                    color = Piko.foreground,
                    fontSize = 12.sp,
                    fontFamily = FontFamily.Monospace,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                node.network?.let {
                    Text(
                        "网络 $it",
                        color = Piko.textMuted,
                        fontSize = 10.5.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (node.primary.isNotBlank()) {
                Box(
                    Modifier
                        .size(28.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .border(1.dp, Piko.hairline, RoundedCornerShape(8.dp))
                        .background(Piko.card)
                        .clickable {
                            clipboard.setText(androidx.compose.ui.text.AnnotatedString(node.primary))
                            copied = true
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        if (copied) Icons.Outlined.Check else Icons.Outlined.ContentCopy,
                        "复制节点地址",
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
        // Live green parse preview — mirrors the web ServerAddressForm line.
        preview?.let {
            Spacer(Modifier.height(6.dp))
            Text(
                it,
                color = Piko.online,
                fontSize = 11.sp,
                fontFamily = FontFamily.Monospace,
                lineHeight = 16.sp,
            )
        }
        Spacer(Modifier.height(8.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            PikoPillButton("粘贴", PillStyle.Outline) {
                val clip = runCatching { clipboard.getText()?.text?.trim() }
                    .getOrNull().orEmpty()
                if (clip.isNotEmpty()) pairInput = clip
            }
            PikoPillButton("测试", PillStyle.Outline, enabled = pairIsDirectUrl && !testing) {
                testing = true
                testResult = null
                vm.testConnection(pairInput) {
                    testResult = it
                    testing = false
                }
            }
            PikoPillButton("保存并连接", PillStyle.Primary, enabled = pairInput.isNotBlank()) {
                if (pairInput.isNotBlank()) vm.pair(pairInput)
            }
            PikoPillButton("断开", PillStyle.Destructive) { vm.disconnect() }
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
