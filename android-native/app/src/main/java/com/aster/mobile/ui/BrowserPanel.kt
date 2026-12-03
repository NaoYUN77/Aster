package com.aster.mobile.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ArrowBack
import androidx.compose.material.icons.outlined.ArrowForward
import androidx.compose.material.icons.outlined.CameraAlt
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Mouse
import androidx.compose.material.icons.outlined.OpenInFull
import androidx.compose.material.icons.outlined.PowerSettingsNew
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.aster.mobile.net.BrowserStatusSnapshot
import com.aster.mobile.state.PikoViewModel
import com.aster.mobile.ui.browser.ContainBox
import com.aster.mobile.ui.theme.Piko

private fun hostOf(url: String): String = runCatching {
    java.net.URI(url.ifBlank { "about:blank" }).host ?: url
}.getOrDefault(url)

private fun modeLabel(connected: Boolean, mode: String): String =
    if (!connected) "启动中" else when (mode) {
        "agent_running" -> "运行中"
        "awaiting_human" -> "等待人工验证"
        "human_takeover" -> "人工接管中"
        else -> "待机中"
    }

/**
 * Docked live-browser strip pinned under the floating header, outside the scroll
 * region — a 1:1 port of `BrowserDockedStrip.tsx` (PR #136): composer bg + 1dp
 * border, row 1 = status, row 2 = 接管/收起/放大/关闭, expanded area = nav row +
 * live frame. 放大 opens the full-screen sheet.
 */
@Composable
fun BrowserDockedStrip(vm: PikoViewModel, status: BrowserStatusSnapshot, onExpand: () -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    val connected = status.connected
    val mode = status.mode.ifBlank { "idle" }
    val attention = mode == "awaiting_human"
    val interactive = attention || mode == "human_takeover"
    val domain = if (connected) hostOf(status.url).ifBlank { "about:blank" } else "正在启动…"

    Surface(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
        shape = RoundedCornerShape(12.dp),
        color = Piko.composer,
        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border),
    ) {
        Column {
            // Row 1: ● 实时浏览器 + domain pill + status.
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(
                    Modifier
                        .size(8.dp)
                        .clip(CircleShape)
                        .background(if (attention) Piko.attention else Piko.online),
                )
                Spacer(Modifier.width(8.dp))
                Text(
                    "实时浏览器",
                    color = Piko.foreground,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                )
                Spacer(Modifier.width(8.dp))
                Surface(
                    shape = RoundedCornerShape(999.dp),
                    color = Piko.card,
                    border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border),
                ) {
                    Text(
                        domain,
                        color = Piko.textSecondary,
                        fontSize = 11.sp,
                        fontFamily = FontFamily.Monospace,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier
                            .widthIn(max = 140.dp)
                            .padding(horizontal = 8.dp, vertical = 2.dp),
                    )
                }
                Spacer(Modifier.width(8.dp))
                Text(
                    modeLabel(connected, mode),
                    color = if (attention) Piko.attention else Piko.textSecondary,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Medium,
                )
            }

            // Row 2: 接管控制 pill + 收起 + 放大 pill + ⏻ 关闭.
            Row(
                Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, bottom = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (connected) {
                    val takeoverPrimary = mode == "human_takeover"
                    Surface(
                        onClick = { vm.browserTakeover(!interactive) },
                        shape = RoundedCornerShape(999.dp),
                        color = if (takeoverPrimary) Piko.primary else Piko.card,
                        border = androidx.compose.foundation.BorderStroke(
                            1.dp,
                            if (takeoverPrimary) Piko.primary else Piko.border,
                        ),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
                        ) {
                            Icon(
                                Icons.Outlined.Mouse,
                                null,
                                tint = if (takeoverPrimary) Piko.primaryForeground else Piko.foreground,
                                modifier = Modifier.size(12.dp),
                            )
                            Spacer(Modifier.width(4.dp))
                            Text(
                                if (takeoverPrimary) "退出接管" else "接管控制",
                                color = if (takeoverPrimary) Piko.primaryForeground else Piko.foreground,
                                fontSize = 11.sp,
                                fontWeight = FontWeight.Medium,
                            )
                        }
                    }
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .clickable { expanded = !expanded }
                        .padding(horizontal = 8.dp, vertical = 4.dp),
                ) {
                    Text(
                        if (expanded) "收起" else "展开画面",
                        color = Piko.textSecondary,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Medium,
                    )
                    Icon(
                        if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                        null,
                        tint = Piko.textSecondary,
                        modifier = Modifier.size(14.dp),
                    )
                }
                Surface(
                    onClick = onExpand,
                    shape = RoundedCornerShape(999.dp),
                    color = Piko.card,
                    border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
                    ) {
                        Icon(Icons.Outlined.OpenInFull, null, tint = Piko.textSecondary, modifier = Modifier.size(12.dp))
                        Spacer(Modifier.width(4.dp))
                        Text("放大", color = Piko.textSecondary, fontSize = 11.sp, fontWeight = FontWeight.Medium)
                    }
                }
                Spacer(Modifier.weight(1f))
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .clickable { vm.browserClose() }
                        .padding(horizontal = 8.dp, vertical = 4.dp),
                ) {
                    Icon(Icons.Outlined.PowerSettingsNew, null, tint = Piko.textMuted, modifier = Modifier.size(12.dp))
                    Spacer(Modifier.width(4.dp))
                    Text("关闭", color = Piko.textMuted, fontSize = 11.sp, fontWeight = FontWeight.Medium)
                }
            }

            if (expanded) {
                Column(Modifier.border(1.dp, Piko.border).background(Piko.stage)) {
                    // Row 3: ← → ↻ nav + 🔒 url pill.
                    Row(
                        Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        NavButton(Icons.Outlined.ArrowBack, "后退") { vm.browserNavigate("back") }
                        NavButton(Icons.Outlined.ArrowForward, "前进") { vm.browserNavigate("forward") }
                        NavButton(Icons.Outlined.Refresh, "刷新") { vm.browserNavigate("reload") }
                        Spacer(Modifier.width(6.dp))
                        Surface(
                            shape = RoundedCornerShape(999.dp),
                            color = Piko.card,
                            border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border),
                            modifier = Modifier.weight(1f),
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                            ) {
                                Icon(Icons.Outlined.Lock, null, tint = Piko.textMuted, modifier = Modifier.size(11.dp))
                                Spacer(Modifier.width(4.dp))
                                Text(
                                    status.url.ifBlank { "about:blank" },
                                    color = Piko.textSecondary,
                                    fontSize = 11.sp,
                                    fontFamily = FontFamily.Monospace,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                    LiveStage(
                        vm = vm,
                        interactive = interactive,
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(start = 8.dp, end = 8.dp, bottom = 8.dp)
                            .clip(RoundedCornerShape(8.dp))
                            .border(1.dp, Piko.border, RoundedCornerShape(8.dp))
                            .aspectRatio(16f / 9f)
                            .heightIn(max = 210.dp)
                            .background(Piko.shell),
                    )
                }
            }
        }
    }
}

@Composable
private fun NavButton(icon: androidx.compose.ui.graphics.vector.ImageVector, desc: String, onClick: () -> Unit) {
    Box(
        Modifier
            .size(28.dp)
            .clip(RoundedCornerShape(8.dp))
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Icon(icon, desc, tint = Piko.textSecondary, modifier = Modifier.size(15.dp))
    }
}

/**
 * Shared live stage: latest decoded frame drawn contain-fit; taps and drags map to
 * remote viewport coordinates via ContainBox (only while interactive).
 */
@Composable
fun LiveStage(vm: PikoViewModel, interactive: Boolean, modifier: Modifier = Modifier) {
    val frame by vm.browserStream.frame.collectAsState()
    val frameSize by vm.browserStream.frameSize.collectAsState()
    val cursor by vm.browserStream.cursor.collectAsState()
    var stageSize by remember { mutableStateOf(IntSize.Zero) }
    var lastMoveSent by remember { mutableStateOf(0L) }

    Box(
        modifier
            .onSizeChanged { stageSize = it }
            .pointerInput(interactive, frameSize) {
                if (!interactive) return@pointerInput
                detectTapGestures { pos: Offset ->
                    ContainBox.toRemote(
                        pos.x, pos.y,
                        stageSize.width.toFloat(), stageSize.height.toFloat(),
                        frameSize.width.toFloat(), frameSize.height.toFloat(),
                    )?.let { (x, y) -> vm.browserClick(x, y) }
                }
            }
            .pointerInput(interactive, frameSize) {
                if (!interactive) return@pointerInput
                detectDragGestures(
                    onDragStart = { pos ->
                        ContainBox.toRemote(
                            pos.x, pos.y,
                            stageSize.width.toFloat(), stageSize.height.toFloat(),
                            frameSize.width.toFloat(), frameSize.height.toFloat(),
                        )?.let { (x, y) -> vm.browserMove(x, y) }
                    },
                ) { change, dragAmount ->
                    change.consume()
                    val now = System.currentTimeMillis()
                    if (now - lastMoveSent < 33) return@detectDragGestures
                    lastMoveSent = now
                    ContainBox.toRemote(
                        change.position.x, change.position.y,
                        stageSize.width.toFloat(), stageSize.height.toFloat(),
                        frameSize.width.toFloat(), frameSize.height.toFloat(),
                    )?.let { (x, y) ->
                        // Drag scroll → wheel deltas (touch move ≈ scroll intent).
                        vm.browserWheel(x, y, (-dragAmount.x).toInt(), (-dragAmount.y).toInt())
                    }
                }
            },
    ) {
        val bmp = frame
        if (bmp != null) {
            Image(
                bitmap = bmp.asImageBitmap(),
                contentDescription = "远程浏览器画面",
                modifier = Modifier.fillMaxSize(),
                contentScale = ContentScale.Fit,
            )
        } else {
            Box(Modifier.fillMaxSize()) {
                Text(
                    "等待画面…",
                    color = Piko.textMuted,
                    fontSize = 12.sp,
                    modifier = Modifier.align(Alignment.Center),
                )
            }
        }

        // AI cursor overlay — normalized coordinates over the contain box.
        val c = cursor
        if (c != null && c.visible && !interactive && frameSize.width > 0) {
            val box = ContainBox.compute(
                stageSize.width.toFloat(), stageSize.height.toFloat(),
                frameSize.width.toFloat(), frameSize.height.toFloat(),
            )
            Box(
                Modifier
                    .size(if (c.clicking) 16.dp else 10.dp)
                    .align(Alignment.TopStart)
                    .offset { androidx.compose.ui.unit.IntOffset(
                        (box.left + c.x * box.width).toInt() - 5,
                        (box.top + c.y * box.height).toInt() - 5,
                    ) }
                    .clip(CircleShape)
                    .background(
                        if (c.clicking) Piko.attention.copy(alpha = 0.5f) else Piko.foreground.copy(alpha = 0.8f)
                    )
            )
        }
    }
}

/**
 * `BrowserWindowModal` port — full-screen bottom sheet: drag cue, top control bar
 * (title + status pill + actions + ×), full-width live viewport below.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun BrowserWindowSheet(vm: PikoViewModel, status: BrowserStatusSnapshot, onClose: () -> Unit) {
    val connected = status.connected
    val mode = if (connected) status.mode.ifBlank { "idle" } else "starting"
    val interactive = mode == "awaiting_human" || mode == "human_takeover"
    val agentBusy = mode == "agent_running" || mode == "awaiting_human"

    ModalBottomSheet(
        onDismissRequest = onClose,
        containerColor = Piko.stage,
        modifier = Modifier.heightIn(min = 400.dp),
    ) {
        Column(Modifier.fillMaxWidth().fillMaxHeight(0.94f)) {
            // Minimalist top control bar.
            Row(
                Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp, top = 4.dp, bottom = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    "实时浏览器",
                    color = Piko.foreground,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.SemiBold,
                )
                Spacer(Modifier.width(8.dp))
                Surface(
                    shape = RoundedCornerShape(999.dp),
                    color = Piko.card,
                    border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 2.dp),
                    ) {
                        Box(
                            Modifier
                                .size(6.dp)
                                .clip(CircleShape)
                                .background(if (mode == "awaiting_human" || mode == "starting") Piko.attention else Piko.online),
                        )
                        Spacer(Modifier.width(6.dp))
                        Text(
                            when (mode) {
                                "agent_running" -> "Sub-Agent 运行中"
                                "awaiting_human" -> "等待人工介入"
                                "human_takeover" -> "人工接管中"
                                "starting" -> "正在启动"
                                else -> "待机中"
                            },
                            color = Piko.textSecondary,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Medium,
                        )
                    }
                }
                Spacer(Modifier.weight(1f))
                Box(
                    Modifier
                        .size(32.dp)
                        .clip(CircleShape)
                        .border(1.dp, Piko.border, CircleShape)
                        .background(Piko.card)
                        .clickable(onClick = onClose),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(Icons.Outlined.Close, "收起窗口回到对话", tint = Piko.textSecondary, modifier = Modifier.size(16.dp))
                }
            }

            // Action row.
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                val takeoverPrimary = mode == "human_takeover"
                Surface(
                    onClick = { if (connected) vm.browserTakeover(!interactive) },
                    shape = RoundedCornerShape(999.dp),
                    color = Piko.primary,
                    border = androidx.compose.foundation.BorderStroke(1.dp, Piko.primary),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                    ) {
                        Icon(Icons.Outlined.Mouse, null, tint = Piko.primaryForeground, modifier = Modifier.size(14.dp))
                        Spacer(Modifier.width(4.dp))
                        Text(
                            if (takeoverPrimary) "退出接管" else "接管控制",
                            color = Piko.primaryForeground,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                        )
                    }
                }
                Surface(
                    onClick = { if (connected) vm.browserScreenshot() },
                    shape = RoundedCornerShape(999.dp),
                    color = Piko.card,
                    border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                    ) {
                        Icon(Icons.Outlined.CameraAlt, null, tint = Piko.foreground, modifier = Modifier.size(14.dp))
                        Spacer(Modifier.width(4.dp))
                        Text("截图", color = Piko.foreground, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                    }
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .clickable(enabled = connected && !agentBusy) {
                            vm.browserReset()
                        }
                        .padding(horizontal = 8.dp, vertical = 6.dp),
                ) {
                    Icon(
                        Icons.Outlined.DeleteOutline,
                        null,
                        tint = if (connected && !agentBusy) Piko.textMuted else Piko.textMuted.copy(alpha = 0.4f),
                        modifier = Modifier.size(14.dp),
                    )
                    Spacer(Modifier.width(4.dp))
                    Text(
                        "清空",
                        color = if (connected && !agentBusy) Piko.textMuted else Piko.textMuted.copy(alpha = 0.4f),
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                    )
                }
                Surface(
                    onClick = { vm.browserClose(); onClose() },
                    shape = RoundedCornerShape(999.dp),
                    color = Piko.stage,
                    border = androidx.compose.foundation.BorderStroke(1.dp, Piko.destructive.copy(alpha = 0.5f)),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                    ) {
                        Icon(Icons.Outlined.PowerSettingsNew, null, tint = Piko.destructive, modifier = Modifier.size(14.dp))
                        Spacer(Modifier.width(4.dp))
                        Text("关闭浏览器", color = Piko.destructive, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                    }
                }
            }

            // Full-width live viewport.
            LiveStage(
                vm = vm,
                interactive = interactive,
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f)
                    .padding(12.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .border(1.dp, Piko.border, RoundedCornerShape(10.dp))
                    .background(Piko.shell),
            )
            Spacer(Modifier.height(12.dp))
        }
    }
}
