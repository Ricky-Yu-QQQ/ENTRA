package dev.entra.entra_client

import androidx.compose.foundation.layout.*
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
internal fun AssistantResourcePage(model: Workbench, bot: Bot, section: String, recordId: String? = null, openChat: (Workbench, String, String?) -> Unit) {
    when (section) {
        "outcomes" -> OutcomesPage(model, bot, recordId, openChat)
        "tasks" -> AssistantTasks(model, bot, recordId) { target, messageId -> openChat(model, target, messageId) }
        "automations" -> RoutinesPage(model, bot, recordId, openChat)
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
private fun AssistantTasks(model: Workbench, bot: Bot, recordId: String?, openChat: (String, String?) -> Unit) {
    var selected by rememberSaveable(recordId) { mutableStateOf(recordId) }
    var creating by rememberSaveable { mutableStateOf(false) }
    var filter by rememberSaveable { mutableStateOf("全部") }
    val finished = setOf("COMPLETED", "FAILED", "CANCELLED")
    val tasks = rememberResource(model, "api/tasks", query = mapOf("agentId" to bot.id))
    val allTasks = tasks.data?.objects("tasks") ?: model.tasks.filter { it.text("agentId") == bot.id }
    val records = allTasks.filter {
        when (filter) {
            "进行中" -> it.text("status") !in finished
            "已结束" -> it.text("status") in finished
            else -> true
        }
    }.sortedByDescending { it.text("updatedAt") }
    RecordList {
        Button({ creating = true }, enabled = model.connected) { Text("新建任务") }
        CompactTabs(listOf("全部", "进行中", "已结束").map { WorkbenchEntry(it, it) }, filter, { filter = it })
        ResourceFeedback(tasks)
        if (records.isEmpty()) EmptyState("暂无任务", "")
        else Panel {
            for ((index, task) in records.withIndex()) {
                if (index > 0) PanelDivider()
                DetailRow(task.text("title"), statusText(task.text("status"))) { selected = task.text("id") }
            }
        }
    }
    if (creating) CreateTaskSheet(model, bot) { creating = false }
    allTasks.find { it.text("id") == selected }?.let { task ->
        TaskSheet(model, task, { selected = null }) { target, messageId ->
            selected = null
            openChat(target, messageId)
        }
    }
}

@Composable
internal fun planningResources(model: Workbench, bot: Bot?, path: String): List<Pair<Workbench, Resource>> {
    val hosts = if (bot == null) model.chatWorkbenches else listOf(model)
    val query = bot?.let { mapOf("agentId" to it.id) }.orEmpty()
    return hosts.map { owner -> key(owner.hostKey) { owner to rememberResource(owner, path, query = query) } }
}

@Composable
internal fun RoutinesPage(model: Workbench, bot: Bot? = null, recordId: String? = null, openChat: (Workbench, String, String?) -> Unit) {
    val resources = planningResources(model, bot, "api/routines")
    var edit by rememberSaveable(recordId) { mutableStateOf(recordId) }
    var editHost by rememberSaveable(recordId) { mutableStateOf(if (bot == null) null else model.hostKey) }
    val records = resources.flatMap { (owner, resource) -> resource.data?.objects("routines").orEmpty().map { owner to it } }
        .sortedBy { (_, rule) -> rule.string("nextRunAt") ?: rule.text("title") }
    val hosts = resources.map { it.first }.filter { it.connected }
    RecordList {
        Button({ edit = "new" }, enabled = hosts.any { it.bots.isNotEmpty() }) {
            Text("新建自动化")
        }
        resources.forEach { (_, resource) -> ResourceFeedback(resource) }
        if (resources.all { !it.second.loading } && records.isEmpty()) EmptyState("暂无自动化", "")
        if (records.isNotEmpty()) Panel {
            for ((index, entry) in records.withIndex()) {
                val (owner, routine) = entry
                if (index > 0) PanelDivider()
                val details = listOfNotNull(
                    owner.bots.find { bot == null && it.id == routine.text("agentId") }?.name,
                    scheduleLabel(routine),
                    if (routine.optBoolean("enabled")) routine.string("nextRunAt")?.let(::shortTime) ?: "等待事件" else "已暂停",
                ).joinToString(" · ")
                DetailRow(routine.text("title"), details) { editHost = owner.hostKey; edit = routine.text("id") }
            }
        }
    }
    val selected = records.find { (owner, rule) -> owner.hostKey == editHost && rule.text("id") == edit }
    if (edit == "new" || selected != null) {
        val (owner, rule) = selected ?: (model to null)
        RoutineSheet(owner, bot, rule, { target, messageId -> edit = null; openChat(owner, target, messageId) }, hosts) { edit = null }
    }
}

private val weekdays = listOf("周日", "周一", "周二", "周三", "周四", "周五", "周六")

private fun scheduleLabel(routine: JSONObject): String {
    val schedule = routine.optJSONObject("schedule")
    return when (schedule?.string("kind")) {
        "weekly" -> "每${weekdays.getOrNull(schedule.optInt("weekday")) ?: "周"} ${schedule.text("time") }"
        "event" -> "事件触发"
        else -> "每 ${routine.optLong("intervalMinutes")} 分钟"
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
                (kind != "weekly" || Regex("(?:[01]\\d|2[0-3]):[0-5]\\d").matches(time))) {
                Text("保存")
            }
            if (id != null) OutlinedButton({
                busy = true
                error = null
                model.mutate("$path/trigger", JSONObject(), done = { busy = false }, onError = { error = it }) {
                    model.report("已启动自动化")
                    runs.retry()
                }
            }, enabled = !busy) { Text("立即运行") }
        }
        if (id != null) {
            Text("运行历史", style = MaterialTheme.typography.titleMedium)
            if (runs.status != 404) ResourceFeedback(runs)
            val history = runs.data?.objects("runs").orEmpty()
            if (runs.data != null && history.isEmpty()) Text("尚未运行")
            history.forEach { run ->
                HorizontalDivider()
                val task = run.optJSONObject("task")
                val result = run.optJSONObject("result")
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    StatusLabel(task?.text("status").orEmpty())
                    Text(shortTime(task?.text("createdAt").orEmpty()))
                }
                (result?.string("summary")?.takeIf(String::isNotBlank) ?: task?.string("errorMessage"))?.let { Text(it) }
                (result?.string("conversationId") ?: task?.string("conversationId"))?.let { target ->
                    TextButton({ openChat(target, result?.string("messageId")) }) { Text(if (result == null) "打开运行会话" else "查看结果") }
                }
            }
        }
    }
}

@Composable
private fun AssistantMemory(model: Workbench, bot: Bot) {
    val query = mapOf("agentId" to bot.id)
    val memory = rememberResource(model, "api/memories", query = query)
    val records = memory.data?.objects("memories").orEmpty()
    var selected by rememberSaveable { mutableStateOf<String?>(null) }
    RecordList {
        ResourceFeedback(memory)
        if (memory.data != null && records.isEmpty()) EmptyState("暂无记忆", "")
        if (records.isNotEmpty()) Panel {
            for ((index, item) in records.withIndex()) {
                if (index > 0) PanelDivider()
                DetailRow(item.text("title"), item.text("content")) { selected = item.text("id") }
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
            OutlinedTextField(content, { content = it }, Modifier.fillMaxWidth(), label = { Text("内容") })
            Button({
                busy = true
                error = null
                model.mutate("api/memories/$id", json("title" to title.trim(), "content" to content.trim(),
                    "agentId" to bot.id, "expectedVersion" to expected), method = "PATCH",
                    done = { busy = false }, onError = { error = it }) { selected = null }
            }, enabled = !busy && title.isNotBlank() && content.isNotBlank()) { Text("保存") }
        } else {
            SelectionContainer { Text(item.text("content")) }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TextButton({
                    title = item.text("title")
                    content = item.text("content")
                    expected = item.optLong("version")
                    editing = true
                }) { Text("编辑") }
                TextButton({
                    expected = item.optLong("version")
                    deleting = true
                }) { Text("删除") }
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
                    onError = { error = it }, query = query + ("expectedVersion" to expected.toString())) {
                    selected = null
                }
            }) { Text("删除") }
        }, dismissButton = { TextButton({ deleting = false }) { Text("取消") } })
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
        }, enabled = !busy && !data.loading && data.error == null && !running) {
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
            ?.string("markdownContent")?.takeIf(String::isNotBlank)?.let { SelectionContainer { Text(it) } }
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        if (installed || canInstall) OutlinedButton({
            busy = true
            error = null
            model.mutate("$path/$id/installation", JSONObject(), if (installed) "DELETE" else "POST",
                done = { busy = false }, onError = { error = it })
        }, enabled = !busy && !data.loading) { Text(if (installed) "卸载技能" else "安装技能") }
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
        Text("AGENTS.md", style = MaterialTheme.typography.titleLarge)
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
                    }, enabled = !busy) { Text("保存") }
                    TextButton({ editing = false }, enabled = !busy) { Text("取消") }
                }
            } else {
                SelectionContainer { Text(record.text("content").ifBlank { "暂无指令" }) }
                TextButton({
                    value = record.text("content")
                    version = record.string("version")
                    editing = true
                }) { Text("编辑指令") }
            }
        }
    }
}
