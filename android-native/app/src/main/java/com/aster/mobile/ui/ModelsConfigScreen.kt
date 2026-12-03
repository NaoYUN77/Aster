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
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.CloudDone
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Route
import androidx.compose.material.icons.outlined.Storage
import androidx.compose.material3.Checkbox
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
import com.aster.mobile.net.ConfiguredModel
import com.aster.mobile.net.ModelRoutingConfig
import com.aster.mobile.net.ModelRoutingResponse
import com.aster.mobile.net.ProviderModelRef
import com.aster.mobile.net.ProviderPreset
import com.aster.mobile.net.ProviderRecordView
import com.aster.mobile.state.PikoViewModel
import com.aster.mobile.ui.theme.Piko
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

private val API_CHOICES = listOf(
    "openai-completions" to "Completions",
    "openai-responses" to "Responses",
    "anthropic-messages" to "Anthropic",
    "google-generative-ai" to "Gemini",
)

private val ROLE_ROWS = listOf(
    Triple("chat", "主对话", "日常回复默认使用的主模型"),
    Triple("subagent", "子代理", "并行子任务与工具执行"),
    Triple("dreaming", "夜间整理", "空闲期记忆梳理与提炼"),
    Triple("compaction", "上下文压缩", "长对话自动摘要压缩"),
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
    var presets by remember { mutableStateOf<List<ProviderPreset>>(emptyList()) }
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
            runCatching { presets = api.listProviderPresets().presets }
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

    if (showAdd) {
        ProviderEditSheet(
            presets = presets,
            existing = null,
            vm = vm,
            onClose = { showAdd = false },
            onSaved = { showAdd = false; refreshTick++ },
        )
    }
    editor?.let {
        ProviderEditSheet(
            presets = presets,
            existing = it,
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
    PanelCard(icon = Icons.Outlined.Route, title = "角色模型动态分配") {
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
                    Column(Modifier.weight(1f)) {
                        Text(label, color = Piko.foreground, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                        Text(hint, color = Piko.textMuted, fontSize = 11.sp)
                    }
                    Spacer(Modifier.width(10.dp))
                    Column(horizontalAlignment = Alignment.End) {
                        if (role == "chat" || ref != null) {
                            Text(
                                resolved?.let { "${it.provider}/${it.modelId}" }
                                    ?: ref?.let { "${it.provider}/${it.modelId}" }
                                    ?: "未配置",
                                color = Piko.foreground,
                                fontSize = 12.sp,
                                fontFamily = FontFamily.Monospace,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        } else {
                            Text(
                                "继承主对话" + (resolved?.let { " · ${it.modelId}" } ?: ""),
                                color = Piko.textSecondary,
                                fontSize = 12.sp,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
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
        title = "模型接口厂商",
        right = {
            PikoPillButton("+ 添加厂商", PillStyle.Outline, onClick = onAdd)
        },
    ) {
        if (providers.isEmpty()) {
            Text("暂无厂商配置", color = Piko.textMuted, fontSize = 12.5.sp)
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
    var expanded by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var testResult by remember { mutableStateOf<String?>(null) }
    var testOk by remember { mutableStateOf(true) }
    val scope = rememberCoroutineScope()
    val readonly = p.source == "env"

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
                        Spacer(Modifier.width(6.dp))
                        MiniChip(if (readonly) "环境变量(只读)" else "自定义")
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
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                MiniChip(API_CHOICES.firstOrNull { it.first == p.defaultApi }?.second ?: p.defaultApi)
                MiniChip("模型 ${p.models.size}")
            }
            testResult?.let {
                Spacer(Modifier.height(6.dp))
                Text(it, color = if (testOk) Piko.online else Piko.destructive, fontSize = 11.5.sp)
            }
            Spacer(Modifier.height(8.dp))
            Row(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                PikoPillButton(if (busy) "…" else "测试连通", PillStyle.Outline, enabled = !busy) {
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
                PikoPillButton("刷新模型", PillStyle.Outline, enabled = !busy) {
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
                if (!readonly) {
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
                Spacer(Modifier.weight(1f))
                Icon(
                    if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                    null,
                    tint = Piko.textMuted,
                    modifier = Modifier
                        .size(20.dp)
                        .clip(CircleShape)
                        .clickable { expanded = !expanded },
                )
            }
            if (expanded) {
                Spacer(Modifier.height(8.dp))
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    if (p.models.isEmpty()) {
                        Text("暂无模型 — 点「刷新模型」从接口目录拉取", color = Piko.textMuted, fontSize = 11.5.sp)
                    }
                    p.models.forEach { m ->
                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                m.id,
                                color = Piko.textSecondary,
                                fontSize = 11.5.sp,
                                fontFamily = FontFamily.Monospace,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                            if (m.contextWindow > 0) {
                                Text(
                                    "${m.contextWindow / 1000}k",
                                    color = Piko.textMuted,
                                    fontSize = 10.5.sp,
                                    fontFamily = FontFamily.Monospace,
                                )
                            }
                        }
                    }
                }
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
    presets: List<ProviderPreset>,
    existing: ProviderRecordView?,
    vm: PikoViewModel,
    onClose: () -> Unit,
    onSaved: () -> Unit,
) {
    var id by remember { mutableStateOf(existing?.id ?: "") }
    var label by remember { mutableStateOf(existing?.label ?: "") }
    var baseUrl by remember { mutableStateOf(existing?.baseUrl ?: "") }
    var api by remember { mutableStateOf(existing?.defaultApi ?: "openai-completions") }
    var apiKey by remember { mutableStateOf("") }
    var noAuth by remember { mutableStateOf(existing?.auth?.type == "none") }
    var busy by remember { mutableStateOf(false) }
    var testResult by remember { mutableStateOf<String?>(null) }
    var testOk by remember { mutableStateOf(false) }
    var discovered by remember { mutableStateOf<List<ConfiguredModel>>(emptyList()) }
    var errorText by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    fun applyPreset(preset: ProviderPreset) {
        if (existing == null) {
            if (id.isBlank() || presets.any { it.presetId == id }) {
                id = preset.presetId.replace(Regex("[^a-z0-9-]"), "-").take(24)
            }
        }
        if (label.isBlank()) label = preset.label
        if (preset.defaultBaseUrl.isNotBlank()) baseUrl = preset.defaultBaseUrl
        api = preset.defaultApi
        noAuth = preset.defaultAuthType == "none"
    }

    fun draftBody(includeId: Boolean): String = buildJsonObject {
        if (includeId) put("id", id.trim())
        if (label.isNotBlank()) put("label", label.trim())
        put("baseUrl", baseUrl.trim())
        put("defaultApi", api)
        put("auth", buildJsonObject {
            if (noAuth) {
                put("type", "none")
            } else if (apiKey.isNotBlank()) {
                put("type", "api_key")
                put("apiKey", apiKey)
            } else if (existing == null) {
                put("type", "api_key")
                put("apiKey", "")
            }
        })
        if (existing == null) put("enabled", true)
    }.toString()

    fun testBody(): String = buildJsonObject {
        put("baseUrl", baseUrl.trim())
        put("defaultApi", api)
        put("auth", buildJsonObject {
            if (noAuth) {
                put("type", "none")
            } else {
                put("type", "api_key")
                put("apiKey", apiKey)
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
                if (existing == null) "添加厂商" else "编辑厂商 · ${existing.label.ifBlank { existing.id }}",
                color = Piko.foreground,
                fontSize = 16.sp,
                fontWeight = FontWeight.SemiBold,
            )
            Spacer(Modifier.height(12.dp))

            if (existing == null && presets.isNotEmpty()) {
                Text("从预设开始", color = Piko.textMuted, fontSize = 11.5.sp)
                Spacer(Modifier.height(6.dp))
                Row(
                    Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    presets.forEach { preset ->
                        Surface(
                            onClick = { applyPreset(preset) },
                            shape = RoundedCornerShape(999.dp),
                            color = Piko.chip,
                            border = androidx.compose.foundation.BorderStroke(1.dp, Piko.chipBorder),
                        ) {
                            Text(
                                preset.label,
                                color = Piko.foreground,
                                fontSize = 11.5.sp,
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
                            )
                        }
                    }
                }
                Spacer(Modifier.height(10.dp))
            }

            if (existing == null) {
                SheetField("厂商 ID（小写字母/数字/-）", id) { id = it }
                Spacer(Modifier.height(8.dp))
            }
            SheetField("名称", label) { label = it }
            Spacer(Modifier.height(8.dp))
            SheetField("Base URL", baseUrl, mono = true, placeholder = "https://api.example.com/v1") { baseUrl = it }
            Spacer(Modifier.height(10.dp))

            Text("协议类型", color = Piko.textMuted, fontSize = 11.5.sp)
            Spacer(Modifier.height(6.dp))
            SegmentedCapsule(
                options = API_CHOICES.map { it.second },
                selected = API_CHOICES.indexOfFirst { it.first == api }.coerceAtLeast(0),
                onSelect = { api = API_CHOICES[it].first },
            )
            Spacer(Modifier.height(10.dp))

            Row(verticalAlignment = Alignment.CenterVertically) {
                Checkbox(checked = noAuth, onCheckedChange = { noAuth = it })
                Text("无需鉴权（本地/内网中转）", color = Piko.textSecondary, fontSize = 12.sp)
            }
            if (!noAuth) {
                SheetField(
                    "API Key" + (if (existing != null) "（留空保持不变）" else ""),
                    apiKey,
                    mono = true,
                    secret = true,
                    placeholder = existing?.auth?.hint ?: "sk-…",
                ) { apiKey = it }
            }
            Spacer(Modifier.height(8.dp))

            errorText?.let {
                Text(it, color = Piko.destructive, fontSize = 11.5.sp)
                Spacer(Modifier.height(6.dp))
            }
            testResult?.let {
                Text(it, color = if (testOk) Piko.online else Piko.destructive, fontSize = 11.5.sp)
                Spacer(Modifier.height(6.dp))
            }
            if (discovered.isNotEmpty()) {
                Column {
                    discovered.take(8).forEach { m ->
                        Text(
                            "· ${m.id}" + (if (m.contextWindow > 0) "  ${m.contextWindow / 1000}k" else ""),
                            color = Piko.textSecondary,
                            fontSize = 11.sp,
                            fontFamily = FontFamily.Monospace,
                        )
                    }
                }
                Spacer(Modifier.height(6.dp))
            }

            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                PikoPillButton(
                    if (busy) "处理中…" else "测试连通并发现模型",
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
                            val r = if (existing != null && apiKey.isBlank() && !noAuth) {
                                client.testSavedProvider(existing.id)
                            } else {
                                client.testProviderDraft(testBody())
                            }
                            testOk = r.ok
                            discovered = r.models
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
                PikoPillButton(
                    if (existing == null) "保存厂商" else "保存修改",
                    PillStyle.Primary,
                    enabled = !busy && baseUrl.isNotBlank() && (existing != null || id.isNotBlank()),
                ) {
                    busy = true
                    errorText = null
                    scope.launch {
                        try {
                            val client = vm.apiClient()
                                ?: throw ApiException("OFFLINE", "尚未连接服务器")
                            if (existing == null) {
                                client.createProvider(draftBody(includeId = true))
                            } else {
                                client.updateProvider(existing.id, draftBody(includeId = false))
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
    label: String,
    value: String,
    mono: Boolean = false,
    secret: Boolean = false,
    placeholder: String = "",
    onChange: (String) -> Unit,
) {
    OutlinedTextField(
        value = value,
        onValueChange = onChange,
        label = { Text(label, fontSize = 11.5.sp) },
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
