package dev.entra.entra_client

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import java.text.NumberFormat
import java.util.Locale
import org.json.JSONObject

@Composable
internal fun OutcomesPage(model: Workbench) {
    val data = rememberResource(model, "api/outcomes")
    val records = data.data?.objects("outcomes").orEmpty()
    var selected by rememberSaveable { mutableStateOf<String?>(null) }
    RecordList {
        Button({ selected = "new" }, enabled = model.connected) { Text("新建目标") }
        ResourceFeedback(data)
        if (data.data != null && records.isEmpty()) EmptyState("暂无目标", "")
        if (records.isNotEmpty()) Panel {
            for ((index, goal) in records.withIndex()) {
                if (index > 0) PanelDivider()
                DetailRow(goal.text("title"), goal.text("aim")) { selected = goal.text("id") }
            }
        }
    }
    val goal = records.find { it.text("id") == selected }
    if (selected == "new" || goal != null) OutcomeSheet(model, goal) { selected = null }
}

@Composable
private fun OutcomeSheet(model: Workbench, goal: JSONObject?, close: () -> Unit) {
    val id = goal?.text("id")
    var title by rememberSaveable(id) { mutableStateOf(goal?.text("title").orEmpty()) }
    var aim by rememberSaveable(id) { mutableStateOf(goal?.text("aim").orEmpty()) }
    var status by rememberSaveable(id) { mutableStateOf(goal?.text("status") ?: "active") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    Sheet(if (id == null) "新建目标" else "编辑目标", { if (!busy) close() }) {
        OutlinedTextField(title, { title = it }, Modifier.fillMaxWidth(), label = { Text("名称") }, singleLine = true)
        OutlinedTextField(aim, { aim = it }, Modifier.fillMaxWidth(), label = { Text("目标说明") })
        if (id != null) {
            Choice("状态", listOf("active" to "进行中", "blocked" to "受阻", "completed" to "已完成", "paused" to "暂停"),
                status) { status = it }
            for ((label, entries) in listOf("所需条件" to goal.strings("needs"), "已记录结果" to goal.strings("results"))) {
                if (entries.isNotEmpty()) {
                    Text(label, style = MaterialTheme.typography.labelLarge)
                    Text(entries.joinToString("\n"))
                }
            }
        }
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        Button({
            busy = true
            error = null
            val body = json("title" to title.trim(), "aim" to aim.trim())
            if (id != null) body.put("status", status)
            model.mutate(if (id == null) "api/outcomes" else "api/outcomes/$id", body,
                if (id == null) "POST" else "PATCH", done = { busy = false }, onError = { error = it }) { close() }
        }, enabled = !busy && title.isNotBlank() && aim.isNotBlank()) { Text("保存") }
    }
}

internal data class MobileTokenTotals(val input: Long, val cached: Long, val output: Long) {
    val total get() = input + output
    val hitRate get() = if (input > 0) String.format(Locale.ROOT, "%.1f%%", cached * 100.0 / input) else "—"
}

internal fun mobileTokenTotals(rows: List<JSONObject>) = MobileTokenTotals(
    rows.sumOf { it.optLong("inputTokens") }, rows.sumOf { it.optLong("cachedInputTokens") },
    rows.sumOf { it.optLong("outputTokens") },
)

internal fun compactTokenCount(count: Long): String = when {
    count >= 1_000_000_000 -> compactTokenUnit(count / 1_000_000_000.0, "B")
    count >= 1_000_000 -> compactTokenUnit(count / 1_000_000.0, "M")
    count >= 1_000 -> compactTokenUnit(count / 1_000.0, "K")
    else -> count.toString()
}

private fun compactTokenUnit(value: Double, unit: String) =
    String.format(Locale.ROOT, "%.2f", value).trimEnd('0').trimEnd('.') + unit

@Composable
internal fun MobileUsage(model: Workbench) {
    var days by rememberSaveable { mutableStateOf("30") }
    var dimension by rememberSaveable { mutableStateOf("agentId") }
    val data = rememberResource(model, "api/usage", query = mapOf("days" to days))
    val rows = data.data?.objects("usage").orEmpty()
    val totals = mobileTokenTotals(rows)
    val groups = rows.groupBy { it.text(dimension) }.mapValues { (_, records) -> mobileTokenTotals(records) }
    val number = remember { NumberFormat.getIntegerInstance() }
    val owner = model.creationWorkbench
    RecordList {
        CompactTabs(listOf("7", "30", "90").map { WorkbenchEntry(it, "$it 天") }, days, { days = it })
        ResourceFeedback(data)
        if (data.data != null && rows.isEmpty()) EmptyState("暂无用量记录", "")
        if (rows.isNotEmpty()) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Box(Modifier.weight(1f)) { UsageMetric("$days 日总消耗", compactTokenCount(totals.total)) }
                Box(Modifier.weight(1f)) { UsageMetric("缓存命中率", totals.hitRate) }
            }
            CompactTabs(listOf(WorkbenchEntry("agentId", "按助手"), WorkbenchEntry("conversationId", "按会话"),
                WorkbenchEntry("day", "按日期")), dimension, { dimension = it })
            PhoneCard {
                val entries = if (dimension == "day") groups.entries.sortedByDescending { it.key }
                else groups.entries.sortedByDescending { it.value.total }
                for ((index, entry) in entries.withIndex()) {
                    if (index > 0) PanelDivider()
                    val label = when (dimension) {
                        "agentId" -> owner.bots.find { it.id == entry.key }?.name
                        "conversationId" -> owner.threads.find { it.id == entry.key }?.title
                        else -> entry.key
                    }
                    PhoneRow(label ?: entry.key, value = "${compactTokenCount(entry.value.total)} · ${entry.value.hitRate}")
                }
            }
            PhoneSection("Token 明细") {
                PhoneRow("输入", value = number.format(totals.input))
                PanelDivider()
                PhoneRow("缓存输入", value = number.format(totals.cached))
                PanelDivider()
                PhoneRow("输出", value = number.format(totals.output))
            }
        }
    }
}

@Composable
private fun UsageMetric(label: String, value: String) {
    PhoneCard {
        Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(label, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(value, style = MaterialTheme.typography.titleLarge.copy(fontFamily = LocalEntraMono.current,
                fontFeatureSettings = "tnum"))
        }
    }
}
