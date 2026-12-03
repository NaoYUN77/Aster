package com.aster.mobile.ui

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Extension
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLifecycleOwner
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import com.aster.mobile.net.ApiException
import com.aster.mobile.net.ConnectorConnection
import com.aster.mobile.net.ConnectorListResponse
import com.aster.mobile.net.McpServerSummary
import com.aster.mobile.net.McpSignInStartResult
import com.aster.mobile.net.SavedSecretMetadata
import com.aster.mobile.state.PikoViewModel
import com.aster.mobile.ui.theme.Piko
import kotlinx.coroutines.launch

private val CONNECTOR_IDS = listOf(
    "github" to "GitHub",
    "gmail" to "Gmail",
    "outlook" to "Outlook",
    "linear" to "Linear",
    "notion" to "Notion",
    "google_calendar" to "Google Calendar",
    "google_drive" to "Google Drive",
)

private data class ConnectorCard(
    val id: String,
    val name: String,
    val status: String, // disconnected | pending | connected | error
    val accountLabel: String?,
    val scopes: List<String>,
    val error: String?,
)

/** Mirrors web `mapConnectorList`: prefer the connection whose slug == provider. */
private fun mapConnectors(resp: ConnectorListResponse): List<ConnectorCard> {
    val defs = resp.providers.associateBy { it.provider }
    return CONNECTOR_IDS.map { (id, fallbackName) ->
        val def = defs[id]
        val conn = resp.connections.firstOrNull { it.provider == id && it.slug == id }
            ?: resp.connections.firstOrNull { it.provider == id }
        ConnectorCard(
            id = id,
            name = def?.displayName?.ifBlank { fallbackName } ?: fallbackName,
            status = when (conn?.status) {
                "connected" -> "connected"
                "pending" -> "pending"
                "error" -> "error"
                else -> "disconnected"
            },
            accountLabel = conn?.accountLabel?.takeIf { it.isNotBlank() },
            scopes = conn?.scopes?.takeIf { it.isNotEmpty() } ?: def?.defaultScopes ?: emptyList(),
            error = conn?.lastErrorCode,
        )
    }
}

/**
 * Native port of the web ConnectorsPage — three sub-pages behind a segmented
 * capsule: 官方连接器 / MCP / 凭据库. OAuth always opens in the system browser;
 * coming back to the foreground auto-refreshes the list.
 */
@Composable
fun ConnectorsScreen(vm: PikoViewModel, ui: PikoViewModel.UiState) {
    var tab by rememberSaveable { mutableStateOf(0) }
    var refreshTick by remember { mutableStateOf(0) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<String?>(null) }

    var connectors by remember { mutableStateOf<List<ConnectorCard>>(emptyList()) }
    var mcpServers by remember { mutableStateOf<List<McpServerSummary>>(emptyList()) }
    var secrets by remember { mutableStateOf<List<SavedSecretMetadata>>(emptyList()) }

    val scope = rememberCoroutineScope()
    val ctx = LocalContext.current

    // Foreground resume → refresh (OAuth round-trips through the system browser).
    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) refreshTick++
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    LaunchedEffect(ui.baseUrl, refreshTick) {
        val api = vm.apiClient() ?: run {
            loading = false
            error = "尚未连接服务器"
            return@LaunchedEffect
        }
        loading = true
        error = null
        try {
            when (tab) {
                0 -> connectors = mapConnectors(api.listConnectors())
                1 -> mcpServers = api.listMcpServers().items
                else -> secrets = api.listSavedSecrets().secrets
            }
        } catch (e: Exception) {
            error = (e as? ApiException)?.message ?: "数据加载失败"
        }
        loading = false
    }

    Column(Modifier.fillMaxSize().background(Piko.stage)) {
        ScreenHeader("连接") {
            SegmentedCapsule(
                options = listOf("官方连接器", "MCP", "凭据库"),
                selected = tab,
                onSelect = {
                    tab = it
                    error = null
                    loading = true
                    refreshTick++
                },
            )
            Spacer(Modifier.weight(1f))
            Surface(
                onClick = { refreshTick++ },
                shape = RoundedCornerShape(999.dp),
                color = Piko.card,
                border = androidx.compose.foundation.BorderStroke(1.dp, Piko.border),
            ) {
                Icon(
                    Icons.Outlined.Refresh,
                    "刷新",
                    tint = Piko.textSecondary,
                    modifier = Modifier.padding(7.dp).size(15.dp),
                )
            }
        }

        val items: List<@Composable () -> Unit> = when (tab) {
            0 -> connectors.map { card ->
                { ConnectorRow(card, vm, onChanged = { refreshTick++ }) }
            }
            1 -> mcpServers.map { server ->
                { McpRow(server, vm, onChanged = { refreshTick++ }) }
            }
            else -> secrets.map { secret ->
                { SecretRow(secret, vm, onChanged = { refreshTick++ }) }
            }
        }

        if (loading || error != null || items.isEmpty()) {
            CenteredState(
                loading = loading,
                error = error,
                empty = true,
                emptyText = when (tab) {
                    0 -> "暂无连接器数据"
                    1 -> "mcp.json 中未配置 MCP 服务"
                    else -> "保险箱里还没有已保存凭据"
                },
            ) { refreshTick++ }
        } else {
            Column(
                Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                items.forEach { it() }
                Spacer(Modifier.height(20.dp))
            }
        }
    }
}

/* ---------------- official connectors ---------------- */

@Composable
private fun ConnectorRow(card: ConnectorCard, vm: PikoViewModel, onChanged: () -> Unit) {
    var busy by remember { mutableStateOf(false) }
    var errorText by remember { mutableStateOf<String?>(null) }
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()

    val (dot, label) = when (card.status) {
        "connected" -> Piko.online to "已连接"
        "pending" -> Piko.attention to "授权中"
        "error" -> Piko.destructive to "异常"
        else -> Piko.textMuted to "未连接"
    }

    PanelCard(icon = Icons.Outlined.Link, title = card.name, right = {
        StatusDot(dot)
        Spacer(Modifier.width(5.dp))
        Text(label, color = dot, fontSize = 11.5.sp, fontWeight = FontWeight.Medium)
    }) {
        if (!card.accountLabel.isNullOrBlank()) {
            Text(
                card.accountLabel,
                color = Piko.textSecondary,
                fontSize = 12.sp,
                fontFamily = FontFamily.Monospace,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Spacer(Modifier.height(6.dp))
        }
        if (card.scopes.isNotEmpty()) {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                card.scopes.take(4).forEach { MiniChip(it) }
            }
            Spacer(Modifier.height(6.dp))
        }
        card.error?.let {
            Text(it, color = Piko.destructive, fontSize = 11.sp)
            Spacer(Modifier.height(6.dp))
        }
        errorText?.let {
            Text(it, color = Piko.destructive, fontSize = 11.sp)
            Spacer(Modifier.height(6.dp))
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (card.status == "connected" || card.status == "pending") {
                PikoPillButton("断开", PillStyle.Destructive, enabled = !busy) {
                    busy = true
                    errorText = null
                    scope.launch {
                        try {
                            vm.apiClient()?.deleteConnector(card.id)
                            onChanged()
                        } catch (e: Exception) {
                            errorText = (e as? ApiException)?.message ?: "断开失败"
                        }
                        busy = false
                    }
                }
            }
            if (card.status != "connected") {
                PikoPillButton(
                    if (busy) "拉起授权…" else if (card.status == "pending") "重新授权" else "授权连接",
                    PillStyle.Primary,
                    enabled = !busy,
                ) {
                    busy = true
                    errorText = null
                    scope.launch {
                        try {
                            val api = vm.apiClient() ?: throw ApiException("OFFLINE", "尚未连接服务器")
                            api.createConnector(card.id, card.id)
                            val url = api.startConnectorOAuth(card.id).url
                            if (url.isBlank()) throw ApiException("INVALID_RESPONSE", "服务器没有返回授权地址")
                            runCatching {
                                ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                            }
                            onChanged()
                        } catch (e: Exception) {
                            errorText = (e as? ApiException)?.message ?: "授权启动失败"
                        }
                        busy = false
                    }
                }
            }
        }
    }
}

/* ---------------- mcp servers ---------------- */

@Composable
private fun McpRow(server: McpServerSummary, vm: PikoViewModel, onChanged: () -> Unit) {
    var oauth by remember { mutableStateOf<McpSignInStartResult?>(null) }
    var pastedUrl by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var errorText by remember { mutableStateOf<String?>(null) }
    var doneText by remember { mutableStateOf<String?>(null) }
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()

    val (dot, label) = when {
        !server.available -> Piko.textMuted to "不可用"
        server.authStatus == "authorized" -> Piko.online to "已授权"
        server.authStatus == "auth_required" -> Piko.attention to "待授权"
        else -> Piko.online to "在线"
    }

    PanelCard(icon = Icons.Outlined.Extension, title = server.name, badge = server.transport.uppercase(), right = {
        StatusDot(dot)
        Spacer(Modifier.width(5.dp))
        Text(label, color = dot, fontSize = 11.5.sp, fontWeight = FontWeight.Medium)
    }) {
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            MiniChip("工具 ${server.toolCount}")
            if (server.hasOAuth) MiniChip("OAuth")
        }
        server.url?.let {
            Spacer(Modifier.height(5.dp))
            Text(it, color = Piko.textMuted, fontSize = 11.sp, fontFamily = FontFamily.Monospace,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        server.lastErrorCode?.let {
            Spacer(Modifier.height(5.dp))
            Text(it, color = Piko.destructive, fontSize = 11.sp)
        }
        errorText?.let {
            Spacer(Modifier.height(5.dp))
            Text(it, color = Piko.destructive, fontSize = 11.sp)
        }
        doneText?.let {
            Spacer(Modifier.height(5.dp))
            Text(it, color = Piko.online, fontSize = 11.sp)
        }

        if (server.hasOAuth && server.authStatus != "authorized") {
            Spacer(Modifier.height(10.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                PikoPillButton(
                    if (busy) "处理中…" else if (oauth == null) "发起授权" else "打开授权页",
                    PillStyle.Primary,
                    enabled = !busy,
                ) {
                    val existing = oauth
                    if (existing != null) {
                        runCatching {
                            ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(existing.authorizationUrl)))
                        }
                    } else {
                        busy = true
                        errorText = null
                        scope.launch {
                            try {
                                val api = vm.apiClient()
                                    ?: throw ApiException("OFFLINE", "尚未连接服务器")
                                val result = api.startMcpOAuth(server.name, mode = "web")
                                if (result.kind == "authorized") {
                                    doneText = "已授权 · ${result.toolCount} 个工具"
                                    onChanged()
                                } else {
                                    oauth = result
                                    runCatching {
                                        ctx.startActivity(
                                            Intent(Intent.ACTION_VIEW, Uri.parse(result.authorizationUrl))
                                        )
                                    }
                                }
                            } catch (e: Exception) {
                                errorText = (e as? ApiException)?.message ?: "授权启动失败"
                            }
                            busy = false
                        }
                    }
                }
            }
            oauth?.let {
                Spacer(Modifier.height(8.dp))
                Text(
                    "跨网无法自动回调时，粘贴浏览器地址栏中的回调 URL：",
                    color = Piko.textMuted,
                    fontSize = 11.sp,
                )
                Spacer(Modifier.height(6.dp))
                OutlinedTextField(
                    value = pastedUrl,
                    onValueChange = { pastedUrl = it },
                    placeholder = {
                        Text("http://127.0.0.1:…/callback?code=…", color = Piko.textMuted, fontSize = 11.sp)
                    },
                    singleLine = true,
                    shape = RoundedCornerShape(10.dp),
                    textStyle = androidx.compose.ui.text.TextStyle(
                        color = Piko.foreground, fontSize = 11.5.sp, fontFamily = FontFamily.Monospace,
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
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    PikoPillButton("完成授权", PillStyle.Primary, enabled = !busy && pastedUrl.isNotBlank()) {
                        busy = true
                        errorText = null
                        scope.launch {
                            try {
                                val api = vm.apiClient()
                                    ?: throw ApiException("OFFLINE", "尚未连接服务器")
                                val done = api.completeMcpOAuth(server.name, it.state, pastedUrl.trim())
                                doneText = if (done.reconnected) {
                                    "授权完成 · ${done.toolCount} 个工具"
                                } else "授权已提交"
                                oauth = null
                                onChanged()
                            } catch (e: Exception) {
                                errorText = (e as? ApiException)?.message ?: "回调交换失败"
                            }
                            busy = false
                        }
                    }
                }
            }
        }
    }
}

/* ---------------- secrets vault ---------------- */

@Composable
private fun SecretRow(secret: SavedSecretMetadata, vm: PikoViewModel, onChanged: () -> Unit) {
    var busy by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    PanelCard(icon = Icons.Outlined.Key, title = secret.purpose.ifBlank { secret.id }) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                if (secret.targetDomains.isNotEmpty()) {
                    Text(
                        secret.targetDomains.joinToString("  "),
                        color = Piko.textSecondary,
                        fontSize = 11.5.sp,
                        fontFamily = FontFamily.Monospace,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Text(
                    "字段 ${secret.fieldKeys.joinToString("、").ifBlank { "—" }} · 更新于 ${Format.isoShort(secret.lastUsedAt ?: secret.createdAt)}",
                    color = Piko.textMuted,
                    fontSize = 11.sp,
                )
            }
            PikoPillButton("删除", PillStyle.Destructive, enabled = !busy) {
                busy = true
                scope.launch {
                    try {
                        vm.apiClient()?.revokeSecret(secret.id)
                        onChanged()
                    } catch (ignored: Exception) {}
                    busy = false
                }
            }
        }
    }
}
