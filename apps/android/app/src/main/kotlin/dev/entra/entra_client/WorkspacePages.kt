package dev.entra.entra_client

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.Alignment
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import java.time.LocalDate
import java.time.format.DateTimeParseException
import androidx.compose.ui.unit.dp
import java.text.NumberFormat
import java.util.Locale
import org.json.JSONObject

@Composable
internal fun OutcomesPage(model: Workbench, bot: Bot? = null, recordId: String? = null,
    back: () -> Unit, openChat: (Workbench, String, String?) -> Unit) {
    val resources = planningResources(model, bot, "api/outcomes")
    val records = resources.flatMap { (owner, resource) -> resource.data?.objects("outcomes").orEmpty().map { owner to it } }
        .sortedByDescending { (_, goal) -> goal.text("updatedAt") }
    val creator = if (bot == null) model.creationWorkbench else model
    var selected by rememberSaveable(recordId) { mutableStateOf(recordId) }
    var selectedHost by rememberSaveable(recordId) { mutableStateOf(if (bot == null) null else model.hostKey) }
    var editing by rememberSaveable { mutableStateOf(false) }
    val entry = records.find { (owner, goal) -> owner.hostKey == selectedHost && goal.text("id") == selected }
    val labels = mapOf("active" to "进行中", "blocked" to "受阻", "completed" to "已达成", "paused" to "暂停")
    val summary = planningSummary(records.map { labels[it.second.text("status")].orEmpty() })
    PlanningPage("目标 (${records.size})", bot, summary, back, creator.connected, { selected = "new" }) {
        resources.forEach { (_, resource) -> ResourceFeedback(resource) }
        if (resources.all { !it.second.loading } && records.isEmpty()) EmptyState("暂无目标", "")
        if (records.isNotEmpty()) PhoneCard {
            records.forEach { (owner, goal) ->
                val active = selectedHost == owner.hostKey && selected == goal.text("id")
                PlanningRow(owner, goal, labels[goal.text("status")].orEmpty(), active) {
                    selectedHost = owner.hostKey
                    selected = if (active) null else goal.text("id")
                }
            }
        }
        if (entry != null) {
            val (owner, goal) = entry
            val id = goal.text("id")
            val tasks = rememberResource(owner, "api/tasks").data?.objects("tasks").orEmpty()
                .filter { it.string("outcomeId") == id || it.text("id") in goal.strings("taskIds") }
            val rules = rememberResource(owner, "api/routines").data?.objects("routines").orEmpty()
                .filter { it.string("outcomeId") == id || it.text("id") in goal.strings("routineIds") }
            var linkedTask by remember(owner, id) { mutableStateOf<String?>(null) }
            var linkedRule by remember(owner, id) { mutableStateOf<String?>(null) }
            PhoneCard {
                Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text("目标详情", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    Text(goal.text("title"), style = MaterialTheme.typography.titleLarge)
                    Text("达成条件", style = MaterialTheme.typography.titleMedium)
                    Text(goal.strings("needs").joinToString("\n").ifBlank { goal.text("aim") }, style = MaterialTheme.typography.bodyMedium)
                    if (tasks.isNotEmpty() || rules.isNotEmpty()) Text("关联工作", style = MaterialTheme.typography.titleMedium)
                    tasks.forEach { task -> DetailRow("任务 · " + task.text("title"), statusText(task.text("status"))) { linkedTask = task.text("id") } }
                    rules.forEach { rule -> DetailRow("自动化 · " + rule.text("title"), scheduleLabel(rule)) { linkedRule = rule.text("id") } }
                    if (goal.strings("results").isNotEmpty()) {
                        Text("已记录成果", style = MaterialTheme.typography.titleMedium)
                        goal.strings("results").forEach { Text(it, style = MaterialTheme.typography.bodyMedium) }
                    }
                    OutlinedButton({ editing = true }, colors = neutralOutlineColors()) {
                        MobileIcon(R.drawable.ic_edit_goal, 16.dp)
                        Spacer(Modifier.width(6.dp))
                        Text("编辑目标")
                    }
                }
            }
            val open = { target: String, message: String? -> openChat(owner, target, message) }
            tasks.find { it.text("id") == linkedTask }?.let { task ->
                TaskSheet(owner, task, { linkedTask = null }, open)
            }
            rules.find { it.text("id") == linkedRule }?.let { rule ->
                RoutineSheet(owner, bot, rule, open) { linkedRule = null }
            }
        }
    }
    if (selected == "new" || editing && entry != null) {
        val (owner, goal) = entry ?: (creator to null)
        OutcomeSheet(owner, bot, goal, { target, messageId -> openChat(owner, target, messageId) }) {
            editing = false
            if (selected == "new") selected = null
        }
    }
}

@Composable
private fun OutcomeSheet(model: Workbench, bot: Bot?, goal: JSONObject?, openChat: (String, String?) -> Unit, close: () -> Unit) {
    val id = goal?.text("id")
    var title by rememberSaveable(id) { mutableStateOf(goal?.text("title").orEmpty()) }
    var aim by rememberSaveable(id) { mutableStateOf(goal?.text("aim").orEmpty()) }
    var needs by rememberSaveable(id) { mutableStateOf(goal?.strings("needs")?.joinToString("\n").orEmpty()) }
    var results by rememberSaveable(id) { mutableStateOf(goal?.strings("results")?.joinToString("\n").orEmpty()) }
    var status by rememberSaveable(id) { mutableStateOf(goal?.text("status") ?: "active") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var linkedTask by rememberSaveable(id) { mutableStateOf<String?>(null) }
    var linkedRule by rememberSaveable(id) { mutableStateOf<String?>(null) }
    val tasks = rememberResource(model, id?.let { "api/tasks" }).data?.objects("tasks").orEmpty()
        .filter { it.string("outcomeId") == id || it.text("id") in goal?.strings("taskIds").orEmpty() }
    val routines = rememberResource(model, id?.let { "api/routines" }).data?.objects("routines").orEmpty()
        .filter { it.string("outcomeId") == id || it.text("id") in goal?.strings("routineIds").orEmpty() }
    tasks.find { it.text("id") == linkedTask }?.let { task ->
        TaskSheet(model, task, { linkedTask = null }, openChat)
        return
    }
    routines.find { it.text("id") == linkedRule }?.let { routine ->
        RoutineSheet(model, bot, routine, openChat) { linkedRule = null }
        return
    }
    Sheet(if (id == null) "新建目标" else "编辑目标", { if (!busy) close() }) {
        OutlinedTextField(title, { title = it }, Modifier.fillMaxWidth(), label = { Text("名称") }, singleLine = true)
        OutlinedTextField(aim, { aim = it }, Modifier.fillMaxWidth(), label = { Text("目标说明") })
        OutlinedTextField(needs, { needs = it }, Modifier.fillMaxWidth(), label = { Text("达成条件，每行一项") })
        OutlinedTextField(results, { results = it }, Modifier.fillMaxWidth(), label = { Text("已记录成果，每行一项") })
        if (id != null) {
            Choice("状态", listOf("active" to "进行中", "blocked" to "受阻", "completed" to "已完成", "paused" to "暂停"),
                status) { status = it }
            if (tasks.isNotEmpty() || routines.isNotEmpty()) {
                Text("关联工作", style = MaterialTheme.typography.titleMedium)
                tasks.forEach { task -> DetailRow(task.text("title"), statusText(task.text("status"))) { linkedTask = task.text("id") } }
                routines.forEach { rule -> DetailRow(rule.text("title"), "自动化") { linkedRule = rule.text("id") } }
            }
        }
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        Button({
            busy = true
            error = null
            val body = json("title" to title.trim(), "aim" to aim.trim(),
                "needs" to org.json.JSONArray(needs.lineSequence().map(String::trim).filter(String::isNotEmpty).toList()),
                "results" to org.json.JSONArray(results.lineSequence().map(String::trim).filter(String::isNotEmpty).toList()))
            if (id != null) body.put("status", status)
            else bot?.let { body.put("agentId", it.id) }
            model.mutate(if (id == null) "api/outcomes" else "api/outcomes/$id", body,
                if (id == null) "POST" else "PATCH", done = { busy = false }, onError = { error = it }) { close() }
        }, enabled = !busy && title.isNotBlank() && aim.isNotBlank(), colors = inverseButtonColors()) { Text("保存") }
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

internal fun usageCalendar(until: String, totals: Map<String, Long>): List<Long> {
    val end = try { LocalDate.parse(until) } catch (_: DateTimeParseException) { return emptyList() }
    return List(365) { totals[end.minusDays(365L - it).toString()] ?: 0L }
}

internal fun usageLevel(count: Long, peak: Long): Int =
    if (count <= 0L) 0 else kotlin.math.ceil(4.0 * count / peak.coerceAtLeast(1L)).toInt().coerceIn(1, 4)

@Composable
private fun UsageCalendar(report: JSONObject) {
    val days = remember(report) {
        val grouped = report.objects("usage").groupBy { it.text("day") }
        usageCalendar(report.text("until"), grouped.mapValues { mobileTokenTotals(it.value).total })
    }
    if (days.isEmpty()) return
    val peak = days.max()
    val active = days.count { it > 0 }
    val green = Color(0xFF18C964)
    val levels = listOf(MaterialTheme.colorScheme.outlineVariant, green.copy(alpha = .25f),
        green.copy(alpha = .5f), green.copy(alpha = .75f), green)
    val colors = MaterialTheme.colorScheme
    PhoneCard {
        Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("过去一年用量 · $active 天有记录", style = MaterialTheme.typography.labelMedium)
            Canvas(Modifier.fillMaxWidth().aspectRatio(53f / 7f).semantics {
                contentDescription = "按 UTC 日期统计，过去一年有 $active 天使用，单日最高 $peak Token"
            }) {
                val step = size.width / 53
                val cell = Size(step * .82f, step * .82f)
                days.forEachIndexed { index, count ->
                    drawRoundRect(levels[usageLevel(count, peak)], Offset(index / 7 * step, index % 7 * step),
                        cell, CornerRadius(2.dp.toPx()))
                }
            }
            Row(Modifier.align(Alignment.End), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                Text("少", style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant)
                levels.forEach { Box(Modifier.size(10.dp).background(it, RoundedCornerShape(2.dp))) }
                Text("多", style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant)
            }
        }
    }
}

@Composable
internal fun MobileUsage(model: Workbench) {
    var days by rememberSaveable { mutableStateOf("30") }
    var dimension by rememberSaveable { mutableStateOf("agentId") }
    val year = rememberResource(model, "api/usage", query = mapOf("days" to "365"))
    val data = if (days == "365") year else rememberResource(model, "api/usage", query = mapOf("days" to days))
    val hitColor = if (MaterialTheme.colorScheme.surface.luminance() < .5f) Color(0xFF18C964) else Color(0xFF08763B)
    val rows = data.data?.objects("usage").orEmpty()
    val totals = mobileTokenTotals(rows)
    val groups = rows.groupBy { it.text(dimension) }.mapValues { (_, records) -> mobileTokenTotals(records) }
    val number = remember { NumberFormat.getIntegerInstance() }
    val owner = model.creationWorkbench
    RecordList {
        CompactTabs(listOf("7", "30", "90", "365").map { WorkbenchEntry(it, "$it 天") }, days, { days = it })
        ResourceFeedback(data.copy(retry = {
            data.retry()
            if (data !== year && year.error != null) year.retry()
        }))
        if (data.data != null && rows.isEmpty()) EmptyState("暂无用量记录", "", R.drawable.kubai_activity)
        if (data.data != null) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Box(Modifier.weight(1f)) { UsageMetric("$days 日总消耗", compactTokenCount(totals.total)) }
                Box(Modifier.weight(1f)) { UsageMetric("缓存命中率", totals.hitRate, hitColor) }
            }
            if (year !== data && data.error == null) ResourceFeedback(year)
            year.data?.let { UsageCalendar(it) }
            if (rows.isNotEmpty()) {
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
private fun UsageMetric(label: String, value: String, color: Color = MaterialTheme.colorScheme.onSurface) {
    PhoneCard {
        Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(label, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Text(value, color = color, style = MaterialTheme.typography.titleLarge.copy(fontFamily = LocalEntraMono.current,
                fontFeatureSettings = "tnum"))
        }
    }
}
