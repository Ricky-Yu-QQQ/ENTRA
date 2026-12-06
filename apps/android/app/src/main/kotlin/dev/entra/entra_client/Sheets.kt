package dev.entra.entra_client

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import org.json.JSONObject

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun Sheet(title: String, onClose: () -> Unit, content: @Composable ColumnScope.() -> Unit) {
    val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    ModalBottomSheet(onDismissRequest = onClose, sheetState = sheet) {
        OverlaySystemBars()
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(start = 20.dp, end = 20.dp, bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(title, style = MaterialTheme.typography.titleLarge)
            content()
        }
    }
}

@Composable
private fun SheetLink(label: String, detail: String? = null, select: () -> Unit) {
    Surface(onClick = select, shape = MaterialTheme.shapes.medium, color = MaterialTheme.colorScheme.surfaceContainer) {
        ListItem(headlineContent = { Text(label) },
            supportingContent = detail?.let { { Text(it) } },
            colors = ListItemDefaults.colors(containerColor = MaterialTheme.colorScheme.surfaceContainer),
            trailingContent = { Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, null) })
    }
}

@Composable
internal fun ThreadSheet(model: Workbench, chat: ChatKey, close: () -> Unit) {
    val current = model.threads.find { it.id == chat.id }
    val main = current?.parent?.let { id -> model.threads.find { it.id == id } }
        ?: current?.takeIf { it.kind == "main" }
        ?: current?.let { model.main(it.botId) }
    var title by rememberSaveable { mutableStateOf("") }
    var showArchived by rememberSaveable { mutableStateOf(false) }
    Sheet("切换线程", close) {
        if (main != null) {
            SheetLink("主会话", main.title) { model.open(ChatKey(main.id)); close() }
            val sides = model.threads.filter { (it.parent == main.id || it.id == chat.id) && it.kind == "side" }
                .sortedByDescending(Thread::updated)
            for (thread in sides.filter { !it.archived || showArchived }) {
                SheetLink(thread.title, if (thread.archived) "已归档" else shortTime(thread.updated)) {
                    model.open(ChatKey(thread.id))
                    close()
                }
            }
            if (sides.any(Thread::archived)) TextButton({ showArchived = !showArchived }) {
                Text(if (showArchived) "隐藏归档" else "查看归档")
            }
            OutlinedTextField(title, { title = it.take(160) }, Modifier.fillMaxWidth(),
                label = { Text("侧线程名称") }, singleLine = true)
            Button({ model.createSide(ChatKey(main.id), title.trim()); close() }, enabled = title.isNotBlank()) { Text("新建侧线程") }
            if (current?.kind == "side") TextButton({
                model.mutate("api/conversations/${current.id}/archive", json("archived" to !current.archived), method = "PATCH") {
                    if (!current.archived) model.open(ChatKey(main.id))
                    close()
                }
            }) { Text(if (current.archived) "恢复此线程" else "归档此线程") }
        } else Text("此会话没有可切换的线程")
    }
}

@Composable
internal fun TaskSheet(model: Workbench, task: JSONObject, close: () -> Unit, open: (String) -> Unit) {
    val id = task.getString("id")
    val status = task.text("status")
    val events = rememberResource(model, "api/tasks/$id/events", status)
    var inFlight by remember { mutableStateOf(false) }
    Sheet(task.text("title"), close) {
        StatusLabel(status)
        Text(task.text("description"))
        task.string("errorMessage")?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        val target = task.string("conversationId")
            ?: events.data?.objects("events")?.lastOrNull { it.string("conversationId") != null }?.string("conversationId")
        if (target != null) SheetLink("进入任务会话") { open(target) }
        val action = when (status) {
            "CREATED" -> "start" to "开始"
            "FAILED" -> "retry" to "重试"
            "WAITING_USER", "WAITING_EXTERNAL" -> "resume" to "继续"
            else -> null
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (action != null) Button({
                inFlight = true
                model.mutate("api/tasks/$id/${action.first}", JSONObject(), done = { inFlight = false })
            }, enabled = !inFlight) { Text(action.second) }
            if (status in setOf("CREATED", "QUEUED", "RUNNING", "WAITING_USER", "WAITING_APPROVAL", "WAITING_EXTERNAL", "RETRYING")) {
                OutlinedButton({
                    inFlight = true
                    model.mutate("api/tasks/$id/cancel", JSONObject(), done = { inFlight = false })
                }, enabled = !inFlight) { Text("取消任务") }
            }
        }
    }
}

@Composable
internal fun ApprovalSheet(model: Workbench, item: Pending, close: () -> Unit, source: (() -> Unit)? = null) {
    val values = remember(item.id) { mutableStateMapOf<String, String>().apply { putAll(item.fields) } }
    var sending by remember(item.id) { mutableStateOf(false) }
    var error by remember(item.id) { mutableStateOf<String?>(null) }
    var previousDecision by remember(item.id) { mutableStateOf<Boolean?>(null) }
    val submit: (Boolean) -> Unit = { decision ->
        previousDecision = decision
        sending = true
        error = null
        model.resolve(item, decision, values.toMap()) {
            sending = false
            error = it
            if (it == null) close()
        }
    }
    Sheet(if (item.question) "回复助手" else "审批请求", { if (!sending) close() }) {
        Text(item.summary, style = MaterialTheme.typography.titleMedium)
        if (item.detail.isNotBlank()) androidx.compose.foundation.text.selection.SelectionContainer { Text(item.detail) }
        if (source != null) SheetLink("回到原会话") { source() }
        for (field in item.fields.keys) OutlinedTextField(values[field].orEmpty(), { values[field] = it },
            Modifier.fillMaxWidth(), label = { Text(field) }, enabled = !sending)
        error?.let { detail -> RetryRow(detail, "重试") { previousDecision?.let(submit) } }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            FilledTonalButton({ submit(false) }, enabled = !sending) { Text(if (item.question) "取消请求" else "拒绝") }
            Button({ submit(true) }, enabled = !sending) { Text(if (sending) "提交中…" else if (item.question) "回复" else "批准") }
        }
    }
}

@Composable
internal fun CreateTaskSheet(model: Workbench, bot: Bot, close: () -> Unit) {
    var title by rememberSaveable { mutableStateOf("") }
    var description by rememberSaveable { mutableStateOf("") }
    var sending by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    Sheet("新建任务", close) {
        OutlinedTextField(title, { title = it }, Modifier.fillMaxWidth(), label = { Text("任务名称") }, singleLine = true)
        OutlinedTextField(description, { description = it }, Modifier.fillMaxWidth(), label = { Text("任务说明") })
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        Button({
            sending = true
            model.mutate("api/tasks", json("agentId" to bot.id, "title" to title.trim(), "description" to description.trim()),
                done = { sending = false }, onError = { error = it }) { close() }
        }, enabled = title.isNotBlank() && description.isNotBlank() && !sending) { Text("创建任务") }
    }
}

@Composable
internal fun Choice(label: String, options: List<Pair<String, String>>, value: String, change: (String) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Box {
        OutlinedButton({ open = true }, enabled = options.isNotEmpty()) {
            Text(options.find { it.first == value }?.second ?: label)
            Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, null)
        }
        DropdownMenu(open, { open = false }) {
            for ((id, name) in options) DropdownMenuItem(text = { Text(name) }, onClick = { open = false; change(id) })
        }
    }
}

internal data class Resource(
    val data: JSONObject?, val loading: Boolean, val error: String?, val status: Int?, val retry: () -> Unit,
)

@Composable
internal fun rememberResource(
    model: Workbench, path: String?, revision: String = "", query: Map<String, String> = emptyMap(),
): Resource {
    var data by remember(path, query) { mutableStateOf<JSONObject?>(null) }
    var loading by remember(path, query) { mutableStateOf(path != null) }
    var error by remember(path, query) { mutableStateOf<String?>(null) }
    var status by remember(path, query) { mutableStateOf<Int?>(null) }
    var retry by remember(path, query) { mutableIntStateOf(0) }
    LaunchedEffect(path, query, revision, retry, model.connected, model.resourceRevision) {
        if (path == null) return@LaunchedEffect
        loading = true
        error = null
        status = null
        try { data = model.resource(path, query) }
        catch (failure: Exception) {
            if (failure is CancellationException) throw failure
            error = message(failure)
            status = (failure as? ApiError)?.status
        } finally { loading = false }
    }
    return Resource(data, loading, error, status) { retry++ }
}

@Composable
internal fun ResourceFeedback(value: Resource) {
    value.error?.let { RetryRow(it, "重试", value.retry) }
    if (value.loading && value.data == null) LinearProgressIndicator(Modifier.fillMaxWidth())
}
