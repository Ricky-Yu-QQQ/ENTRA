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
internal fun AssistantResourcePage(model: Workbench, bot: Bot, section: String, openChat: (String) -> Unit) {
    when (section) {
        "tasks" -> AssistantTasks(model, bot, openChat)
        "automations" -> RoutinesPage(model, bot)
        "memory" -> AssistantMemory(model, bot)
        "dream" -> MemoryConsolidation(model, bot)
        "skills" -> AssistantSkills(model, bot)
        "instructions" -> AssistantInstructions(model, bot)
    }
}

@Composable
internal fun RecordList(content: @Composable ColumnScope.() -> Unit) {
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp), content = content)
}

@Composable
private fun AssistantTasks(model: Workbench, bot: Bot, openChat: (String) -> Unit) {
    var selected by rememberSaveable { mutableStateOf<String?>(null) }
    var creating by rememberSaveable { mutableStateOf(false) }
    var filter by rememberSaveable { mutableStateOf("全部") }
    val finished = setOf("COMPLETED", "FAILED", "CANCELLED")
    val records = model.tasks.filter { it.text("agentId") == bot.id }.filter {
        when (filter) {
            "进行中" -> it.text("status") !in finished
            "已结束" -> it.text("status") in finished
            else -> true
        }
    }.sortedByDescending { it.text("updatedAt") }
    RecordList {
        Button({ creating = true }, enabled = model.connected) { Text("新建任务") }
        CompactTabs(listOf("全部", "进行中", "已结束").map { WorkbenchEntry(it, it) }, filter, { filter = it })
        if (records.isEmpty()) EmptyState("暂无任务", "")
        else Panel {
            for ((index, task) in records.withIndex()) {
                if (index > 0) PanelDivider()
                DetailRow(task.text("title"), statusText(task.text("status"))) { selected = task.text("id") }
            }
        }
    }
    if (creating) CreateTaskSheet(model, bot) { creating = false }
    model.tasks.find { it.text("id") == selected }?.let { task ->
        TaskSheet(model, task, { selected = null }) {
            selected = null
            openChat(it)
        }
    }
}

@Composable
internal fun RoutinesPage(model: Workbench, bot: Bot? = null) {
    val routines = rememberResource(model, "api/routines", query = bot?.let { mapOf("agentId" to it.id) }.orEmpty())
    var edit by rememberSaveable { mutableStateOf<String?>(null) }
    val records = routines.data?.objects("routines").orEmpty()
    RecordList {
        Button({ edit = "new" }, enabled = model.bots.isNotEmpty() && model.connected) {
            Text(if (bot == null) "新建例程" else "新建自动化任务")
        }
        ResourceFeedback(routines)
        if (routines.data != null && records.isEmpty()) EmptyState(if (bot == null) "暂无例程" else "暂无自动化任务", "")
        if (records.isNotEmpty()) Panel {
            for ((index, routine) in records.withIndex()) {
                if (index > 0) PanelDivider()
                val details = listOfNotNull(
                    model.bots.find { bot == null && it.id == routine.text("agentId") }?.name,
                    "每 ${routine.optLong("intervalMinutes")} 分钟",
                    if (routine.optBoolean("enabled")) "已启用" else "已暂停",
                ).joinToString(" · ")
                DetailRow(routine.text("title"), details) { edit = routine.text("id") }
            }
        }
    }
    val routine = records.find { it.text("id") == edit }
    if (edit == "new" || routine != null) RoutineSheet(model, bot, routine) { edit = null }
}

@Composable
private fun RoutineSheet(model: Workbench, bot: Bot?, routine: JSONObject?, close: () -> Unit) {
    val id = routine?.text("id")
    var owner by rememberSaveable(id) { mutableStateOf(bot?.id ?: routine?.text("agentId") ?: model.bots.firstOrNull()?.id.orEmpty()) }
    var title by rememberSaveable(id) { mutableStateOf(routine?.text("title").orEmpty()) }
    var prompt by rememberSaveable(id) { mutableStateOf(routine?.text("prompt").orEmpty()) }
    var interval by rememberSaveable(id) { mutableStateOf(routine?.optLong("intervalMinutes")?.toString() ?: "60") }
    var enabled by rememberSaveable(id) { mutableStateOf(routine?.optBoolean("enabled") ?: true) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val minutes = interval.toIntOrNull()
    val path = if (id == null) "api/routines" else "api/routines/$id"
    Sheet(if (id != null) "编辑自动化任务" else if (bot != null) "新建自动化任务" else "新建例程",
        { if (!busy) close() }) {
        if (id == null && bot == null) {
            Text("执行助手")
            Choice("执行助手", model.bots.map { it.id to it.name }, owner) { owner = it }
        }
        OutlinedTextField(title, { title = it }, Modifier.fillMaxWidth(), label = { Text("名称") }, singleLine = true)
        OutlinedTextField(prompt, { prompt = it }, Modifier.fillMaxWidth(), label = { Text("任务指令") })
        OutlinedTextField(interval, { interval = it.filter(Char::isDigit).take(9) }, Modifier.fillMaxWidth(),
            label = { Text("执行间隔（分钟）") }, singleLine = true)
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Switch(enabled, { enabled = it }, enabled = !busy)
            Text("启用")
        }
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button({
                val body = json("title" to title.trim(), "prompt" to prompt.trim(), "intervalMinutes" to minutes, "enabled" to enabled)
                if (id == null) body.put("agentId", owner)
                busy = true
                error = null
                model.mutate(path, body, if (id == null) "POST" else "PATCH", done = { busy = false },
                    onError = { error = it }) { close() }
            }, enabled = !busy && owner.isNotBlank() && title.isNotBlank() && prompt.isNotBlank() && minutes != null && minutes > 0) {
                Text("保存")
            }
            if (id != null) OutlinedButton({
                busy = true
                error = null
                model.mutate("$path/trigger", JSONObject(), done = { busy = false }, onError = { error = it }) {
                    model.report("已触发自动化任务")
                    close()
                }
            }, enabled = !busy) { Text("立即运行") }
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
