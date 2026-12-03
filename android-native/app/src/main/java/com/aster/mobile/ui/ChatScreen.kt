package com.aster.mobile.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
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
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.Send
import androidx.compose.material.icons.outlined.Stop
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.aster.mobile.net.ApprovalRequestView
import com.aster.mobile.net.BrowserHandoffView
import com.aster.mobile.net.PikoSseClient
import com.aster.mobile.net.QueuedRequest
import com.aster.mobile.net.SecretInjectionRequestView
import com.aster.mobile.state.ChatItem
import com.aster.mobile.state.PikoViewModel
import com.aster.mobile.ui.markdown.MarkdownBlocks
import com.aster.mobile.ui.theme.PikoColors

@Composable
fun ChatScreen(vm: PikoViewModel, ui: PikoViewModel.UiState) {
    var showBrowserSheet by remember { mutableStateOf(false) }
    var showModelSheet by remember { mutableStateOf(false) }
    var toolExpanded by remember { mutableStateOf(false) }
    val listState = rememberLazyListState()
    val focusManager = LocalFocusManager.current

    val browserActive = ui.browser?.let { it.running != false && it.connected } == true
    LaunchedEffect(browserActive) {
        if (browserActive) vm.browserStream.start() else vm.browserStream.stop()
    }
    DisposableEffect(Unit) { onDispose { vm.browserStream.stop() } }

    // Follow the stream: stay pinned to bottom when new content arrives.
    LaunchedEffect(ui.messages.size, ui.live?.text?.length) {
        if (ui.messages.isNotEmpty()) {
            listState.scrollToItem(ui.messages.size + 2)
        }
    }

    // imePadding lives on the PikoRoot Scaffold so the composer stays flush with
    // the keyboard without double-counting the bottom navigation bar.
    Column(Modifier.fillMaxSize()) {
        TopCapsule(ui, onModelClick = { showModelSheet = true })

        val browser = ui.browser
        if (browserActive && browser != null) {
            BrowserStrip(vm, browser, onExpand = { showBrowserSheet = true })
        }

        Box(Modifier.weight(1f).fillMaxWidth()) {
            LazyColumn(
                state = listState,
                modifier = Modifier.fillMaxSize(),
                contentPadding = androidx.compose.foundation.layout.PaddingValues(
                    horizontal = 12.dp, vertical = 10.dp
                ),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (ui.hasMore) {
                    item(key = "load-more") {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.Center) {
                            TextButton(onClick = { vm.loadOlder() }) {
                                Text("加载更早", color = PikoColors.TextDim, fontSize = 12.sp)
                            }
                        }
                    }
                }
                items(ui.messages, key = { it.id }) { item ->
                    MessageRow(item, vm)
                }
                val live = ui.live
                if (live != null && (live.running || live.text.isNotBlank() || live.thinking.isNotBlank())) {
                    item(key = "live") {
                        LiveCard(live, toolExpanded, onToggleTools = { toolExpanded = !toolExpanded })
                    }
                }
            }
            if (ui.messages.isEmpty() && ui.live == null) {
                WelcomeHint(Modifier.align(Alignment.Center))
            }
        }

        CapsuleSlot(vm, ui)

        Composer(
            ui = ui,
            onSend = { text ->
                vm.send(text)
                focusManager.clearFocus()
            },
            onStop = { vm.abortActive() },
            onModelClick = { showModelSheet = true },
        )
    }

    val browserSnapshot = ui.browser
    if (showBrowserSheet && browserActive && browserSnapshot != null) {
        BrowserFullScreenSheet(vm, browserSnapshot, onClose = { showBrowserSheet = false })
    }
    if (showModelSheet) {
        ModelSheet(ui, onSelect = { vm.selectModel(it) }, onPrimary = { vm.selectPrimaryModel() }, onClose = { showModelSheet = false })
    }
}

/* ============================ top capsule ============================ */

@Composable
private fun TopCapsule(ui: PikoViewModel.UiState, onModelClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Surface(
            shape = RoundedCornerShape(999.dp),
            color = PikoColors.Card,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
            ) {
                PikoLogo(Modifier.size(18.dp))
                Spacer(Modifier.width(7.dp))
                Text("Piko", color = PikoColors.Text, fontSize = 14.sp)
                Spacer(Modifier.width(7.dp))
                val (dotColor, dotLabel) = when {
                    ui.sseState == PikoSseClient.State.OPEN -> PikoColors.Online to "在线"
                    ui.connection == PikoViewModel.ConnectionState.CONNECTING -> PikoColors.Amber to "连接中"
                    else -> PikoColors.Amber to "重连中"
                }
                Box(Modifier.size(7.dp).clip(CircleShape).background(dotColor))
                Text(dotLabel, color = PikoColors.TextDim, fontSize = 11.sp, modifier = Modifier.padding(start = 4.dp))
            }
        }
        Spacer(Modifier.weight(1f))
        Surface(
            shape = RoundedCornerShape(999.dp),
            color = PikoColors.Card,
            onClick = onModelClick,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
            ) {
                Text(
                    ui.models?.current?.label ?: "模型",
                    color = PikoColors.TextDim,
                    fontSize = 12.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.widthIn(max = 150.dp),
                )
                Icon(
                    Icons.Outlined.KeyboardArrowDown,
                    contentDescription = "选择模型",
                    tint = PikoColors.TextFaint,
                    modifier = Modifier.size(15.dp),
                )
            }
        }
    }
}

/** Empty-conversation welcome: brand logo + a nudge, mirroring the web empty state. */
@Composable
private fun WelcomeHint(modifier: Modifier = Modifier) {
    Column(modifier, horizontalAlignment = Alignment.CenterHorizontally) {
        Surface(shape = CircleShape, color = PikoColors.Card, modifier = Modifier.size(76.dp)) {
            PikoLogo(Modifier.padding(14.dp))
        }
        Spacer(Modifier.height(14.dp))
        Text("向 Piko 发条消息开始", color = PikoColors.TextDim, fontSize = 14.sp)
        Spacer(Modifier.height(4.dp))
        Text("回复、工具调用与审批都实时同步", color = PikoColors.TextFaint, fontSize = 12.sp)
    }
}

/* ============================ messages ============================ */

@Composable
private fun MessageRow(item: ChatItem, vm: PikoViewModel) {
    when (item.role) {
        "user" -> UserBubble(item, vm)
        "system" -> Surface(
            shape = RoundedCornerShape(10.dp),
            color = PikoColors.Card,
            modifier = Modifier.fillMaxWidth(),
        ) {
            MarkdownText(
                item.text,
                color = PikoColors.TextDim,
                fontSize = 13,
                modifier = Modifier.padding(10.dp),
            )
        }
        else -> AssistantCard(item)
    }
}

@Composable
private fun UserBubble(item: ChatItem, vm: PikoViewModel) {
    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.End) {
        if (item.steer) {
            Text("插话 · 本轮", color = PikoColors.TextFaint, fontSize = 10.sp,
                modifier = Modifier.padding(end = 4.dp, bottom = 2.dp))
        }
        Surface(
            shape = RoundedCornerShape(16.dp),
            color = PikoColors.Bubble,
            modifier = Modifier.widthIn(max = 320.dp),
        ) {
            Text(
                item.text,
                color = PikoColors.Text,
                fontSize = 15.sp,
                modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
            )
        }
        when (item.status) {
            "sending" -> Text("发送中…", color = PikoColors.TextFaint, fontSize = 10.sp,
                modifier = Modifier.padding(top = 2.dp, end = 4.dp))
            "failed" -> Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    "发送失败",
                    color = PikoColors.Danger,
                    fontSize = 11.sp,
                    modifier = Modifier.padding(top = 2.dp, end = 6.dp),
                )
                Text("重试", color = PikoColors.Online, fontSize = 11.sp,
                    modifier = Modifier.clickable { vm.retry(item) }.padding(top = 2.dp))
            }
        }
    }
}

@Composable
private fun AssistantCard(item: ChatItem) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = PikoColors.Card,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(12.dp)) {
            item.modelLabel?.let {
                Text(it, color = PikoColors.TextFaint, fontSize = 10.sp)
                Spacer(Modifier.height(4.dp))
            }
            if (item.text.isNotBlank()) {
                MarkdownView(item.text)
            }
            item.toolName?.let { tool ->
                Spacer(Modifier.height(4.dp))
                Text(
                    "工具：$tool · ${if (item.toolFailed) "失败" else "完成"}",
                    color = if (item.toolFailed) PikoColors.Danger else PikoColors.TextFaint,
                    fontSize = 11.sp,
                    fontFamily = FontFamily.Monospace,
                )
            }
            if (item.status == "aborted") {
                Text("已停止", color = PikoColors.TextFaint, fontSize = 11.sp)
            }
            if (item.status == "failed") {
                Text("回复失败 ${item.errorCode ?: ""}", color = PikoColors.Danger, fontSize = 11.sp)
            }
        }
    }
}

/** Streaming live card: collapsible thinking bar + committed blocks + open tail + tool capsule. */
@Composable
private fun LiveCard(live: com.aster.mobile.net.LiveStreamSnapshot, toolsExpanded: Boolean, onToggleTools: () -> Unit) {
    var thinkingOpen by remember { mutableStateOf(false) }
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = PikoColors.Card,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(12.dp)) {
            if (live.thinking.isNotBlank()) {
                Row(
                    Modifier.fillMaxWidth().clickable { thinkingOpen = !thinkingOpen },
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        "思考中…",
                        color = PikoColors.TextFaint,
                        fontSize = 12.sp,
                        modifier = Modifier.weight(1f),
                    )
                    Icon(
                        if (thinkingOpen) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                        contentDescription = null,
                        tint = PikoColors.TextFaint,
                        modifier = Modifier.size(16.dp),
                    )
                }
                if (thinkingOpen) {
                    Text(
                        live.thinking,
                        color = PikoColors.TextDim,
                        fontSize = 12.sp,
                        fontFamily = FontFamily.Monospace,
                        modifier = Modifier.padding(vertical = 6.dp),
                    )
                }
            }
            // Commit-frontier rendering: closed blocks parse once, tail streams raw.
            val frontier = remember(live.text) { MarkdownBlocks.splitFrontier(live.text) }
            frontier.committed.forEach { raw ->
                MarkdownBlockView(MarkdownBlocks.parseBlock(raw))
                Spacer(Modifier.height(6.dp))
            }
            if (frontier.tail.isNotBlank()) {
                MarkdownText(frontier.tail)
            }
            if (live.tools.isNotEmpty()) {
                Spacer(Modifier.height(6.dp))
                LiveToolCapsule(live.tools, toolsExpanded, onToggleTools)
            }
            if (live.compacting) {
                Text("正在压缩上下文…", color = PikoColors.TextFaint, fontSize = 11.sp)
            }
        }
    }
}

@Composable
private fun LiveToolCapsule(
    tools: List<com.aster.mobile.net.LiveStreamToolSlot>,
    expanded: Boolean,
    onToggle: () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(999.dp),
        color = PikoColors.Bubble,
        onClick = onToggle,
    ) {
        Column(Modifier.padding(horizontal = 12.dp, vertical = 7.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                val running = tools.count { it.status == "running" }
                Text(
                    if (expanded) "${tools.size} 个工具调用" else "工具 ×${tools.size}" +
                        if (running > 0) " · $running 运行中" else "",
                    color = PikoColors.TextDim,
                    fontSize = 12.sp,
                )
            }
            if (expanded) {
                tools.forEach { t ->
                    Text(
                        "• ${t.name} — ${t.status}",
                        color = if (t.status == "running") PikoColors.Online else PikoColors.TextFaint,
                        fontSize = 11.sp,
                        fontFamily = FontFamily.Monospace,
                        modifier = Modifier.padding(top = 4.dp),
                    )
                }
            }
        }
    }
}

/* ============================ capsule slot ============================ */

/** Pills above the composer: reconnect state, notification permission, queue panel. */
@Composable
private fun CapsuleSlot(vm: PikoViewModel, ui: PikoViewModel.UiState) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp)) {
        AnimatedVisibility(ui.sseState != PikoSseClient.State.OPEN && ui.connection == PikoViewModel.ConnectionState.CONNECTED) {
            Surface(
                shape = RoundedCornerShape(999.dp),
                color = PikoColors.Amber.copy(alpha = 0.14f),
            ) {
                Text(
                    "连接中断，正在重连…",
                    color = PikoColors.Amber,
                    fontSize = 12.sp,
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                )
            }
        }
        if (!ui.notificationsGranted) {
            Spacer(Modifier.height(6.dp))
            Surface(
                shape = RoundedCornerShape(999.dp),
                color = PikoColors.Bubble,
            ) {
                Text(
                    "开启通知以接收审批与提醒",
                    color = PikoColors.TextDim,
                    fontSize = 12.sp,
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                )
            }
        }
        // Approval capsules.
        ui.approvals.firstOrNull()?.let { approval ->
            Spacer(Modifier.height(6.dp))
            ApprovalCapsule(approval, vm)
        }
        // Pending secret injection → blind-inject sheet trigger.
        ui.pendingSecrets.firstOrNull()?.let { req ->
            Spacer(Modifier.height(6.dp))
            SecretCapsule(req, vm)
        }
        // Browser handoff card.
        ui.handoff?.takeIf { it.status == "pending" }?.let { handoff ->
            Spacer(Modifier.height(6.dp))
            HandoffCard(handoff, vm)
        }
        // Credential request (mock-driven).
        ui.credentialRequest?.let { req ->
            Spacer(Modifier.height(6.dp))
            CredentialCapsule(req.provider, req.tool, onDismiss = { vm.dismissCredentialRequest() })
        }
        // Queue panel.
        if (ui.queue.isNotEmpty()) {
            Spacer(Modifier.height(6.dp))
            QueuePanel(ui.queue, ui.promoting, running = ui.activeStatus == "running", vm)
        }
        Spacer(Modifier.height(6.dp))
    }
}

@Composable
private fun ApprovalCapsule(a: ApprovalRequestView, vm: PikoViewModel) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = PikoColors.Card,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(12.dp)) {
            Text("需要审批", color = PikoColors.Amber, fontSize = 12.sp)
            Spacer(Modifier.height(4.dp))
            Text(a.summary.ifBlank { "${a.toolName} · ${a.rule}" }, color = PikoColors.Text, fontSize = 13.sp,
                maxLines = 3, overflow = TextOverflow.Ellipsis)
            Spacer(Modifier.height(8.dp))
            Row {
                CapsuleButton("允许一次") { vm.resolveApproval(a.id, "approve_once") }
                CapsuleButton("同类允许") { vm.resolveApproval(a.id, "approve_similar") }
                CapsuleButton("拒绝", amber = true) { vm.resolveApproval(a.id, "deny") }
            }
        }
    }
}

@Composable
private fun SecretCapsule(req: SecretInjectionRequestView, vm: PikoViewModel) {
    var open by remember { mutableStateOf(false) }
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = PikoColors.Card,
        onClick = { open = true },
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(12.dp)) {
            Text("安全凭据请求", color = PikoColors.Amber, fontSize = 12.sp)
            Spacer(Modifier.height(4.dp))
            Text(req.purpose, color = PikoColors.Text, fontSize = 13.sp,
                maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text(
                req.targetDomains.joinToString("  "),
                color = PikoColors.TextFaint,
                fontSize = 11.sp,
            )
        }
    }
    if (open) {
        SecretInjectionSheet(req, onSubmit = { values, persist ->
            vm.submitSecret(req.id, values, persist); open = false
        }, onCancel = {
            vm.cancelSecret(req.id); open = false
        }, onDismiss = { open = false })
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SecretInjectionSheet(
    req: SecretInjectionRequestView,
    onSubmit: (Map<String, String>, Boolean) -> Unit,
    onCancel: () -> Unit,
    onDismiss: () -> Unit,
) {
    val values = remember { mutableStateOf(req.fields.associate { it.key to "" }) }
    var persist by remember { mutableStateOf(false) }
    var secondsLeft by remember { mutableIntStateOf(0) }
    LaunchedEffect(req.id) {
        while (true) {
            secondsLeft = ((req.expiresAt - System.currentTimeMillis()) / 1000L).toInt().coerceAtLeast(0)
            if (secondsLeft <= 0) break
            kotlinx.coroutines.delay(1_000)
        }
    }
    ModalBottomSheet(onDismissRequest = onDismiss, containerColor = PikoColors.Card) {
        Column(Modifier.fillMaxWidth().padding(20.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("安全凭据注入", color = PikoColors.Text, fontSize = 17.sp, modifier = Modifier.weight(1f))
                Text("${secondsLeft}s", color = PikoColors.Amber, fontSize = 13.sp, fontFamily = FontFamily.Monospace)
            }
            Spacer(Modifier.height(4.dp))
            Text(req.purpose, color = PikoColors.TextDim, fontSize = 13.sp)
            Spacer(Modifier.height(4.dp))
            Text(
                "仅注入：" + req.targetDomains.joinToString("、"),
                color = PikoColors.TextFaint, fontSize = 12.sp,
            )
            Spacer(Modifier.height(14.dp))
            req.fields.forEach { field ->
                var visible by remember(field.key) { mutableStateOf(false) }
                OutlinedTextField(
                    value = values.value[field.key] ?: "",
                    onValueChange = { v -> values.value = values.value + (field.key to v) },
                    label = { Text(field.label.ifBlank { field.key }, fontSize = 12.sp) },
                    placeholder = { field.placeholder?.let { Text(it, fontSize = 12.sp) } },
                    singleLine = true,
                    visualTransformation = if (field.secret && !visible) {
                        PasswordVisualTransformation()
                    } else VisualTransformation.None,
                    trailingIcon = {
                        if (field.secret) {
                            TextButton(onClick = { visible = !visible }) {
                                Text(if (visible) "隐藏" else "显示", fontSize = 11.sp, color = PikoColors.TextDim)
                            }
                        }
                    },
                    modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
                    colors = OutlinedTextFieldDefaults.colors(
                        focusedContainerColor = PikoColors.Input,
                        unfocusedContainerColor = PikoColors.Input,
                        focusedBorderColor = PikoColors.Border,
                        unfocusedBorderColor = PikoColors.Border,
                    ),
                )
            }
            if (req.allowPersist) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    androidx.compose.material3.Checkbox(checked = persist, onCheckedChange = { persist = it })
                    Text("加密保存到服务端保险箱", color = PikoColors.TextDim, fontSize = 12.sp)
                }
            }
            Spacer(Modifier.height(10.dp))
            Row {
                CapsuleButton("提交", amber = false) {
                    onSubmit(values.value, persist)
                }
                CapsuleButton("拒绝", amber = true) { onCancel() }
            }
            Spacer(Modifier.height(16.dp))
        }
    }
}

@Composable
private fun HandoffCard(h: BrowserHandoffView, vm: PikoViewModel) {
    var code by remember { mutableStateOf("") }
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = PikoColors.Card,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(12.dp)) {
            Text(
                "人工接管 · ${h.kind}",
                color = PikoColors.Amber, fontSize = 12.sp,
            )
            Spacer(Modifier.height(4.dp))
            Text(h.title, color = PikoColors.Text, fontSize = 14.sp)
            if (h.message.isNotBlank()) {
                Text(h.message, color = PikoColors.TextDim, fontSize = 12.sp)
            }
            h.codeHint?.let { Text("提示：$it", color = PikoColors.TextFaint, fontSize = 11.sp) }
            h.snapshotDataUrl?.let { dataUrl ->
                val bmp = remember(dataUrl) { decodeDataUrl(dataUrl) }
                bmp?.let {
                    Spacer(Modifier.height(8.dp))
                    androidx.compose.foundation.Image(
                        bitmap = it.asImageBitmap(),
                        contentDescription = "接管截图",
                        modifier = Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)),
                    )
                }
            }
            if (h.kind == "verification_code") {
                OutlinedTextField(
                    value = code,
                    onValueChange = { code = it },
                    label = { Text("验证码", fontSize = 12.sp) },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp),
                    colors = OutlinedTextFieldDefaults.colors(
                        focusedContainerColor = PikoColors.Input,
                        unfocusedContainerColor = PikoColors.Input,
                        focusedBorderColor = PikoColors.Border,
                        unfocusedBorderColor = PikoColors.Border,
                    ),
                )
            }
            Spacer(Modifier.height(8.dp))
            Row {
                when (h.kind) {
                    "verification_code" -> {
                        CapsuleButton("提交验证码") {
                            vm.resolveHandoff(h.id, "{\"action\":\"submit_code\",\"code\":${quote(code)}}")
                        }
                    }
                    else -> CapsuleButton("继续") {
                        vm.resolveHandoff(h.id, "{\"action\":\"continue\"}")
                    }
                }
                CapsuleButton("中止", amber = true) {
                    vm.resolveHandoff(h.id, "{\"action\":\"abort\",\"reason\":\"user\"}")
                }
            }
        }
    }
}

private fun decodeDataUrl(dataUrl: String): android.graphics.Bitmap? = runCatching {
    val base64 = dataUrl.substringAfter(',', "")
    if (base64.isEmpty()) return null
    val bytes = android.util.Base64.decode(base64, android.util.Base64.DEFAULT)
    android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
}.getOrNull()

private fun quote(s: String): String = kotlinx.serialization.json.JsonPrimitive(s).toString()

@Composable
private fun CredentialCapsule(provider: String, tool: String, onDismiss: () -> Unit) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = PikoColors.Card,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("需要凭据授权（Mock）", color = PikoColors.Amber, fontSize = 12.sp)
                Text("$provider · $tool", color = PikoColors.TextDim, fontSize = 12.sp)
            }
            TextButton(onClick = onDismiss) { Text("关闭", color = PikoColors.TextDim) }
        }
    }
}

@Composable
private fun QueuePanel(
    queue: List<QueuedRequest>,
    promoting: Set<String>,
    running: Boolean,
    vm: PikoViewModel,
) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = PikoColors.Card,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(vertical = 4.dp)) {
            queue.forEach { item ->
                Row(
                    Modifier.fillMaxWidth().padding(start = 12.dp, end = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f)) {
                        Text(
                            item.text.ifBlank { "（排队消息）" },
                            color = PikoColors.Text,
                            fontSize = 13.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text("排队中", color = PikoColors.TextFaint, fontSize = 11.sp)
                    }
                    TextButton(
                        onClick = { vm.promote(item.requestId) },
                        enabled = running && !promoting.contains(item.requestId),
                    ) {
                        Text(
                            "立即插入",
                            color = if (running) PikoColors.Online else PikoColors.TextFaint,
                            fontSize = 12.sp,
                        )
                    }
                    TextButton(onClick = { vm.abort(item.requestId) }) {
                        Text("取消", color = PikoColors.TextDim, fontSize = 12.sp)
                    }
                }
            }
        }
    }
}

/* ============================ composer ============================ */

@Composable
private fun Composer(
    ui: PikoViewModel.UiState,
    onSend: (String) -> Unit,
    onStop: () -> Unit,
    onModelClick: () -> Unit,
) {
    var text by remember { mutableStateOf("") }
    val focusManager = LocalFocusManager.current
    val keyboardController = LocalSoftwareKeyboardController.current
    val running = ui.activeStatus == "running"

    fun submit() {
        if (text.isBlank()) return
        onSend(text)
        text = ""
        focusManager.clearFocus()
        keyboardController?.hide()
    }

    Surface(color = PikoColors.Background) {
        Row(
            Modifier.fillMaxWidth().padding(start = 12.dp, end = 8.dp, bottom = 8.dp),
            verticalAlignment = Alignment.Bottom,
        ) {
            IconButton(onClick = onModelClick) {
                Icon(
                    Icons.Outlined.KeyboardArrowDown,
                    contentDescription = "模型",
                    tint = PikoColors.TextFaint,
                )
            }
            OutlinedTextField(
                value = text,
                onValueChange = { text = it },
                modifier = Modifier.weight(1f),
                placeholder = {
                    Text(
                        if (running) "正在回复，Enter 插话/排队" else "发消息给 Piko…",
                        color = PikoColors.TextFaint,
                        fontSize = 14.sp,
                    )
                },
                maxLines = 5,
                shape = RoundedCornerShape(22.dp),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                keyboardActions = KeyboardActions(onSend = { submit() }),
                colors = OutlinedTextFieldDefaults.colors(
                    focusedContainerColor = PikoColors.Input,
                    unfocusedContainerColor = PikoColors.Input,
                    focusedBorderColor = PikoColors.Border,
                    unfocusedBorderColor = PikoColors.Border,
                    focusedTextColor = PikoColors.Text,
                    unfocusedTextColor = PikoColors.Text,
                ),
            )
            if (running) {
                IconButton(onClick = onStop) {
                    Icon(Icons.Outlined.Stop, contentDescription = "停止回复", tint = PikoColors.Danger)
                }
            }
            IconButton(onClick = { submit() }, enabled = text.isNotBlank()) {
                Icon(
                    Icons.Outlined.Send,
                    contentDescription = if (running) "插话" else "发送",
                    tint = if (text.isNotBlank()) PikoColors.Online else PikoColors.TextFaint,
                )
            }
        }
    }
}

/* ============================ model sheet ============================ */

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ModelSheet(
    ui: PikoViewModel.UiState,
    onSelect: (com.aster.mobile.net.ModelEntry) -> Unit,
    onPrimary: () -> Unit,
    onClose: () -> Unit,
) {
    ModalBottomSheet(onDismissRequest = onClose, containerColor = PikoColors.Card) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
            Text("选择模型", color = PikoColors.Text, fontSize = 17.sp)
            Spacer(Modifier.height(10.dp))
            ui.models?.let { models ->
                Row(
                    Modifier.fillMaxWidth().padding(vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f)) {
                        Text("当前：${models.current.label}", color = PikoColors.Text, fontSize = 14.sp)
                        Text(
                            models.current.id,
                            color = PikoColors.TextFaint,
                            fontSize = 11.sp,
                            fontFamily = FontFamily.Monospace,
                        )
                    }
                    models.current.kind?.let {
                        Surface(shape = RoundedCornerShape(999.dp), color = PikoColors.Bubble) {
                            Text(
                                when (it) {
                                    "primary" -> "主模型"
                                    "manual" -> "手动指定"
                                    else -> "自动降级"
                                },
                                color = PikoColors.TextDim, fontSize = 11.sp,
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                            )
                        }
                    }
                }
                if (models.canSelect) {
                    TextButton(onClick = onPrimary) {
                        Text("切回主模型", color = PikoColors.Online, fontSize = 13.sp)
                    }
                    models.selectable.forEach { m ->
                        Row(
                            Modifier.fillMaxWidth()
                                .clickable { onSelect(m); onClose() }
                                .padding(vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(Modifier.weight(1f)) {
                                Text(m.label, color = PikoColors.Text, fontSize = 14.sp)
                                Text(
                                    "${m.provider}/${m.id}" +
                                        (m.contextWindow?.let { " · ${it / 1000}k" } ?: ""),
                                    color = PikoColors.TextFaint,
                                    fontSize = 11.sp,
                                    fontFamily = FontFamily.Monospace,
                                )
                            }
                        }
                    }
                } else {
                    Text("当前模型不可切换", color = PikoColors.TextDim, fontSize = 13.sp)
                }
            } ?: Text("模型列表加载中…", color = PikoColors.TextDim, fontSize = 13.sp)
            Spacer(Modifier.height(24.dp))
        }
    }
}
