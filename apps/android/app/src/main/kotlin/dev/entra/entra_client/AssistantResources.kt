package dev.entra.entra_client

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import org.json.JSONObject

@Composable
internal fun AssistantResourcePage(model: Workbench, bot: Bot, section: String, recordId: String? = null, back: () -> Unit, openChat: (Workbench, String, String?) -> Unit) {
    when (section) {
        "outcomes" -> OutcomesPage(model, bot, recordId, back, openChat)
        "tasks" -> AssistantTasks(model, bot, recordId, back) { target, messageId -> openChat(model, target, messageId) }
        "automations" -> RoutinesPage(model, bot, recordId, back, openChat)
        "memory" -> AssistantMemory(model, bot)
        "dream" -> MemoryConsolidation(model, bot)
        "skills" -> AssistantSkills(model, bot)
        "instructions" -> AssistantInstructions(model, bot)
    }
}

@Composable
internal fun RecordList(content: @Composable ColumnScope.() -> Unit) {
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp), content = content)
}

@Composable
internal fun PlanningPage(title: String, bot: Bot?, summary: String, back: () -> Unit, enabled: Boolean,
    create: () -> Unit, content: @Composable ColumnScope.() -> Unit) {
    val colors = MaterialTheme.colorScheme
    Column(Modifier.fillMaxSize().background(colors.surfaceContainerLow)) {
        Row(Modifier.fillMaxWidth().padding(12.dp, 8.dp), verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            HeaderButton("返回", R.drawable.kubai_arrow_left, back)
            Text(title, Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
            HeaderButton("新建" + title.substringBefore(" ("), create, enabled = enabled) {
                MobileIcon(R.drawable.kubai_plus, tint = if (enabled) colors.onSurface else colors.onSurfaceVariant)
            }
        }
        RecordList {
            if (bot != null || summary.isNotBlank()) Row(Modifier.padding(horizontal = 4.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (bot != null) BotAvatar(bot, 32.dp)
                Column {
                    if (bot != null) Text(bot.name, style = MaterialTheme.typography.labelLarge,
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                    if (summary.isNotBlank()) Text(summary, style = MaterialTheme.typography.labelSmall,
                        color = colors.onSurfaceVariant)
                }
            }
            content()
        }
    }
}

@Composable
internal fun PlanningRow(model: Workbench, item: JSONObject, state: String, selected: Boolean, preview: String? = null, click: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Row(Modifier.fillMaxWidth().padding(4.dp, 2.dp).clip(RoundedCornerShape(10.dp))
        .background(if (selected) colors.surfaceContainerHighest else Color.Transparent)
        .clickable(onClick = click).padding(10.dp, 12.dp), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        when (item.taskDisplayStatus()) {
            "active" -> Unit
            "RUNNING", "RETRYING" -> WorkbenchRunningRing(model.reduceMotion, Modifier.size(12.dp))
            "COMPLETED", "completed" -> Box(Modifier.size(8.dp).background(Color(0xff18c964), CircleShape))
            else -> Box(Modifier.size(8.dp).background(colors.onSurfaceVariant, CircleShape))
        }
        Column(Modifier.weight(1f)) {
            Text(item.text("title"), maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.labelMedium)
            if (!preview.isNullOrBlank()) Text(preview, maxLines = 1, overflow = TextOverflow.Ellipsis,
                style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
        }
        if (item.text("status") == "active") {
            Text(state, Modifier.background(colors.primaryContainer, CircleShape).padding(horizontal = 9.dp, vertical = 4.dp),
                style = MaterialTheme.typography.labelSmall, color = if (LocalDarkAppearance.current) Color(0xFF92C4FF) else Color(0xFF165CAA))
        } else Text(state, style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant)
        Box(Modifier.rotate(if (selected) 180f else 0f)) { MobileIcon(R.drawable.kubai_chevron_down, 16.dp, colors.onSurfaceVariant) }
    }
}

internal fun planningSummary(labels: List<String>) =
    labels.groupingBy { it }.eachCount().entries.joinToString(" · ") { (label, count) -> "$count $label" }

internal fun JSONObject.taskDisplayStatus(): String =
    if (optBoolean("reviewPending") && text("status") == "COMPLETED") "FOR_REVIEW" else text("status")

private fun taskLabel(task: JSONObject) = when (val status = task.taskDisplayStatus()) {
    "CREATED", "QUEUED" -> "待处理"
    "RUNNING", "RETRYING" -> "进行中"
    else -> statusText(status)
}

@Composable
private fun AssistantTasks(model: Workbench, bot: Bot, recordId: String?, back: () -> Unit, openChat: (String, String?) -> Unit) {
    var selected by rememberSaveable(recordId) { mutableStateOf(recordId) }
    var creating by rememberSaveable { mutableStateOf(false) }
    val tasks = rememberCachedResource(model, "planning-tasks-${bot.id}", "api/tasks", query = mapOf("agentId" to bot.id))
    val records = (tasks.data?.objects("tasks") ?: model.tasks.filter { it.text("agentId") == bot.id })
        .sortedByDescending { it.text("updatedAt") }
    PlanningPage("任务 (${records.size})", bot, planningSummary(records.map(::taskLabel)), back, model.connected,
        { creating = true }) {
        ResourceFeedback(tasks)
        if (!tasks.loading && records.isEmpty()) EmptyState("暂无任务", "")
        if (records.isNotEmpty()) PhoneCard {
            records.forEach { task ->
                val id = task.text("id")
                PlanningRow(model, task, taskLabel(task), selected == id,
                    taskSummary(task.string("preview") ?: task.text("description"))) { selected = if (selected == id) null else id }
            }
        }
        records.find { it.text("id") == selected }?.let { task ->
            PhoneCard {
                Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text("任务详情", style = MaterialTheme.typography.labelMedium)
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(task.text("title"), Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
                        Text(taskLabel(task), style = MaterialTheme.typography.labelMedium)
                    }
                    key(task.text("id")) { TaskContent(model, task, openChat) }
                }
            }
        }
    }
    if (creating) CreateTaskSheet(model, bot) { creating = false }
}

@Composable
internal fun planningResources(model: Workbench, bot: Bot?, path: String): List<Pair<Workbench, Resource>> {
    val hosts = if (bot == null) model.chatWorkbenches else listOf(model)
    val query = bot?.let { mapOf("agentId" to it.id) }.orEmpty()
    val slug = path.replace('/', '-')
    val scope = bot?.id ?: "all"
    return hosts.map { owner -> key(owner.hostKey) { owner to rememberCachedResource(owner, "planning-$slug-$scope", path, query = query) } }
}

@Composable
internal fun RoutinesPage(model: Workbench, bot: Bot? = null, recordId: String? = null, back: () -> Unit, openChat: (Workbench, String, String?) -> Unit) {
    val resources = planningResources(model, bot, "api/routines")
    var historyOnly by rememberSaveable { mutableStateOf(false) }
    var edit by rememberSaveable(recordId) { mutableStateOf(recordId) }
    var editHost by rememberSaveable(recordId) { mutableStateOf(if (bot == null) null else model.hostKey) }
    val records = resources.flatMap { (owner, resource) -> resource.data?.objects("routines").orEmpty().map { owner to it } }
        .sortedBy { (_, rule) -> rule.string("nextRunAt") ?: rule.text("title") }
    val hosts = resources.map { it.first }.filter { it.connected }
    val summary = listOfNotNull(hosts.singleOrNull()?.displayHost, "${records.size} 条规则").joinToString(" · ")
    PlanningPage("自动化", bot, summary, back, hosts.any { it.bots.isNotEmpty() }, { edit = "new" }) {
        resources.forEach { (_, resource) -> ResourceFeedback(resource) }
        if (resources.all { !it.second.loading } && records.isEmpty()) EmptyState("暂无自动化", "")
        records.forEach { (owner, routine) ->
            val id = routine.text("id")
            val enabled = routine.optBoolean("enabled")
            val inspect = {
                editHost = owner.hostKey
                edit = id
            }
            val agent = owner.bots.find { it.id == routine.text("agentId") }
            key(owner.hostKey, id) {
                var saving by remember { mutableStateOf(false) }
                PhoneCard {
                    Column(Modifier.clickable(onClick = inspect).padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f)) {
                                Text(routine.text("title"), style = MaterialTheme.typography.titleMedium)
                                if (agent != null) Row(verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    BotAvatar(agent, 16.dp)
                                    Text(agent.name, style = MaterialTheme.typography.bodySmall)
                                }
                            }
                            Switch(enabled, { value ->
                                saving = true
                                owner.mutate("api/routines/$id", json("enabled" to value), "PATCH",
                                    done = { saving = false }) { resources.find { it.first == owner }?.second?.retry() }
                            }, enabled = owner.connected && !saving,
                                colors = SwitchDefaults.colors(checkedTrackColor = Color(0xff18c964), checkedThumbColor = Color.White))
                        }
                        Text(routine.text("prompt"), style = MaterialTheme.typography.bodyMedium, maxLines = 3,
                            overflow = TextOverflow.Ellipsis)
                        val next = if (!enabled) "已暂停" else routine.string("nextRunAt")?.let { "下次 " + shortTime(it) } ?: "等待事件"
                        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(scheduleLabel(routine) + " · " + next, Modifier.weight(1f), style = MaterialTheme.typography.bodySmall)
                            TextButton({ historyOnly = true; inspect() }, colors = ButtonDefaults.textButtonColors(contentColor = Color(0xff10995a))) {
                                Text("运行历史")
                                MobileIcon(R.drawable.kubai_chevron_right, 14.dp)
                            }
                        }
                    }
                }
            }
        }
    }
    val selected = records.find { (owner, rule) -> owner.hostKey == editHost && rule.text("id") == edit }
    if (edit == "new" || selected != null) {
        val (owner, rule) = selected ?: (model to null)
        val close = { historyOnly = false; edit = null }
        val open = { target: String, messageId: String? -> close(); openChat(owner, target, messageId) }
        if (historyOnly && rule != null) {
            val runs = rememberResource(owner, "api/routines/${rule.text("id")}/runs")
            Sheet("运行历史", close) {
                Text(rule.text("title"), style = MaterialTheme.typography.titleMedium)
                RunHistory(runs, open)
            }
        } else RoutineSheet(owner, bot, rule, open, hosts, close)
    }
}

private val weekdays = listOf("周日", "周一", "周二", "周三", "周四", "周五", "周六")

internal fun scheduleLabel(routine: JSONObject): String {
    val schedule = routine.optJSONObject("schedule")
    return when (schedule?.string("kind")) {
        "weekly" -> "每${weekdays.getOrNull(schedule.optInt("weekday")) ?: "周"} ${schedule.text("time") }"
        "event" -> "事件触发"
        else -> routine.optLong("intervalMinutes").let { minutes ->
            if (minutes > 0 && minutes % 60 == 0L) "每 ${minutes / 60} 小时" else "每 $minutes 分钟"
        }
    }
}

@Composable
internal fun RoutineSheet(model: Workbench, bot: Bot?, routine: JSONObject?, openChat: (String, String?) -> Unit,
    hosts: List<Workbench> = listOf(model), close: () -> Unit) {
    val id = routine?.text("id")
    val agents = hosts.flatMap { host -> host.bots.map { Triple("${host.hostKey}~${it.id}", host, it) } }
    var owner by rememberSaveable(id) { mutableStateOf(agents.firstOrNull()?.first.orEmpty()) }
    val selected = agents.find { it.first == owner } ?: agents.firstOrNull()
    val host = if (id == null && bot == null) selected?.second ?: model else model
    val agentId = bot?.id ?: routine?.string("agentId") ?: selected?.third?.id
    val outcomes = rememberResource(host, if (id == null) "api/outcomes" else null)
    val choices = outcomes.data?.objects("outcomes").orEmpty().filter { it.string("agentId")?.let { it == agentId } ?: true }
    var outcome by rememberSaveable(agentId) { mutableStateOf("") }
    var title by rememberSaveable(id) { mutableStateOf(routine?.text("title").orEmpty()) }
    var prompt by rememberSaveable(id) { mutableStateOf(routine?.text("prompt").orEmpty()) }
    var interval by rememberSaveable(id) { mutableStateOf(routine?.optLong("intervalMinutes")?.toString() ?: "60") }
    val schedule = routine?.optJSONObject("schedule")
    var kind by rememberSaveable(id) { mutableStateOf(schedule?.string("kind") ?: "interval") }
    var weekday by rememberSaveable(id) { mutableStateOf(schedule?.optInt("weekday")?.toString() ?: "5") }
    var time by rememberSaveable(id) { mutableStateOf(schedule?.string("time") ?: "18:00") }
    var enabled by rememberSaveable(id) { mutableStateOf(routine?.optBoolean("enabled") ?: true) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val minutes = interval.toIntOrNull()
    val path = if (id == null) "api/routines" else "api/routines/$id"
    val runs = rememberResource(model, id?.let { "$path/runs" })
    Sheet(if (id != null) "编辑自动化" else "新建自动化",
        { if (!busy) close() }) {
        if (id == null && bot == null) {
            Text("执行助手")
            Choice("执行助手", agents.map { (id, host, agent) ->
                id to listOfNotNull(agent.name, host.hostLabel).joinToString(" · ")
            }, selected?.first.orEmpty()) { owner = it }
        }
        if (id == null && choices.isNotEmpty()) {
            Choice("关联目标", listOf("" to "无") + choices.map { it.text("id") to it.text("title") }, outcome) { outcome = it }
        }
        OutlinedTextField(title, { title = it }, Modifier.fillMaxWidth(), label = { Text("名称") }, singleLine = true)
        OutlinedTextField(prompt, { prompt = it }, Modifier.fillMaxWidth(), label = { Text("任务指令") })
        Choice("触发方式", listOf("interval" to "按间隔", "weekly" to "每周定时", "event" to "事件触发"), kind) { kind = it }
        when (kind) {
            "interval" -> OutlinedTextField(interval, { interval = it.filter(Char::isDigit).take(9) }, Modifier.fillMaxWidth(),
                label = { Text("执行间隔（分钟）") }, singleLine = true)
            "weekly" -> {
                Choice("星期", weekdays.mapIndexed { index, label -> index.toString() to label }, weekday) { weekday = it }
                OutlinedTextField(time, { time = it.take(5) }, Modifier.fillMaxWidth(), label = { Text("主机时间（HH:mm）") }, singleLine = true)
            }
            "event" -> Text("由主机的边缘中继事件映射触发。")
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Switch(enabled, { enabled = it }, enabled = !busy)
            Text("启用")
        }
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button({
                val selectedSchedule = when (kind) {
                    "weekly" -> json("kind" to kind, "weekday" to weekday.toInt(), "time" to time)
                    "event" -> json("kind" to kind)
                    else -> JSONObject.NULL
                }
                val body = json("title" to title.trim(), "prompt" to prompt.trim(), "intervalMinutes" to (minutes ?: 60),
                    "enabled" to enabled, "schedule" to selectedSchedule)
                if (id == null) {
                    body.put("agentId", agentId)
                    if (outcome.isNotBlank()) body.put("outcomeId", outcome)
                }
                busy = true
                error = null
                host.mutate(path, body, if (id == null) "POST" else "PATCH", done = { busy = false },
                    onError = { error = it }) { close() }
            }, enabled = !busy && !agentId.isNullOrBlank() && title.isNotBlank() && prompt.isNotBlank() &&
                (kind != "interval" || (minutes ?: 0) > 0) &&
                (kind != "weekly" || Regex("(?:[01]\\d|2[0-3]):[0-5]\\d").matches(time)), colors = inverseButtonColors()) {
                Text("保存")
            }
            if (id != null) OutlinedButton({
                busy = true
                error = null
                model.mutate("$path/trigger", JSONObject(), done = { busy = false }, onError = { error = it }) {
                    model.report("已启动自动化")
                    runs.retry()
                }
            }, enabled = !busy, colors = neutralOutlineColors()) { Text("立即运行") }
        }
        if (id != null) {
            Text("运行历史", style = MaterialTheme.typography.titleMedium)
            RunHistory(runs, openChat)
        }
    }
}

@Composable
private fun RunHistory(runs: Resource, openChat: (String, String?) -> Unit) {
    if (runs.status != 404) ResourceFeedback(runs)
    val history = runs.data?.objects("runs").orEmpty()
    if (runs.data != null && history.isEmpty()) Text("尚未运行")
    history.forEach { run ->
        HorizontalDivider()
        val task = run.optJSONObject("task")
        val result = run.optJSONObject("result")
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            StatusLabel(task?.taskDisplayStatus().orEmpty())
            Text(shortTime(task?.text("createdAt").orEmpty()))
        }
        (result?.string("summary")?.takeIf(String::isNotBlank) ?: task?.string("errorMessage"))?.let { Text(it) }
        (result?.string("conversationId") ?: task?.string("conversationId"))?.let { target ->
            TextButton({ openChat(target, result?.string("messageId")) }, colors = neutralTextColors()) { Text(if (result == null) "打开运行会话" else "查看结果") }
        }
    }
}

@Composable
private fun AssistantMemory(model: Workbench, bot: Bot) {
    var search by rememberSaveable(bot.id) { mutableStateOf("") }
    val trimmed = search.trim()
    val baseQuery = mapOf("agentId" to bot.id)
    val query = if (trimmed.isEmpty()) baseQuery else baseQuery + ("q" to trimmed)
    val memory = rememberResource(model, "api/memories", query = query)
    val records = memory.data?.objects("memories").orEmpty()
    var selected by rememberSaveable { mutableStateOf<String?>(null) }
    var creating by rememberSaveable(bot.id) { mutableStateOf(false) }
    RecordList {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            PhoneSearchField(search, { search = it }, "搜索记忆", Modifier.weight(1f))
            Button({ creating = true }, enabled = model.connected,
                modifier = Modifier.height(40.dp),
                colors = inverseButtonColors(),
                contentPadding = PaddingValues(horizontal = 12.dp)) {
                MobileIcon(R.drawable.kubai_plus, 16.dp)
                Spacer(Modifier.width(4.dp))
                Text("新建", style = MaterialTheme.typography.labelSmall)
            }
        }
        ResourceFeedback(memory)
        if (memory.data != null && records.isEmpty()) EmptyState(if (trimmed.isEmpty()) "暂无记忆" else "没有匹配的记忆", "")
        if (records.isNotEmpty()) Panel {
            for ((index, item) in records.withIndex()) {
                if (index > 0) PanelDivider()
                DetailRow(item.text("title"), item.text("content")) { selected = item.text("id") }
            }
        }
    }
    if (creating) {
        var newTitle by rememberSaveable(bot.id) { mutableStateOf("") }
        var newContent by rememberSaveable(bot.id) { mutableStateOf("") }
        var newType by rememberSaveable(bot.id) { mutableStateOf("note") }
        var busy by remember { mutableStateOf(false) }
        var error by remember { mutableStateOf<String?>(null) }
        Sheet("新建记忆", { if (!busy) creating = false }) {
            OutlinedTextField(newTitle, { newTitle = it }, Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(14.dp), label = { Text("标题") }, singleLine = true, enabled = !busy)
            Choice("类型", listOf("note" to "笔记", "profile" to "偏好档案", "log" to "记录"), newType) { newType = it }
            OutlinedTextField(newContent, { newContent = it }, Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(14.dp), label = { Text("内容（支持 Markdown）") }, minLines = 4, enabled = !busy)
            error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            Button({
                busy = true
                error = null
                model.mutate(
                    "api/memories",
                    json(
                        "scope" to "agent.private",
                        "ownerId" to bot.id,
                        "agentId" to bot.id,
                        "type" to newType,
                        "title" to newTitle.trim(),
                        "content" to newContent.trim(),
                        "editedBy" to "user",
                    ),
                    done = { busy = false },
                    onError = { error = it },
                ) {
                    creating = false
                    memory.retry()
                }
            }, enabled = !busy && newTitle.isNotBlank() && newContent.isNotBlank(), colors = inverseButtonColors()) {
                Text(if (busy) "保存中…" else "保存记忆")
            }
        }
    }
    val item = records.find { it.text("id") == selected } ?: return
    val id = item.text("id")
    var editing by rememberSaveable(id) { mutableStateOf(false) }
    var deleting by rememberSaveable(id) { mutableStateOf(false) }
    var title by rememberSaveable(id) { mutableStateOf(item.text("title")) }
    var content by rememberSaveable(id) { mutableStateOf(item.text("content")) }
    var expected by rememberSaveable(id) { mutableLongStateOf(item.optLong("version")) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    Sheet(if (editing) "编辑记忆" else item.text("title"), { if (!busy) selected = null }) {
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        if (editing) {
            OutlinedTextField(title, { title = it }, Modifier.fillMaxWidth(), label = { Text("标题") }, singleLine = true)
            OutlinedTextField(content, { content = it }, Modifier.fillMaxWidth(), label = { Text("内容") }, minLines = 4)
            Button({
                busy = true
                error = null
                model.mutate("api/memories/$id", json("title" to title.trim(), "content" to content.trim(),
                    "agentId" to bot.id, "expectedVersion" to expected), method = "PATCH",
                    done = { busy = false }, onError = { error = it }) { selected = null }
            }, enabled = !busy && title.isNotBlank() && content.isNotBlank(), colors = inverseButtonColors()) { Text("保存") }
        } else {
            SelectionContainer { MessageText(item.text("content")) }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TextButton({
                    title = item.text("title")
                    content = item.text("content")
                    expected = item.optLong("version")
                    editing = true
                }, colors = neutralTextColors()) { Text("编辑") }
                TextButton({
                    expected = item.optLong("version")
                    deleting = true
                }, colors = neutralTextColors()) { Text("删除") }
            }
        }
    }
    if (deleting) AlertDialog(onDismissRequest = { deleting = false }, title = { Text("删除这条记忆？") },
        confirmButton = {
            TextButton({
                deleting = false
                busy = true
                error = null
                model.mutate("api/memories/$id", null, method = "DELETE", done = { busy = false },
                    onError = { error = it }, query = baseQuery + ("expectedVersion" to expected.toString())) {
                    selected = null
                }
            }, colors = neutralTextColors()) { Text("删除") }
        }, dismissButton = { TextButton({ deleting = false }, colors = neutralTextColors()) { Text("取消") } })
}

@Composable
private fun MemoryConsolidation(model: Workbench, bot: Bot) {
    val path = "api/agents/${bot.id}/dream/runs"
    val data = rememberResource(model, path)
    val runs = data.data?.objects("runs").orEmpty()
    val running = runs.any { it.text("status") == "running" }
    var selected by rememberSaveable { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(running, data.loading, model.connected) {
        if (running && !data.loading && model.connected) {
            delay(2000)
            data.retry()
        }
    }
    RecordList {
        Button({
            busy = true
            error = null
            model.mutate(path, json("background" to true), done = { busy = false }, onError = { error = it })
        }, enabled = !busy && !data.loading && data.error == null && !running, colors = inverseButtonColors()) {
            Text("开始整理")
        }
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        ResourceFeedback(data)
        if (data.data != null && runs.isEmpty()) EmptyState("暂无整理记录", "")
        if (runs.isNotEmpty()) Panel {
            for ((index, run) in runs.withIndex()) {
                if (index > 0) PanelDivider()
                DetailRow(statusText(run.text("status").uppercase()), shortTime(run.text("startedAt"))) { selected = run.text("id") }
            }
        }
    }
    runs.find { it.text("id") == selected }?.let { run ->
        Sheet("记忆整理记录", { selected = null }) {
            StatusLabel(run.text("status").uppercase())
            Text("检查了 ${run.optInt("transcriptCount")} 个会话 · 应用 ${run.optInt("appliedCount")} 项")
            for (proposal in run.objects("proposals")) Panel {
                DetailRow(proposal.text("title"), proposal.string("rejectionReason") ?: proposal.text("content"))
            }
        }
    }
}

@Composable
private fun AssistantSkills(model: Workbench, bot: Bot) {
    val path = "api/agents/${bot.id}/skills"
    val data = rememberResource(model, path)
    val skills = data.data?.objects("skills").orEmpty()
    var selected by rememberSaveable { mutableStateOf<String?>(null) }
    RecordList {
        ResourceFeedback(data)
        if (data.data != null && skills.isEmpty()) EmptyState("暂无技能", "")
        if (skills.isNotEmpty()) Panel {
            for ((index, skill) in skills.withIndex()) {
                if (index > 0) PanelDivider()
                DetailRow(skill.text("name"), skill.text("description")) { selected = skill.text("id") }
            }
        }
    }
    val skill = skills.find { it.text("id") == selected } ?: return
    val id = skill.text("id")
    val installed = bot.id in skill.strings("installedAgentIds")
    val canInstall = skill.text("validationStatus") == "verified"
    val versions = rememberResource(model, "$path/$id/versions")
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    Sheet(skill.text("name"), { if (!busy) selected = null }) {
        Text(skill.text("description"))
        Text(if (installed) "已安装" else if (canInstall) "已验证" else "待验证",
            color = MaterialTheme.colorScheme.onSurfaceVariant)
        ResourceFeedback(versions)
        versions.data?.objects("versions")?.firstOrNull { it.optInt("version") == skill.optInt("currentVersion") }
            ?.string("markdownContent")?.takeIf(String::isNotBlank)?.let { SelectionContainer { MessageText(it) } }
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        if (installed || canInstall) OutlinedButton({
            busy = true
            error = null
            model.mutate("$path/$id/installation", JSONObject(), if (installed) "DELETE" else "POST",
                done = { busy = false }, onError = { error = it })
        }, enabled = !busy && !data.loading, colors = neutralOutlineColors()) { Text(if (installed) "卸载技能" else "安装技能") }
    }
}

@Composable
private fun AssistantInstructions(model: Workbench, bot: Bot) {
    val path = "api/agents/${bot.id}/instructions"
    val data = rememberResource(model, path)
    val record = data.data
    var editing by rememberSaveable { mutableStateOf(false) }
    var value by rememberSaveable { mutableStateOf("") }
    var version by rememberSaveable { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    RecordList {
        PhoneCard { PhoneRow("AGENTS.md", icon = R.drawable.kubai_folder, detail = "助手指令") }
        if (data.status == 403) {
            Text("请在工作区主机的助手资料中查看和编辑 AGENTS.md。", color = MaterialTheme.colorScheme.onSurfaceVariant)
        } else ResourceFeedback(data)
        if (record != null) {
            if (editing) {
                OutlinedTextField(value, { value = it }, Modifier.fillMaxWidth(), label = { Text("指令内容") }, minLines = 6)
                error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button({
                        busy = true
                        error = null
                        model.mutate(path, json("content" to value, "expectedVersion" to version), method = "PATCH",
                            done = { busy = false }, onError = { error = it }) { editing = false }
                    }, enabled = !busy, colors = inverseButtonColors()) { Text("保存") }
                    TextButton({ editing = false }, enabled = !busy, colors = neutralTextColors()) { Text("取消") }
                }
            } else {
                val instructionsText = record.text("content")
                if (instructionsText.isBlank()) Text("暂无指令", color = MaterialTheme.colorScheme.onSurfaceVariant)
                else SelectionContainer { MessageText(instructionsText) }
                TextButton({
                    value = record.text("content")
                    version = record.string("version")
                    editing = true
                }, colors = neutralTextColors()) { Text("编辑指令") }
            }
        }
    }
}
