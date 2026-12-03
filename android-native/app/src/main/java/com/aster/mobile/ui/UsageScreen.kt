package com.aster.mobile.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.BarChart
import androidx.compose.material.icons.outlined.Bolt
import androidx.compose.material.icons.outlined.Dashboard
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.Memory
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Savings
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.aster.mobile.net.ApiException
import com.aster.mobile.net.UsageSummaryResponse
import com.aster.mobile.state.PikoViewModel
import com.aster.mobile.ui.theme.Piko
import kotlinx.coroutines.launch

private val RANGE_OPTIONS = listOf("1d" to "24小时", "7d" to "7天", "30d" to "30天")

/**
 * Native port of the web UsagePage — replaces the loopback WebView tab that
 * rendered as a black screen on device. Pure JSON REST + Compose, instant tab
 * switch, identical Radical Calm palette in both themes.
 */
@Composable
fun UsageScreen(vm: PikoViewModel, ui: PikoViewModel.UiState) {
    var range by rememberSaveable { mutableStateOf("1d") }
    var data by remember { mutableStateOf<UsageSummaryResponse?>(null) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<String?>(null) }
    var refreshTick by remember { mutableStateOf(0) }
    var editingBudget by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    LaunchedEffect(range, ui.baseUrl, refreshTick) {
        val api = vm.apiClient() ?: run {
            loading = false
            error = "尚未连接服务器"
            return@LaunchedEffect
        }
        loading = true
        error = null
        try {
            data = api.usageSummary(range)
        } catch (e: Exception) {
            error = (e as? ApiException)?.message ?: "用量数据加载失败"
        }
        loading = false
    }

    Column(Modifier.fillMaxSize().background(Piko.stage)) {
        ScreenHeader("用量") {
            SegmentedCapsule(
                options = RANGE_OPTIONS.map { it.second },
                selected = RANGE_OPTIONS.indexOfFirst { it.first == range }.coerceAtLeast(0),
                onSelect = { range = RANGE_OPTIONS[it].first },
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

        val summary = data
        when {
            loading && summary == null -> CenteredState(true, null, false, "") { refreshTick++ }
            error != null && summary == null ->
                CenteredState(false, error, false, "") { refreshTick++ }
            summary == null -> CenteredState(false, null, true, "连接后可用") { refreshTick++ }
            else -> Column(
                Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                ContextCard(summary)
                TotalsGrid(summary)
                TrendCard(summary)
                if (summary.byModel.isNotEmpty()) ByModelCard(summary)
                if (summary.bySource.isNotEmpty()) BySourceCard(summary)
                BudgetCard(
                    summary = summary,
                    editing = editingBudget,
                    onEdit = { editingBudget = it },
                    onSave = { input ->
                        val parsed = Format.parseBudgetInput(input)
                        if (parsed == Format.INVALID_BUDGET) {
                            vm.toast("预算格式不正确，支持 500k / 1.5M / 数字")
                        } else {
                            editingBudget = null
                            scope.launch {
                                runCatching {
                                    vm.apiClient()?.updateDailyTokenBudget(parsed)
                                    refreshTick++
                                }
                            }
                        }
                    },
                )
                if (summary.recentCalls.isNotEmpty()) RecentCallsCard(summary)
                Spacer(Modifier.height(20.dp))
            }
        }
    }
}

/* ---------------- context occupancy ---------------- */

@Composable
private fun ContextCard(summary: UsageSummaryResponse) {
    val ctx = summary.contextOccupancy
    PanelCard(icon = Icons.Outlined.Memory, title = "上下文窗口占用", badge = ctx.modelId) {
        val ratio = ctx.ratio
            ?: if (ctx.contextWindow != null && ctx.contextWindow > 0) {
                ctx.usedTokens.toDouble() / ctx.contextWindow
            } else null
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                Format.compactTokens(ctx.usedTokens),
                color = Piko.foreground,
                fontSize = 24.sp,
                fontWeight = FontWeight.SemiBold,
                fontFamily = FontFamily.Monospace,
            )
            Text(
                " / ${ctx.contextWindow?.let { Format.compactTokens(it) } ?: "—"}",
                color = Piko.textMuted,
                fontSize = 13.sp,
                fontFamily = FontFamily.Monospace,
            )
            Spacer(Modifier.weight(1f))
            Text(Format.percent(ratio), color = Piko.textSecondary, fontSize = 13.sp)
        }
        Spacer(Modifier.height(10.dp))
        ThinProgressBar(fraction = (ratio ?: 0.0).toFloat(), modifier = Modifier.fillMaxWidth())
        Spacer(Modifier.height(10.dp))
        Row {
            Text(
                "缓存读取 ${Format.compactTokens(ctx.cacheReadTokens)} · 输入 ${Format.compactTokens(ctx.inputTokens)} · 输出 ${Format.compactTokens(ctx.outputTokens)}",
                color = Piko.textMuted,
                fontSize = 11.5.sp,
            )
        }
    }
}

/* ---------------- totals 2x2 grid ---------------- */

@Composable
private fun TotalsGrid(summary: UsageSummaryResponse) {
    PanelCard(icon = Icons.Outlined.Dashboard, title = "总览", badge = when (summary.range) {
        "1d" -> "24 小时"
        "7d" -> "7 天"
        "30d" -> "30 天"
        else -> summary.range
    }) {
        val cells = listOf(
            "总 Tokens" to Format.compactTokens(summary.totals.totalTokens),
            "调用次数" to summary.totals.calls.toString(),
            "KV 缓存命中率" to Format.percent(summary.totals.cacheHitRate),
            "估算费用" to Format.usd(summary.totals.costUsd),
        )
        cells.chunked(2).forEach { rowCells ->
            Row(Modifier.fillMaxWidth()) {
                rowCells.forEach { (label, value) ->
                    Column(Modifier.weight(1f).padding(vertical = 6.dp)) {
                        Text(
                            value,
                            color = Piko.foreground,
                            fontSize = 20.sp,
                            fontWeight = FontWeight.SemiBold,
                            fontFamily = FontFamily.Monospace,
                        )
                        Text(label, color = Piko.textMuted, fontSize = 11.5.sp)
                    }
                }
                if (rowCells.size == 1) Spacer(Modifier.weight(1f))
            }
        }
    }
}

/* ---------------- trend bar chart ---------------- */

@Composable
private fun TrendCard(summary: UsageSummaryResponse) {
    PanelCard(icon = Icons.Outlined.BarChart, title = when (summary.range) {
        "1d" -> "分时用量"
        "7d" -> "每日用量"
        else -> "阶段用量"
    }) {
        val trend = summary.trend
        if (trend.isEmpty() || trend.all { it.totalTokens <= 0 }) {
            Box(
                Modifier.fillMaxWidth().height(120.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text("该时段暂无模型调用记录", color = Piko.textMuted, fontSize = 12.sp)
            }
        } else {
            val maxVal = trend.maxOf { it.totalTokens }.coerceAtLeast(1)
            val barColor = Piko.foreground
            val trackColor = Piko.shell
            val labelColor = Piko.textMuted
            Canvas(Modifier.fillMaxWidth().height(140.dp)) {
                val n = trend.size
                val gap = 4.dp.toPx()
                val barW = ((size.width - gap * (n - 1)) / n).coerceAtLeast(2.dp.toPx())
                val labelSpace = 16.dp.toPx()
                val usable = size.height - labelSpace
                trend.forEachIndexed { i, p ->
                    val h = if (maxVal > 0) (p.totalTokens.toFloat() / maxVal) * usable else 0f
                    val x = i * (barW + gap)
                    drawRoundRect(
                        color = if (p.totalTokens > 0) barColor else trackColor,
                        topLeft = Offset(x, usable - h),
                        size = Size(barW, if (p.totalTokens > 0) h.coerceAtLeast(2f) else 2f),
                        cornerRadius = CornerRadius(3.dp.toPx()),
                    )
                }
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                trend.forEachIndexed { i, p ->
                    if (trend.size <= 12 || i % 2 == 0) {
                        Text(
                            p.label.ifBlank { p.key.takeLast(5) },
                            color = labelColor,
                            fontSize = 9.sp,
                            maxLines = 1,
                        )
                    }
                }
            }
            Spacer(Modifier.height(4.dp))
            Text(
                "峰值 ${Format.compactTokens(maxVal)} tokens",
                color = Piko.textMuted,
                fontSize = 11.sp,
            )
        }
    }
}

/* ---------------- distributions ---------------- */

@Composable
private fun ByModelCard(summary: UsageSummaryResponse) {
    PanelCard(icon = Icons.Outlined.Bolt, title = "按模型分布") {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            summary.byModel.take(6).forEach { m ->
                Column {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            "${m.provider}/${m.modelId}",
                            color = Piko.foreground,
                            fontSize = 12.5.sp,
                            fontFamily = FontFamily.Monospace,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        Text(
                            "${Format.compactTokens(m.totalTokens)} · ${m.calls} 次 · ${Format.percent(m.share)}",
                            color = Piko.textMuted,
                            fontSize = 11.sp,
                        )
                    }
                    Spacer(Modifier.height(5.dp))
                    ThinProgressBar(m.share.toFloat(), Modifier.fillMaxWidth())
                }
            }
        }
    }
}

@Composable
private fun BySourceCard(summary: UsageSummaryResponse) {
    PanelCard(icon = Icons.Outlined.Bolt, title = "按来源分布") {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            summary.bySource.forEach { s ->
                Column {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            Format.sourceLabel(s.source),
                            color = Piko.foreground,
                            fontSize = 12.5.sp,
                            modifier = Modifier.weight(1f),
                        )
                        Text(
                            "${Format.compactTokens(s.totalTokens)} · ${s.calls} 次 · ${Format.percent(s.share)}",
                            color = Piko.textMuted,
                            fontSize = 11.sp,
                        )
                    }
                    Spacer(Modifier.height(5.dp))
                    ThinProgressBar(s.share.toFloat(), Modifier.fillMaxWidth())
                }
            }
        }
    }
}

/* ---------------- daily budget ---------------- */

@Composable
private fun BudgetCard(
    summary: UsageSummaryResponse,
    editing: String?,
    onEdit: (String?) -> Unit,
    onSave: (String) -> Unit,
) {
    PanelCard(icon = Icons.Outlined.Savings, title = "每日 Token 预算") {
        val budget = summary.budget.dailyTokenBudget
        if (editing != null) {
            var text by androidx.compose.runtime.remember(editing) {
                androidx.compose.runtime.mutableStateOf(editing)
            }
            androidx.compose.material3.OutlinedTextField(
                value = text,
                onValueChange = { text = it },
                placeholder = {
                    Text("如 500k、1.5M；留空清空预算", color = Piko.textMuted, fontSize = 12.sp)
                },
                singleLine = true,
                shape = RoundedCornerShape(12.dp),
                textStyle = androidx.compose.ui.text.TextStyle(
                    color = Piko.foreground, fontSize = 13.sp, fontFamily = FontFamily.Monospace,
                ),
                colors = androidx.compose.material3.OutlinedTextFieldDefaults.colors(
                    focusedContainerColor = Piko.composer,
                    unfocusedContainerColor = Piko.composer,
                    focusedBorderColor = Piko.foreground.copy(alpha = 0.4f),
                    unfocusedBorderColor = Piko.border,
                ),
                modifier = Modifier.fillMaxWidth(),
            )
            Spacer(Modifier.height(10.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                PikoPillButton("保存", PillStyle.Primary) { onSave(text) }
                PikoPillButton("清空预算", PillStyle.Outline) { onSave("") }
                PikoPillButton("取消", PillStyle.Ghost) { onEdit(null) }
            }
        } else {
            val today = summary.budget.todayTokens
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    Format.compactTokens(today),
                    color = Piko.foreground,
                    fontSize = 20.sp,
                    fontWeight = FontWeight.SemiBold,
                    fontFamily = FontFamily.Monospace,
                )
                Text(
                    if (budget != null) " / ${Format.compactTokens(budget)}" else " · 未设置预算",
                    color = Piko.textMuted,
                    fontSize = 13.sp,
                    fontFamily = FontFamily.Monospace,
                )
                Spacer(Modifier.weight(1f))
                PikoPillButton(if (budget != null) "修改" else "设置预算", PillStyle.Outline) {
                    onEdit(budget?.toString() ?: "")
                }
            }
            if (budget != null && budget > 0) {
                Spacer(Modifier.height(10.dp))
                ThinProgressBar(
                    (today.toDouble() / budget).toFloat(),
                    Modifier.fillMaxWidth(),
                )
                Spacer(Modifier.height(6.dp))
                Text(
                    "今日已用 ${Format.percent(today.toDouble() / budget)}",
                    color = Piko.textMuted,
                    fontSize = 11.sp,
                )
            }
        }
    }
}

/* ---------------- recent calls ---------------- */

@Composable
private fun RecentCallsCard(summary: UsageSummaryResponse) {
    PanelCard(icon = Icons.Outlined.History, title = "最近调用") {
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            summary.recentCalls.take(15).forEach { call ->
                Row(
                    Modifier.fillMaxWidth().padding(vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                "${call.provider}/${call.modelId}",
                                color = Piko.foreground,
                                fontSize = 12.sp,
                                fontFamily = FontFamily.Monospace,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f, fill = false),
                            )
                            Spacer(Modifier.width(6.dp))
                            MiniChip(Format.sourceLabel(call.source))
                        }
                        Text(
                            Format.epochShort(call.timestamp) +
                                (call.durationMs?.let { " · ${it}ms" } ?: ""),
                            color = Piko.textMuted,
                            fontSize = 10.5.sp,
                        )
                    }
                    Spacer(Modifier.width(8.dp))
                    Text(
                        Format.compactTokens(call.totalTokens),
                        color = Piko.textSecondary,
                        fontSize = 12.sp,
                        fontFamily = FontFamily.Monospace,
                    )
                }
            }
        }
    }
}
