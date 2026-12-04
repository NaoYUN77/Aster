package com.aster.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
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
import androidx.compose.material.icons.outlined.CloudDone
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Route
import androidx.compose.material.icons.outlined.Storage
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.aster.mobile.net.ApiException
import com.aster.mobile.net.ModelRoutingConfig
import com.aster.mobile.net.ModelRoutingResponse
import com.aster.mobile.net.ProviderModelRef
import com.aster.mobile.net.ProviderRecordView
import com.aster.mobile.net.deriveProviderIdentity
import com.aster.mobile.net.isSecondaryProviderApi
import com.aster.mobile.net.providerApiLabel
import com.aster.mobile.state.PikoViewModel
import com.aster.mobile.ui.theme.Piko
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

private val PRIMARY_API_IDS = listOf("openai-completions", "openai-responses")

private val SECONDARY_API_IDS = listOf("anthropic-messages", "google-generative-ai")

private val ROLE_ROWS = listOf(
    Triple("chat", "主对话", "日常回复"),
    Triple("subagent", "子代理", "后台任务"),
    Triple("dreaming", "夜间整理", "记忆提炼"),
    Triple("compaction", "上下文压缩", "长对话摘要"),
)

/** Serialize routing for PUT — explicit nulls mean "继承主对话" (matches web JSON.stringify). */
private fun routingBody(cfg: ModelRoutingConfig): String = buildJsonObject {
    put("chat", buildJsonObject {
        put("primary", buildJsonObject {
            put("provider", cfg.chat.primary.provider)
            put("modelId", cfg.chat.primary.modelId)
        })
        putJsonArray("fallbacks") {
            cfg.chat.fallbacks.forEach { ref ->
                addJsonObject {
                    put("provider", ref.provider)
                    put("modelId", ref.modelId)
                }
            }
        }
    })
    for ((role, ref) in listOf("subagent" to cfg.subagent, "dreaming" to cfg.dreaming, "compaction" to cfg.compaction)) {
        put(
            role,
            ref?.let {
                kotlinx.serialization.json.JsonObject(
                    mapOf(
                        "provider" to kotlinx.serialization.json.JsonPrimitive(it.provider),
                        "modelId" to kotlinx.serialization.json.JsonPrimitive(it.modelId),
                    )
                )
            } ?: JsonNull,
        )
    }
}.toString()

/**
 * Native port of the web ModelConfigPage — 4-role routing card + provider list
 * + add-provider sheet. Zero WebView; every mutation hits the REST contract.
 */
@Composable
fun ModelsConfigScreen(vm: PikoViewModel, ui: PikoViewModel.UiState) {
    var providers by remember { mutableStateOf<List<ProviderRecordView>>(emptyList()) }
    var routing by remember { mutableStateOf<ModelRoutingResponse?>(null) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<String?>(null) }
    var refreshTick by remember { mutableStateOf(0) }
    var rolePicker by remember { mutableStateOf<String?>(null) }
    var editor by remember { mutableStateOf<ProviderRecordView?>(null) }
    var showAdd by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    LaunchedEffect(ui.baseUrl, refreshTick) {
        val api = vm.apiClient() ?: run {
            loading = false
            error = "尚未连接服务器"
            return@LaunchedEffect
        }
        loading = true
        error = null
        try {
            providers = api.listProviders().items
            routing = api.getModelRouting()
        } catch (e: Exception) {
            error = (e as? ApiException)?.message ?: "模型配置加载失败"
        }
        loading = false
    }

    fun saveRouting(cfg: ModelRoutingConfig) {
        scope.launch {
            try {
                val api = vm.apiClient() ?: return@launch
                val saved = api.updateModelRouting(routingBody(cfg))
                routing = saved
                vm.toast(if (saved.effective == "next_request") "已保存，下一次请求生效" else "已保存并立即生效")
            } catch (e: Exception) {
                vm.toast((e as? ApiException)?.message ?: "路由保存失败")
            }
        }
    }

    when {
        loading && routing == null -> CenteredState(
            loading = true, error = null, empty = false, emptyText = "",
        ) { refreshTick++ }
        error != null && routing == null -> CenteredState(
            loading = false, error = error, empty = false, emptyText = "",
        ) { refreshTick++ }
        else -> Column(
            Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            RoleRoutingCard(
                routing = routing,
                providers = providers,
                onPick = { rolePicker = it },
            )
            ProvidersCard(
                providers = providers,
                vm = vm,
                onChanged = { refreshTick++ },
                onEdit = { editor = it },
                onAdd = { showAdd = true },
            )
            Spacer(Modifier.height(20.dp))
        }
    }

    // Role → model picker sheet.
    val picking = rolePicker
    val routingData = routing
    if (picking != null && routingData != null) {
        RolePickerSheet(
            role = picking,
            routing = routingData.routing,
            providers = providers,
            onClose = { rolePicker = null },
            onSelect = { ref ->
                val cfg = routingData.routing
                val next = when (picking) {
                    "chat" -> if (ref != null) cfg.copy(chat = cfg.chat.copy(primary = ref)) else cfg
                    "subagent" -> cfg.copy(subagent = ref)
                    "dreaming" -> cfg.copy(dreaming = ref)
                    else -> cfg.copy(compaction = ref)
                }
                rolePicker = null
                if (next != cfg) saveRouting(next)
            },
        )
    }

    val existingIds = providers.map { it.id }.toSet()
    if (showAdd) {
        ProviderEditSheet(
            existing = null,
            existingIds = existingIds,
            vm = vm,
            onClose = { showAdd = false },
            onSaved = { showAdd = false; refreshTick++ },
        )
    }
    editor?.let {
        ProviderEditSheet(
            existing = it,
            existingIds = existingIds,
            vm = vm,
            onClose = { editor = null },
            onSaved = { editor = null; refreshTick++ },
        )
    }
}

/* ---------------- role routing card ---------------- */

@Composable
private fun RoleRoutingCard(
    routing: ModelRoutingResponse?,
    providers: List<ProviderRecordView>,
    onPick: (String) -> Unit,
) {
    PanelCard(icon = Icons.Outlined.Route, title = "角色模型") {
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            ROLE_ROWS.forEachIndexed { idx, (role, label, hint) ->
                if (idx > 0) {
                    Spacer(Modifier.height(8.dp))
                    Spacer(
                        Modifier.fillMaxWidth().height(1.dp).background(Piko.hairline)
                    )
                    Spacer(Modifier.height(8.dp))
                }
                val ref = when (role) {
                    "chat" -> routing?.routing?.chat?.primary
                    "subagent" -> routing?.routing?.subagent
                    "dreaming" -> routing?.routing?.dreaming
                    else -> routing?.routing?.compaction
                }
                val resolved = routing?.resolved?.get(role)
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .clickable { onPick(role) }
                        .padding(horizontal = 4.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    // Fixed label column — the weighted value column can never
                    // crush these titles to 0dp on long model ids.
                    Column(Modifier.width(104.dp)) {
                        Text(label, color = Piko.foreground, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                        Text(
                            hint,
                            color = Piko.textMuted,
                            fontSize = 11.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Spacer(Modifier.width(10.dp))
                    Column(Modifier.weight(1f), horizontalAlignment = Alignment.End) {
                        if (role == "chat" || ref != null) {
                            Text(
                                resolved?.modelId ?: ref?.modelId ?: "未配置",
                                color = Piko.foreground,
                                fontSize = 12.sp,
                                fontFamily = FontFamily.Monospace,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        } else {
                            MiniChip("继承主对话")
                        }
                    }
                    Spacer(Modifier.width(6.dp))
                    Icon(
                        Icons.Outlined.ExpandMore, null,
                        tint = Piko.textMuted,
                        modifier = Modifier.size(16.dp),
                    )
                }
            }
        }
    }
}

/* ---------------- model picker sheet ---------------- */

@Composable
private fun RolePickerSheet(
    role: String,
    routing: ModelRoutingConfig,
    providers: List<ProviderRecordView>,
    onClose: () -> Unit,
    onSelect: (ProviderModelRef?) -> Unit,
) {
    val title = ROLE_ROWS.firstOrNull { it.first == role }?.second ?: role
    val current: ProviderModelRef? = when (role) {
        "chat" -> routing.chat.primary
        "subagent" -> routing.subagent
        "dreaming" -> routing.dreaming
        else -> routing.compaction
    }
    PikoBottomSheet(onDismissRequest = onClose) {
        Column(
            Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp),
        ) {
            Text("选择模型 · $title", color = Piko.foreground, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            Spacer(Modifier.height(10.dp))
            if (role != "chat") {
                PickerRow(
                    label = "继承主对话",
                    mono = routing.chat.primary.modelId.ifBlank { null },
                    selected = current == null,
                ) { onSelect(null) }
            }
            providers.filter { it.enabled }.forEach { provider ->
                Spacer(Modifier.height(8.dp))
                Text(
                    provider.label.ifBlank { provider.id } +
                        (if (provider.source == "env") "（环境变量）" else ""),
                    color = Piko.textMuted,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Medium,
                )
                provider.models.forEach { m ->
                    PickerRow(
                        label = m.name?.takeIf { it.isNotBlank() } ?: m.id,
                        mono = "${provider.id}/${m.id}" +
                            (if (m.contextWindow > 0) " · ${m.contextWindow / 1000}k" else ""),
                        selected = current?.provider == provider.id && current.modelId == m.id,
                    ) { onSelect(ProviderModelRef(provider.id, m.id)) }
                }
            }
            Spacer(Modifier.height(24.dp))
        }
    }
}

@Composable
private fun PickerRow(label: String, mono: String?, selected: Boolean, onClick: () -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(if (selected) Piko.selected else androidx.compose.ui.graphics.Color.Transparent)
            .clickable(onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(label, color = Piko.foreground, fontSize = 13.5.sp)
            mono?.let { Text(it, color = Piko.textMuted, fontSize = 11.sp, fontFamily = FontFamily.Monospace) }
        }
        if (selected) Icon(Icons.Outlined.CloudDone, null, tint = Piko.online, modifier = Modifier.size(16.dp))
    }
}

/* ---------------- providers card ---------------- */

@Composable
private fun ProvidersCard(
    providers: List<ProviderRecordView>,
    vm: PikoViewModel,
    onChanged: () -> Unit,
    onEdit: (ProviderRecordView) -> Unit,
    onAdd: () -> Unit,
) {
    PanelCard(
        icon = Icons.Outlined.Storage,
        title = "模型接口",
        right = {
            PikoPillButton("+ 添加", PillStyle.Primary, onClick = onAdd)
        },
    ) {
        if (providers.isEmpty()) {
            Text("暂无接口配置", color = Piko.textMuted, fontSize = 12.5.sp)
        }
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            providers.forEach { p -> ProviderRow(p, vm, onChanged, onEdit) }
        }
    }
}

@Composable
private fun ProviderRow(
    p: ProviderRecordView,
    vm: PikoViewModel,
    onChanged: () -> Unit,
    onEdit: (ProviderRecordView) -> Unit,
) {
    var busy by remember { mutableStateOf(false) }
    var testResult by remember { mutableStateOf<String?>(null) }
    var testOk by remember { mutableStateOf(true) }
    val scope = rememberCoroutineScope()
    val readonly = p.source == "env"

    fun refresh() {
        busy = true
        scope.launch {
            try {
                val r = vm.apiClient()?.refreshProviderModels(p.id)
                vm.toast("已刷新：新增 ${r?.added ?: 0} · 跳过 ${r?.skipped ?: 0}")
                onChanged()
            } catch (e: Exception) {
                vm.toast((e as? ApiException)?.message ?: "刷新失败")
            }
            busy = false
        }
    }

    Surface(
        shape = RoundedCornerShape(14.dp),
        color = Piko.shell,
        border = androidx.compose.foundation.BorderStroke(1.dp, Piko.hairline),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(12.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            p.label.ifBlank { p.id },
                            color = Piko.foreground,
                            fontSize = 13.5.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (readonly) {
                            Spacer(Modifier.width(6.dp))
                            MiniChip("环境变量")
                        }
                    }
                    Text(
                        p.baseUrl,
                        color = Piko.textMuted,
                        fontSize = 11.sp,
                        fontFamily = FontFamily.Monospace,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                EnableSwitch(checked = p.enabled, enabled = !busy) { want ->
                    busy = true
                    scope.launch {
                        try {
                            vm.apiClient()?.updateProvider(p.id, "{\"enabled\":$want}")
                            onChanged()
                        } catch (e: Exception) {
                            vm.toast((e as? ApiException)?.message ?: "切换失败")
                        }
                        busy = false
                    }
                }
            }
            Spacer(Modifier.height(8.dp))
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    MiniChip(providerApiLabel(p.defaultApi))
                    MiniChip("${p.models.size} 模型")
                }
                Spacer(Modifier.weight(1f))
                Row(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (readonly) {
                        PikoPillButton(if (busy) "…" else "测试", PillStyle.Outline, enabled = !busy) {
                            busy = true
                            testResult = null
                            scope.launch {
                                try {
                                    val r = vm.apiClient()?.testSavedProvider(p.id)
                                    testOk = r?.ok == true
                                    testResult = if (r?.ok == true) {
                                        "连通正常 · ${r.latencyMs}ms · 发现 ${r.discoveredModels ?: r.models.size} 个模型"
                                    } else {
                                        r?.message ?: r?.errorCode ?: "测试失败"
                                    }
                                } catch (e: Exception) {
                                    testOk = false
                                    testResult = (e as? ApiException)?.message ?: "测试失败"
                                }
                                busy = false
                            }
                        }
                        PikoPillButton("刷新", PillStyle.Outline, enabled = !busy) { refresh() }
                    } else {
                        PikoPillButton("刷新", PillStyle.Outline, enabled = !busy) { refresh() }
                        PikoPillButton("编辑", PillStyle.Outline, enabled = !busy) { onEdit(p) }
                        PikoPillButton("删除", PillStyle.Destructive, enabled = !busy) {
                            busy = true
                            scope.launch {
                                try {
                                    vm.apiClient()?.deleteProvider(p.id)
                                    onChanged()
                                } catch (e: Exception) {
                                    vm.toast((e as? ApiException)?.message ?: "删除失败")
                                }
                                busy = false
                            }
                        }
                    }
                }
            }
            testResult?.let {
                Spacer(Modifier.height(6.dp))
                Text(it, color = if (testOk) Piko.online else Piko.destructive, fontSize = 11.5.sp)
            }
        }
    }
}

/** Compact monochrome switch mirroring the settings toggle. */
@Composable
private fun EnableSwitch(checked: Boolean, enabled: Boolean = true, onToggle: (Boolean) -> Unit) {
    Surface(
        onClick = { if (enabled) onToggle(!checked) },
        shape = RoundedCornerShape(999.dp),
        color = if (checked) Piko.primary else Piko.border,
    ) {
        androidx.compose.foundation.layout.Box(
            Modifier
                .width(36.dp)
                .height(20.dp)
                .padding(2.dp),
        ) {
            androidx.compose.foundation.layout.Box(
                Modifier
                    .height(16.dp)
                    .width(16.dp)
                    .clip(CircleShape)
                    .align(if (checked) Alignment.CenterEnd else Alignment.CenterStart)
                    .background(if (checked) Piko.primaryForeground else Piko.card),
            )
        }
    }
}

/* ---------------- add / edit provider sheet ---------------- */

@Composable
private fun ProviderEditSheet(
    existing: ProviderRecordView?,
    existingIds: Set<String>,
    vm: PikoViewModel,
    onClose: () -> Unit,
    onSaved: () -> Unit,
) {
    var baseUrl by remember { mutableStateOf(existing?.baseUrl ?: "") }
    var api by remember { mutableStateOf(existing?.defaultApi ?: "openai-completions") }
    var apiKey by remember { mutableStateOf("") }
    var showAltApis by remember { mutableStateOf(isSecondaryProviderApi(existing?.defaultApi ?: "")) }
    var busy by remember { mutableStateOf(false) }
    var testResult by remember { mutableStateOf<String?>(null) }
    var testOk by remember { mutableStateOf(false) }
    var errorText by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    // id/label are auto-derived from the base URL — the user never types them.
    fun draftBody(): String = buildJsonObject {
        if (existing == null) {
            val (id, label) = deriveProviderIdentity(baseUrl, existingIds)
            put("id", id)
            put("label", label)
            put("enabled", true)
        }
        put("baseUrl", baseUrl.trim())
        put("defaultApi", api)
        if (apiKey.isNotBlank()) {
            put("auth", buildJsonObject {
                put("type", "api_key")
                put("apiKey", apiKey)
            })
        } else if (existing == null) {
            put("auth", buildJsonObject { put("type", "none") })
        }
        // Edit + blank key → `auth` omitted so the backend keeps the stored key.
    }.toString()

    fun testBody(): String = buildJsonObject {
        put("baseUrl", baseUrl.trim())
        put("defaultApi", api)
        put("auth", buildJsonObject {
            if (apiKey.isNotBlank()) {
                put("type", "api_key")
                put("apiKey", apiKey)
            } else {
                put("type", "none")
            }
        })
    }.toString()

    PikoBottomSheet(onDismissRequest = onClose) {
        Column(
            Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp),
        ) {
            Text(
                if (existing == null) "添加接口" else "编辑接口",
                color = Piko.foreground,
                fontSize = 16.sp,
                fontWeight = FontWeight.SemiBold,
            )
            Spacer(Modifier.height(12.dp))

            Text("接口格式", color = Piko.textMuted, fontSize = 11.5.sp)
            Spacer(Modifier.height(6.dp))
            SegmentedCapsule(
                options = PRIMARY_API_IDS.map { providerApiLabel(it) },
                selected = PRIMARY_API_IDS.indexOf(api),
                onSelect = { api = PRIMARY_API_IDS[it] },
            )
            Spacer(Modifier.height(6.dp))
            Row(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(8.dp))
                    .clickable { showAltApis = !showAltApis }
                    .padding(horizontal = 2.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("其他格式", color = Piko.textSecondary, fontSize = 12.sp)
                if (isSecondaryProviderApi(api)) {
                    Spacer(Modifier.width(6.dp))
                    MiniChip(providerApiLabel(api))
                }
                Spacer(Modifier.weight(1f))
                Icon(
                    if (showAltApis) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                    null,
                    tint = Piko.textMuted,
                    modifier = Modifier.size(16.dp),
                )
            }
            if (showAltApis) {
                Spacer(Modifier.height(4.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    SECONDARY_API_IDS.forEach { alt ->
                        val selected = api == alt
                        Surface(
                            onClick = { api = alt },
                            shape = RoundedCornerShape(999.dp),
                            color = if (selected) Piko.primary else Piko.chip,
                            border = androidx.compose.foundation.BorderStroke(1.dp, Piko.chipBorder),
                        ) {
                            Text(
                                providerApiLabel(alt),
                                color = if (selected) Piko.primaryForeground else Piko.foreground,
                                fontSize = 11.5.sp,
                                modifier = Modifier.padding(horizontal = 12.dp, vertical = 5.dp),
                            )
                        }
                    }
                }
            }
            Spacer(Modifier.height(12.dp))

            SheetField("Base URL", baseUrl, mono = true, placeholder = "https://api.openai.com/v1") { baseUrl = it }
            Spacer(Modifier.height(10.dp))

            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("API Key", color = Piko.textMuted, fontSize = 11.5.sp)
                Spacer(Modifier.weight(1f))
                Text("留空免鉴权", color = Piko.textMuted, fontSize = 11.sp)
            }
            Spacer(Modifier.height(6.dp))
            SheetField(
                null,
                apiKey,
                mono = true,
                secret = true,
                placeholder = if (existing?.auth?.hasCredential == true) "留空保持不变" else "输入 API Key",
            ) { apiKey = it }
            Spacer(Modifier.height(8.dp))

            errorText?.let {
                Text(it, color = Piko.destructive, fontSize = 11.5.sp)
                Spacer(Modifier.height(6.dp))
            }
            testResult?.let {
                Text(it, color = if (testOk) Piko.online else Piko.destructive, fontSize = 11.5.sp)
                Spacer(Modifier.height(6.dp))
            }

            Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                PikoPillButton(
                    if (busy) "处理中…" else "测试连接",
                    PillStyle.Outline,
                    enabled = !busy && baseUrl.isNotBlank(),
                ) {
                    busy = true
                    errorText = null
                    testResult = null
                    scope.launch {
                        try {
                            val client = vm.apiClient()
                                ?: throw ApiException("OFFLINE", "尚未连接服务器")
                            val r = if (existing != null && apiKey.isBlank()) {
                                client.testSavedProvider(existing.id)
                            } else {
                                client.testProviderDraft(testBody())
                            }
                            testOk = r.ok
                            testResult = if (r.ok) {
                                "连通正常 · ${r.latencyMs}ms · 发现 ${r.discoveredModels ?: r.models.size} 个模型"
                            } else r.message ?: r.errorCode ?: "测试失败"
                        } catch (e: Exception) {
                            testOk = false
                            testResult = (e as? ApiException)?.message ?: "测试失败"
                        }
                        busy = false
                    }
                }
                Spacer(Modifier.weight(1f))
                PikoPillButton(
                    "保存",
                    PillStyle.Primary,
                    enabled = !busy && baseUrl.isNotBlank(),
                ) {
                    busy = true
                    errorText = null
                    scope.launch {
                        try {
                            val client = vm.apiClient()
                                ?: throw ApiException("OFFLINE", "尚未连接服务器")
                            if (existing == null) {
                                client.createProvider(draftBody())
                            } else {
                                client.updateProvider(existing.id, draftBody())
                            }
                            onSaved()
                        } catch (e: Exception) {
                            errorText = (e as? ApiException)?.message ?: "保存失败"
                        }
                        busy = false
                    }
                }
            }
            Spacer(Modifier.height(24.dp))
        }
    }
}

@Composable
private fun SheetField(
    label: String?,
    value: String,
    mono: Boolean = false,
    secret: Boolean = false,
    placeholder: String = "",
    onChange: (String) -> Unit,
) {
    OutlinedTextField(
        value = value,
        onValueChange = onChange,
        label = if (label == null) null else ({ Text(label, fontSize = 11.5.sp) }),
        placeholder = { if (placeholder.isNotBlank()) Text(placeholder, fontSize = 12.sp) },
        singleLine = true,
        visualTransformation = if (secret) PasswordVisualTransformation() else androidx.compose.ui.text.input.VisualTransformation.None,
        shape = RoundedCornerShape(12.dp),
        textStyle = androidx.compose.ui.text.TextStyle(
            color = Piko.foreground,
            fontSize = 13.sp,
            fontFamily = if (mono) FontFamily.Monospace else FontFamily.Default,
        ),
        colors = OutlinedTextFieldDefaults.colors(
            focusedContainerColor = Piko.composer,
            unfocusedContainerColor = Piko.composer,
            focusedBorderColor = Piko.foreground.copy(alpha = 0.4f),
            unfocusedBorderColor = Piko.border,
        ),
        modifier = Modifier.fillMaxWidth(),
    )
}
