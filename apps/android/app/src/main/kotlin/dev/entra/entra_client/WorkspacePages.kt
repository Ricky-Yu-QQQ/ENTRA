package dev.entra.entra_client

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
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
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeParseException
import androidx.compose.ui.unit.dp
import java.text.NumberFormat
import java.util.Locale
import org.json.JSONArray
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
                    tasks.forEach { task -> DetailRow("任务 · " + task.text("title"), statusText(task.taskDisplayStatus())) { linkedTask = task.text("id") } }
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
                tasks.forEach { task -> DetailRow(task.text("title"), statusText(task.taskDisplayStatus())) { linkedTask = task.text("id") } }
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

internal val quotaProviders = listOf("codex-app-server", "grok-acp", "antigravity-acp")

internal data class UsageRow(
    val hostKey: String,
    val hostName: String,
    val day: String,
    val agentId: String,
    val conversationId: String,
    val providerId: String?,
    val inputTokens: Long,
    val cachedInputTokens: Long,
    val outputTokens: Long,
    val replies: Long,
    val cacheHitUnavailable: Boolean = false,
) {
    fun toJson() = json(
        "hostKey" to hostKey, "hostName" to hostName, "day" to day,
        "agentId" to agentId, "conversationId" to conversationId, "providerId" to providerId,
        "inputTokens" to inputTokens, "cachedInputTokens" to cachedInputTokens,
        "outputTokens" to outputTokens, "replies" to replies,
        "cacheHitUnavailable" to cacheHitUnavailable,
    )

    companion object {
        fun fromJson(row: JSONObject) = UsageRow(
            row.text("hostKey"), row.text("hostName"), row.text("day"),
            row.text("agentId"), row.text("conversationId"), row.string("providerId"),
            row.optLong("inputTokens"), row.optLong("cachedInputTokens"),
            row.optLong("outputTokens"), row.optLong("replies"),
            row.optBoolean("cacheHitUnavailable"),
        )

        fun fromApi(row: JSONObject, hostKey: String, hostName: String): UsageRow {
            val input = row.optLong("inputTokens")
            val cached = row.optLong("cachedInputTokens")
            val output = row.optLong("outputTokens")
            val idle = input == 0L && output == 0L && cached == 0L
            val unavailable = !idle && (
                row.optBoolean("cacheHitUnavailable") ||
                    !row.has("cachedInputTokens") || row.isNull("cachedInputTokens") ||
                    input < 0L || cached < 0L || cached > input
                )
            return UsageRow(
                hostKey, hostName, row.text("day"),
                row.text("agentId"), row.text("conversationId"), row.string("providerId"),
                input, cached, output, row.optLong("replies"), unavailable,
            )
        }
    }
}

internal data class UsageReport(
    val from: String,
    val until: String,
    val rows: List<UsageRow>,
    val includedHosts: List<String>,
    val unavailableHosts: List<String>,
    val updatedAtMs: Long,
) {
    fun toJson() = json(
        "from" to from, "until" to until,
        "rows" to JSONArray(rows.map(UsageRow::toJson)),
        "includedHosts" to JSONArray(includedHosts),
        "unavailableHosts" to JSONArray(unavailableHosts),
        "updatedAtMs" to updatedAtMs,
    )

    fun filterDays(days: Int): List<UsageRow> {
        val end = try { LocalDate.parse(until) } catch (_: DateTimeParseException) { return rows }
        val cutoff = end.minusDays(days.toLong()).toString()
        return rows.filter { it.day >= cutoff }
    }

    companion object {
        fun fromJson(obj: JSONObject): UsageReport? {
            val from = obj.string("from").orEmpty()
            val until = obj.string("until").orEmpty()
            if (until.isBlank()) return null
            return UsageReport(
                from, until,
                obj.objects("rows").map(UsageRow::fromJson),
                obj.strings("includedHosts"),
                obj.strings("unavailableHosts"),
                obj.optLong("updatedAtMs"),
            )
        }
    }
}

internal data class QuotaEntry(
    val quota: JSONObject,
    val updatedAtMs: Long,
    val stale: Boolean = false,
    val status: String = quota.text("status"),
) {
    fun toJson() = json("quota" to quota, "updatedAtMs" to updatedAtMs)

    companion object {
        fun fromJson(obj: JSONObject): QuotaEntry? {
            val quota = obj.optJSONObject("quota") ?: return null
            if (quota.text("status") != "ready") return null
            return QuotaEntry(quota, obj.optLong("updatedAtMs"), stale = false, status = "ready")
        }
    }
}

internal data class MobileTokenTotals(
    val input: Long,
    val cached: Long,
    val output: Long,
    val cacheHitUnavailable: Boolean = false,
) {
    val total get() = input + output
    val hitRate get() = if (!cacheHitUnavailable && input > 0) String.format(Locale.ROOT, "%.1f%%", cached * 100.0 / input) else "—"
}

internal fun mobileTokenTotals(rows: List<JSONObject>): MobileTokenTotals {
    var input = 0L
    var cached = 0L
    var output = 0L
    var unavailable = false
    for (row in rows) {
        val i = row.optLong("inputTokens")
        val c = row.optLong("cachedInputTokens")
        val o = row.optLong("outputTokens")
        val idle = i == 0L && o == 0L && c == 0L
        if (!idle && (row.optBoolean("cacheHitUnavailable") || i < 0L || c < 0L || c > i)) unavailable = true
        input += i
        cached += c
        output += o
    }
    return MobileTokenTotals(input, cached, output, unavailable)
}

internal fun aggregateUsageRows(rows: List<UsageRow>) = MobileTokenTotals(
    input = rows.sumOf(UsageRow::inputTokens),
    cached = rows.sumOf(UsageRow::cachedInputTokens),
    output = rows.sumOf(UsageRow::outputTokens),
    cacheHitUnavailable = rows.any(UsageRow::cacheHitUnavailable),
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

private val usageUpdatedFormat = DateTimeFormatter.ofPattern("M/d HH:mm")
private fun formatUpdatedAt(ms: Long): String =
    if (ms <= 0L) "" else Instant.ofEpochMilli(ms).atZone(ZoneId.systemDefault()).format(usageUpdatedFormat)

@Composable
private fun UsageCalendar(report: UsageReport) {
    val days = remember(report) {
        val grouped = report.rows.groupBy(UsageRow::day)
        usageCalendar(report.until, grouped.mapValues { aggregateUsageRows(it.value).total })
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
internal fun MobileUsage(model: Workbench, tab: String, changeTab: (String) -> Unit) {
    val root = model.rootWorkbench
    LaunchedEffect(root, tab, root.workspaceConnection) {
        if (tab == "tokens") root.ensureUsageLoaded() else root.ensureQuotasLoaded()
    }
    RecordList {
        CompactTabs(
            listOf(WorkbenchEntry("tokens", "Token 用量"), WorkbenchEntry("quotas", "账号额度")),
            tab, changeTab,
        )
        if (tab == "quotas") {
            RunnerQuotasSection(root)
        } else {
            TokenUsageSection(root)
        }
    }
}

@Composable
private fun TokenUsageSection(model: Workbench) {
    var days by rememberSaveable { mutableStateOf("30") }
    var dimension by rememberSaveable { mutableStateOf("agentId") }
    val report = model.usageReport
    val colors = MaterialTheme.colorScheme
    val hitColor = if (colors.surface.luminance() < .5f) Color(0xFF18C964) else Color(0xFF08763B)
    val number = remember { NumberFormat.getIntegerInstance() }
    CompactTabs(listOf("7", "30", "90", "365").map { WorkbenchEntry(it, "$it 天") }, days, { days = it })
    if (model.usageLoading && report == null) {
        LinearProgressIndicator(Modifier.fillMaxWidth())
    }
    model.usageError?.let { err ->
        RetryRow(err, "重试") { model.refreshUsage() }
    }
    if (report != null) {
        val rows = remember(report, days) { report.filterDays(days.toInt()) }
        val totals = remember(rows) { aggregateUsageRows(rows) }
        val scopeLine = buildList {
            if (report.includedHosts.isNotEmpty()) add("统计范围 · ${report.includedHosts.joinToString("、")}")
            if (report.unavailableHosts.isNotEmpty()) add("未计入（离线或读取失败）· ${report.unavailableHosts.joinToString("、")}")
            val updated = formatUpdatedAt(report.updatedAtMs)
            if (model.usageLoading) add("更新中…")
            else if (updated.isNotEmpty()) add("更新于 $updated")
        }.joinToString("\n")
        if (scopeLine.isNotEmpty()) {
            Text(scopeLine, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Box(Modifier.weight(1f)) { UsageMetric("$days 日总消耗", compactTokenCount(totals.total)) }
            Box(Modifier.weight(1f)) { UsageMetric("缓存命中率", totals.hitRate, hitColor) }
        }
        PhoneCard {
            Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp),
                horizontalArrangement = Arrangement.SpaceBetween) {
                TokenSplitItem("输入", compactTokenCount(totals.input), number.format(totals.input), Modifier.weight(1f))
                TokenSplitItem("缓存输入", compactTokenCount(totals.cached), number.format(totals.cached), Modifier.weight(1f))
                TokenSplitItem("输出", compactTokenCount(totals.output), number.format(totals.output), Modifier.weight(1f))
            }
        }
        if (rows.isEmpty()) EmptyState("这段时间还没有计量记录", "", R.drawable.kubai_activity)
        UsageCalendar(report)
        if (rows.isNotEmpty()) {
            val groups = remember(rows, dimension) {
                rows.groupBy { row ->
                    when (dimension) {
                        "agentId" -> "${row.hostKey}~${row.agentId}"
                        "conversationId" -> "${row.hostKey}~${row.conversationId}"
                        "providerId" -> row.providerId ?: ""
                        "host" -> row.hostKey
                        else -> row.day
                    }
                }.mapValues { (_, records) -> aggregateUsageRows(records) }
            }
            val hostMap = model.chatWorkbenches.associateBy(Workbench::hostKey)
            Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
                CompactTabs(
                    listOf(
                        WorkbenchEntry("agentId", "按助手"),
                        WorkbenchEntry("conversationId", "按会话"),
                        WorkbenchEntry("providerId", "按运行时"),
                        WorkbenchEntry("host", "按主机"),
                        WorkbenchEntry("day", "按日期"),
                    ),
                    dimension, { dimension = it },
                )
            }
            PhoneCard {
                val entries = if (dimension == "day") groups.entries.sortedByDescending { it.key }
                else groups.entries.sortedByDescending { it.value.total }
                for ((index, entry) in entries.withIndex()) {
                    if (index > 0) PanelDivider()
                    val label = when (dimension) {
                        "agentId" -> {
                            val hostKey = entry.key.substringBefore('~')
                            val rawId = entry.key.substringAfter('~')
                            val owner = hostMap[hostKey]
                            val name = owner?.bots?.find { it.id == rawId }?.name ?: rawId
                            if (hostMap.size > 1 && owner?.displayHost != null) "$name · ${owner.displayHost}" else name
                        }
                        "conversationId" -> {
                            val hostKey = entry.key.substringBefore('~')
                            val rawId = entry.key.substringAfter('~')
                            val owner = hostMap[hostKey]
                            owner?.threads?.find { it.id == rawId }?.title ?: rawId
                        }
                        "providerId" -> if (entry.key.isBlank()) "未记录运行时" else providerLabel(entry.key)
                        "host" -> hostMap[entry.key]?.displayHost ?: report.rows.find { it.hostKey == entry.key }?.hostName ?: entry.key
                        else -> entry.key
                    }
                    val detail = "输入 ${compactTokenCount(entry.value.input)} · 缓存 ${compactTokenCount(entry.value.cached)} · 输出 ${compactTokenCount(entry.value.output)}"
                    PhoneRow(label, detail = detail, value = "${compactTokenCount(entry.value.total)} · ${entry.value.hitRate}")
                }
            }
        }
    } else if (!model.usageLoading && model.usageError == null) {
        EmptyState("暂无用量记录", "", R.drawable.kubai_activity)
    }
}

@Composable
private fun TokenSplitItem(label: String, value: String, exact: String, modifier: Modifier) {
    val colors = MaterialTheme.colorScheme
    Column(modifier.semantics { contentDescription = "$label $exact Token" }, verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(label, style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant)
        Text(value, style = MaterialTheme.typography.titleMedium.copy(fontFamily = LocalEntraMono.current,
            fontFeatureSettings = "tnum"))
    }
}

private val quotaPools = mapOf(
    "codex-app-server" to listOf("codex"),
    "grok-acp" to listOf("grok"),
    "antigravity-acp" to listOf("gemini", "claude_gpt"),
)
private val quotaNames = mapOf(
    "codex" to "Codex",
    "grok" to "Grok",
    "gemini" to "Gemini",
    "claude_gpt" to "Claude / GPT",
)

@Composable
private fun RunnerQuotasSection(model: Workbench) {
    val colors = MaterialTheme.colorScheme
    val tz = remember { java.util.TimeZone.getDefault().id }
    Text(
        "显示每台设备当前账号的剩余额度。同一账号的多个助手和设备共享额度。重置时间按当前设备本地时区（$tz）显示。",
        style = MaterialTheme.typography.bodySmall,
        color = colors.onSurfaceVariant,
    )
    for (owner in model.chatWorkbenches) {
        val hostName = owner.displayHost ?: "当前主机"
        val hasCached = quotaProviders.any { model.quotaEntry(owner.hostKey, it)?.quota?.text("status") == "ready" }
        PhoneSection(hostName) {
            if (!owner.connected && !hasCached) {
                PhoneRow("设备离线", detail = "重新连接后读取额度")
            } else {
                quotaProviders.forEachIndexed { idx, provider ->
                    if (idx > 0) PanelDivider()
                    val entry = model.quotaEntry(owner.hostKey, provider)
                    val refreshing = model.isQuotaRefreshing(owner.hostKey, provider)
                    QuotaProviderRow(provider, entry, owner.connected, refreshing)
                }
            }
        }
    }
}

@Composable
private fun QuotaProviderRow(provider: String, entry: QuotaEntry?, online: Boolean, refreshing: Boolean) {
    val colors = MaterialTheme.colorScheme
    val pools = quotaPools[provider].orEmpty()
    val grouped = provider == "antigravity-acp"
    val title = if (grouped) "Antigravity" else quotaNames[pools.firstOrNull()] ?: provider
    val statusText = when {
        entry == null -> if (online) "读取中…" else "设备离线"
        entry.status == "ready" -> null
        entry.status == "auth_required" -> "需要登录"
        entry.status == "unavailable" -> "运行时不可用"
        entry.status == "unsupported_daemon" -> "请更新守护进程以查看账号额度"
        entry.status == "unsupported" -> "当前版本或套餐未提供额度"
        else -> "读取失败，请刷新重试"
    }
    Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            RuntimeBadge(provider)
            Column(Modifier.weight(1f)) {
                Text(title, style = MaterialTheme.typography.titleSmall)
                val account = entry?.quota?.string("account")
                val meta = when {
                    entry?.status != "ready" -> null
                    entry.stale -> "刷新失败 · 缓存 ${formatUpdatedAt(entry.updatedAtMs)}"
                    !online -> "缓存 ${formatUpdatedAt(entry.updatedAtMs)}"
                    refreshing -> "更新中 · ${formatUpdatedAt(entry.updatedAtMs)}"
                    else -> listOfNotNull(account ?: if (!grouped) "当前账号" else null, "更新于 ${formatUpdatedAt(entry.updatedAtMs)}").joinToString(" · ")
                }
                if (meta != null) Text(meta, style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant)
            }
            if (refreshing && entry == null) CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 1.5.dp)
        }
        if (statusText != null) {
            Text(statusText, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
        } else {
            val windows = entry?.quota?.objects("windows").orEmpty()
            for (pool in pools) {
                if (grouped) Text(quotaNames[pool] ?: pool, style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant)
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    for ((minutes, label) in listOf(300 to "5 小时", 10080 to "每周")) {
                        val window = windows.find { it.text("pool") == pool && it.optInt("minutes") == minutes }
                        QuotaWindowCell(label, window, Modifier.weight(1f))
                    }
                }
            }
        }
    }
}

@Composable
private fun QuotaWindowCell(label: String, window: JSONObject?, modifier: Modifier) {
    val colors = MaterialTheme.colorScheme
    Column(modifier, verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(label, style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant)
        if (window == null) {
            Text("未提供", style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
        } else {
            val percent = window.optDouble("remainingPercent", 0.0).coerceIn(0.0, 100.0)
            val low = percent <= 20.0
            val formatted = String.format(Locale.ROOT, "%.1f", percent).trimEnd('0').trimEnd('.') + "%"
            Text(formatted, style = MaterialTheme.typography.titleMedium.copy(fontFamily = LocalEntraMono.current,
                fontFeatureSettings = "tnum"), color = if (low) colors.error else colors.onSurface)
            Box(Modifier.fillMaxWidth().height(5.dp).background(colors.outlineVariant, CircleShape)) {
                Box(Modifier.fillMaxWidth((percent / 100.0).toFloat()).fillMaxHeight()
                    .background(if (low) colors.error else colors.primary, CircleShape))
            }
            window.string("resetsAt")?.let { iso ->
                val formattedReset = remember(iso) {
                    runCatching { Instant.parse(iso).atZone(ZoneId.systemDefault()).format(usageUpdatedFormat) }.getOrNull()
                }
                if (formattedReset != null) {
                    Text("$formattedReset 重置", style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant)
                }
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
