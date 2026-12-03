package com.aster.mobile.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.OpenInFull
import androidx.compose.material.icons.outlined.PanTool
import androidx.compose.material.icons.outlined.UnfoldLess
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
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
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.aster.mobile.net.BrowserStatusSnapshot
import com.aster.mobile.state.PikoViewModel
import com.aster.mobile.ui.browser.ContainBox
import com.aster.mobile.ui.theme.PikoColors

/**
 * Compact inline browser strip pinned above the chat list: 16:9 live frame +
 * domain + 接管/收起/放大/关闭. Tapping 放大 opens the full-screen sheet.
 */
@Composable
fun BrowserStrip(vm: PikoViewModel, status: BrowserStatusSnapshot, onExpand: () -> Unit) {
    var collapsed by remember { mutableStateOf(false) }
    val frame by vm.browserStream.frame.collectAsState()
    val interactive = status.mode == "awaiting_human" || status.mode == "human_takeover"
    val domain = runCatching { java.net.URI(status.url.ifBlank { "about:blank" }).host ?: status.url }
        .getOrDefault(status.url)

    Surface(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
        shape = RoundedCornerShape(14.dp),
        color = PikoColors.Card,
        tonalElevation = 2.dp,
    ) {
        Column {
            Row(
                Modifier.fillMaxWidth().padding(start = 12.dp, end = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(Modifier.size(7.dp).clip(CircleShape).background(PikoColors.Online))
                Text(
                    domain.ifBlank { "远程浏览器" },
                    color = PikoColors.Text,
                    fontSize = 13.sp,
                    maxLines = 1,
                    modifier = Modifier.padding(start = 8.dp).weight(1f),
                )
                IconButton(onClick = { vm.browserTakeover(!interactive) }) {
                    Icon(
                        Icons.Outlined.PanTool,
                        contentDescription = "接管",
                        tint = if (interactive) PikoColors.Amber else PikoColors.TextDim,
                        modifier = Modifier.size(17.dp),
                    )
                }
                IconButton(onClick = { collapsed = !collapsed }) {
                    Icon(
                        Icons.Outlined.UnfoldLess,
                        contentDescription = "收起",
                        tint = PikoColors.TextDim,
                        modifier = Modifier.size(17.dp),
                    )
                }
                IconButton(onClick = onExpand) {
                    Icon(
                        Icons.Outlined.OpenInFull,
                        contentDescription = "放大",
                        tint = PikoColors.TextDim,
                        modifier = Modifier.size(17.dp),
                    )
                }
                IconButton(onClick = { vm.browserClose() }) {
                    Icon(
                        Icons.Outlined.Close,
                        contentDescription = "关闭",
                        tint = PikoColors.TextDim,
                        modifier = Modifier.size(17.dp),
                    )
                }
            }
            if (!collapsed) {
                LiveStage(
                    vm = vm,
                    interactive = interactive,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 10.dp, end = 10.dp, bottom = 10.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .aspectRatio(16f / 9f)
                        .background(PikoColors.CodeBg),
                )
            }
        }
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
                    color = PikoColors.TextFaint,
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
                    .background(if (c.clicking) PikoColors.Amber.copy(alpha = 0.5f) else PikoColors.Accent)
            )
        }
    }
}

/** Full-screen remote-browser sheet: live stage + nav/takeover/close controls. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun BrowserFullScreenSheet(vm: PikoViewModel, status: BrowserStatusSnapshot, onClose: () -> Unit) {
    val interactive = status.mode == "awaiting_human" || status.mode == "human_takeover"
    ModalBottomSheet(
        onDismissRequest = onClose,
        containerColor = PikoColors.Background,
    ) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp)) {
            Row(
                Modifier.fillMaxWidth().padding(bottom = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    status.url.ifBlank { "远程浏览器" },
                    color = PikoColors.TextDim,
                    fontSize = 12.sp,
                    maxLines = 1,
                    modifier = Modifier.weight(1f),
                )
                CapsuleButton(if (interactive) "结束接管" else "接管") {
                    vm.browserTakeover(!interactive)
                }
                CapsuleButton("后退") { vm.browserNavigate("back") }
                CapsuleButton("前进") { vm.browserNavigate("forward") }
                CapsuleButton("刷新") { vm.browserNavigate("reload") }
                CapsuleButton("关闭会话") { vm.browserClose(); onClose() }
            }
            LiveStage(
                vm = vm,
                interactive = interactive,
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f)
                    .clip(RoundedCornerShape(10.dp))
                    .background(PikoColors.CodeBg),
            )
            SpacerH(12)
        }
    }
}

@Composable
fun CapsuleButton(label: String, amber: Boolean = false, onClick: () -> Unit) {
    Surface(
        onClick = onClick,
        shape = RoundedCornerShape(999.dp),
        color = if (amber) PikoColors.Amber.copy(alpha = 0.18f) else PikoColors.Bubble,
        modifier = Modifier.padding(start = 6.dp),
    ) {
        Text(
            label,
            color = if (amber) PikoColors.Amber else PikoColors.TextDim,
            fontSize = 12.sp,
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
        )
    }
}

@Composable
fun SpacerH(dp: Int) {
    androidx.compose.foundation.layout.Spacer(Modifier.height(dp.dp))
}
