package dev.entra.entra_client

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import java.text.NumberFormat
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

@Composable
internal fun MobileUsage(model: Workbench) {
    var days by rememberSaveable { mutableStateOf("30") }
    val data = rememberResource(model, "api/usage", query = mapOf("days" to days))
    val rows = data.data?.objects("usage").orEmpty()
    val grouped = rows.groupBy { it.text("day") }.toSortedMap(reverseOrder())
    val number = remember { NumberFormat.getIntegerInstance() }
    fun totals(items: List<JSONObject>, field: String) = number.format(items.sumOf { it.optLong(field) })
    RecordList {
        CompactTabs(listOf("7", "30", "90").map { WorkbenchEntry(it, "$it 天") }, days, { days = it })
        ResourceFeedback(data)
        if (data.data != null && rows.isEmpty()) EmptyState("暂无用量记录", "")
        if (rows.isNotEmpty()) {
            Panel {
                DetailRow("输入 Token", totals(rows, "inputTokens"))
                PanelDivider()
                DetailRow("缓存 Token", totals(rows, "cachedInputTokens"))
                PanelDivider()
                DetailRow("输出 Token", totals(rows, "outputTokens"))
            }
            Panel {
                for ((index, entry) in grouped.entries.withIndex()) {
                    if (index > 0) PanelDivider()
                    DetailRow(entry.key, "${totals(entry.value, "inputTokens")} 输入 · ${totals(entry.value, "outputTokens")} 输出")
                }
            }
        }
    }
}
