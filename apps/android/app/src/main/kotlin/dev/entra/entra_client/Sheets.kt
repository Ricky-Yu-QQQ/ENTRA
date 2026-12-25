package dev.entra.entra_client

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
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
            trailingContent = { MobileIcon(R.drawable.kubai_chevron_right, 24.dp) })
    }
}

@Composable
internal fun TaskSheet(model: Workbench, task: JSONObject, close: () -> Unit, open: (String, String?) -> Unit) {
    Sheet(task.text("title"), close) {
        StatusLabel(task.taskDisplayStatus())
        TaskContent(model, task, open)
    }
}

internal fun taskSummary(text: String): String {
    val line = text.trim().substringBefore('\n').replace(Regex("^#{1,6}\\s+"), "")
        .replace(Regex("\\[([^]]+)]\\([^)]+\\)"), "$1").replace("*", "").replace("`", "")
        .split(Regex("(?<=[。！？])|(?<=[.!?])\\s"), limit = 2).first()
    return if (line.codePointCount(0, line.length) > 100) line.substring(0, line.offsetByCodePoints(0, 100)) + "…" else line
}

@Composable
private fun TaskMessageRow(
    label: String, link: JSONObject?, open: (String, String?) -> Unit, text: String,
    meta: String = "", main: Boolean = false,
) {
    val id = link?.string("conversationId")
    val message = link?.string("messageId")
    val action = if (main) "在主聊天中查看消息" else if (message != null) "在工作台中查看消息" else "打开工作台"
    val modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)
    Column(if (id == null) modifier else modifier.clickable(onClickLabel = action) { open(id, message) }) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(label, Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
            if (meta.isNotEmpty()) Text(meta, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (id != null) MobileIcon(R.drawable.kubai_chevron_right, 16.dp, MaterialTheme.colorScheme.onSurfaceVariant)
        }
        if (message != null) Text(taskSummary(text)) else SelectionContainer { Text(text) }
    }
}

internal fun taskRunUsage(run: JSONObject): String = buildList {
    add(listOf("startedAt", "host", "agentId", "turnId", "id", "role", "status").mapNotNull { run.string(it) }.joinToString(" · "))
    if (!run.isNull("attempt")) add("第 ${run.optInt("attempt")} 次尝试")
    val sources = run.objects("sources").map { source ->
        listOf("taskId", "causalChainId", "parentEventId", "dispatchId").mapNotNull { source.string(it) }.joinToString(" → ")
    }
    if (sources.isNotEmpty()) add("来源 " + sources.joinToString("、"))
    for (wait in run.objects("waits")) add("等待 ${wait.text("id")} · ${wait.text("state")}")
    if (run.optInt("wakeInputs") > 0) add("唤醒输入 ${run.optInt("wakeInputs")}")
    run.string("preemption")?.let { add("抢占 $it") }
    if (!run.isNull("catalogBytes")) add("工具目录 ${run.optLong("catalogBytes")} B")
    if (!run.isNull("toolCalls")) add("工具调用 ${run.optLong("toolCalls")}")
    add("输入 / 缓存 / 输出 " + listOf("input", "cachedInput", "output").joinToString(" / ") {
        if (run.isNull(it)) "—" else run.optLong(it).toString()
    })
}.joinToString("\n")

@Composable
internal fun TaskContent(model: Workbench, task: JSONObject, open: (String, String?) -> Unit) {
    val id = task.getString("id")
    val status = task.taskDisplayStatus()
    val detail = rememberResource(model, "api/tasks/$id", task.text("updatedAt"))
    var inFlight by remember { mutableStateOf(false) }
    ResourceFeedback(detail)
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        val data = detail.data
        val target = task.string("conversationId") ?: data?.optJSONObject("task")?.string("conversationId")
        task.string("errorMessage")?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        if (target != null && model.connected && model.threads.any { it.id == target && it.temporary }) {
            SheetLink("保留工作台", data?.string("workspaceTitle")) {
                model.setWorkspaceArchive(ChatKey(target), archived = false, autoArchive = false)
            }
        }
        if (target != null && status == "WAITING_APPROVAL") {
            SheetLink("处理审批", data?.string("workspaceTitle")) { open(target, null) }
        }
        data?.objects("externalActions")?.forEach { action ->
            val receipt = if (action.text("phase") == "rejected") "服务方已拒绝" else if (action.text("phase") == "confirmed") "已确认" else "结果未知，待核实。请在服务端核对，勿重复操作。"
            Text("${action.text("kind")} · $receipt", style = MaterialTheme.typography.bodySmall)
            action.string("lastCheckedAt")?.let { Text("核实时间 $it", style = MaterialTheme.typography.bodySmall) }
            if (action.text("phase") == "unknown" && action.optBoolean("canCheck")) {
                TextButton(enabled = !inFlight, onClick = {
                    inFlight = true
                    val payload = JSONObject().put("actionId", action.getString("actionId")).put("version", action.getInt("version"))
                    model.mutate("api/tasks/$id/check-action", payload, done = { inFlight = false; detail.retry() })
                }) { Text("只读核实") }
            }
        }
        for (source in listOf("usage", "peerUsage")) data?.optJSONObject(source)?.takeIf { it.objects("runs").isNotEmpty() || it.optBoolean("partial") }?.let { usage ->
            val rate = if (usage.isNull("cacheRate")) "—" else "%.1f%%".format(usage.optDouble("cacheRate") * 100)
            val coverage = if (usage.optBoolean("partial")) "（部分数据）" else ""
            val label = if (source == "usage") "本机用量" else "远端用量"
            var expanded by remember(id, source) { mutableStateOf(false) }
            val runs = usage.objects("runs")
            fun total(key: String) = if (usage.optInt("reportedRuns", -1) == 0 || usage.isNull(key)) "—" else usage.optLong(key).toString()
            Text("$label$coverage · 输入 ${total("inputTokens")} · 输出 ${total("outputTokens")} · 缓存命中率 $rate",
                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (runs.isNotEmpty()) TextButton(onClick = { expanded = !expanded }) {
                Text(if (expanded) "收起$label" else "展开$label")
            }
            if (expanded) {
                if (usage.has("coveredRuns")) Text("覆盖运行 ${usage.optInt("coveredRuns")}/${runs.size} · 非缓存输入 ${total("uncachedInput")}")
                for (run in runs) SelectionContainer { Text(taskRunUsage(run), style = MaterialTheme.typography.bodySmall) }
            }
        }
        val dispatch = data?.optJSONObject("dispatch")
        TaskMessageRow("任务创建", dispatch ?: data?.optJSONObject("input"), open,
            task.text("description").ifBlank { task.text("title") }, main = dispatch == null)
        val results = data?.objects("results").orEmpty().filter {
            it.text("summary").isNotBlank() || it.objects("artifacts").isNotEmpty() || it.string("messageId") != null
        }
        val updates = data?.objects("updates").orEmpty() + data?.objects("reports").orEmpty()
        for (item in (updates + results).sortedBy { it.string("finishedAt") ?: it.text("createdAt") }) {
            PanelDivider()
            val finished = item.string("finishedAt")
            if (finished == null) {
                TaskMessageRow("任务更新", item, open, item.text("description"), shortTime(item.text("createdAt")))
            } else {
                val label = when (item.text("status")) {
                    "COMPLETED" -> "任务完成"
                    "CANCELLED" -> "任务取消"
                    "FAILED" -> "任务失败"
                    else -> "任务结果"
                }
                TaskMessageRow(label, item, open, item.text("summary"), shortTime(finished))
                if (item.string("messageId") == null) for (file in item.objects("artifacts")) {
                    Text(file.text("name"), style = MaterialTheme.typography.bodySmall)
                }
            }
        }
        data?.strings("progress").orEmpty().forEach { Text("• $it") }
        if (results.isEmpty() && data != null) {
            PanelDivider()
            TaskMessageRow("任务结果", target?.takeUnless { status == "WAITING_APPROVAL" }?.let { json("conversationId" to it) },
                open, "暂无结果")
        }
        val action = when (status) {
            "CREATED" -> "start" to "开始"
            "FAILED" -> "retry" to "重试"
            "WAITING_USER" -> if (detail.data?.optBoolean("waitingForWorkspaceInput") == false) "resume" to "继续" else null
            "WAITING_EXTERNAL" -> "resume" to "继续"
            else -> null
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (action != null) Button({
                inFlight = true
                model.mutate("api/tasks/$id/${action.first}", JSONObject(), done = { inFlight = false })
            }, enabled = !inFlight, colors = inverseButtonColors()) { Text(action.second) }
            if (status in setOf("FOR_REVIEW", "CREATED", "QUEUED", "RUNNING", "WAITING_USER", "WAITING_APPROVAL", "WAITING_EXTERNAL", "RETRYING")) {
                OutlinedButton({
                    inFlight = true
                    model.mutate("api/tasks/$id/cancel", JSONObject(), done = { inFlight = false })
                }, enabled = !inFlight, colors = neutralOutlineColors()) { Text("取消任务") }
            }
        }
    }
}

@Composable
internal fun ApprovalSheet(model: Workbench, item: Pending, close: () -> Unit, source: (() -> Unit)? = null) {
    val form = item.interaction as? ApprovalInteraction.Form
    val login = item.interaction as? ApprovalInteraction.Login
    val blocked = item.interaction as? ApprovalInteraction.Blocked
    val values = remember(item.id) {
        mutableStateMapOf<String, Any>().apply {
            putAll(item.fields)
            form?.fields?.forEach { field -> field.defaultValue?.let { put(field.id, it) } }
        }
    }
    var sending by remember(item.id) { mutableStateOf(false) }
    var error by remember(item.id) { mutableStateOf<String?>(null) }
    var previousDecision by remember(item.id) { mutableStateOf<Boolean?>(null) }
    var preview by remember(item.id) { mutableStateOf<JSONObject?>(null) }
    var previewError by remember(item.id) { mutableStateOf(false) }
    var previewAttempt by remember(item.id) { mutableIntStateOf(0) }
    var loginOpened by rememberSaveable(item.id) { mutableStateOf(false) }
    val browser = LocalUriHandler.current
    LaunchedEffect(model, item.id, previewAttempt, model.connected) {
        if (!item.forgetMemory) return@LaunchedEffect
        preview = null
        previewError = !model.connected
        if (!model.connected) return@LaunchedEffect
        try {
            preview = model.resource("api/approvals/${item.id}/memory").takeIf { memory ->
                memory.string("title") != null && memory.string("content") != null
            }
            previewError = preview == null
        } catch (failure: Exception) {
            if (failure is CancellationException) throw failure
            previewError = true
        }
    }
    val question = item.question || form != null
    val canSend = model.connected && !sending
    val canApprove = canSend && item.canApprove(preview != null, loginOpened)
    val submit: (Boolean) -> Unit = { decision ->
        if (canSend && (!decision || canApprove)) {
            previousDecision = decision
            sending = true
            error = null
            model.resolve(item, decision, if (decision) values.toMap() else emptyMap()) {
                sending = false
                error = it
                if (it == null) close()
            }
        }
    }
    val title = when {
        item.forgetMemory -> "遗忘记忆"
        question -> "回复助手"
        login != null -> "登录请求"
        else -> "审批请求"
    }
    Sheet(title, { if (!sending) close() }) {
        Text(item.summary, style = MaterialTheme.typography.titleMedium)
        if (item.detail.isNotBlank()) SelectionContainer { Text(item.detail) }
        if (item.forgetMemory) {
            val memory = preview
            when {
                memory != null -> {
                    Text(memory.text("title"), style = MaterialTheme.typography.titleMedium)
                    SelectionContainer { Text(memory.text("content")) }
                }
                previewError -> RetryRow("无法读取待遗忘的记忆。", "重试") { previewAttempt++ }
                else -> Text("正在加载记忆…")
            }
        }
        blocked?.let { Text(it.reason) }
        login?.let {
            Text(it.url.host.orEmpty())
            OutlinedButton({
                try {
                    browser.openUri(it.url.toASCIIString())
                    loginOpened = true
                } catch (_: IllegalArgumentException) {
                    error = "无法打开登录地址"
                }
            }, enabled = canSend, colors = neutralOutlineColors()) { Text("打开登录") }
        }
        if (source != null) SheetLink("回到原会话") { source() }
        for (field in form?.fields.orEmpty()) ApprovalFieldInput(field, values[field.id], canSend) { values[field.id] = it }
        for (field in item.fields.keys) OutlinedTextField(values[field] as? String ?: "", { values[field] = it },
            Modifier.fillMaxWidth(), label = { Text(field) }, enabled = canSend)
        error?.let { detail ->
            if (previousDecision == null) Text(detail, color = MaterialTheme.colorScheme.error)
            else RetryRow(detail, "重试") { previousDecision?.let(submit) }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            FilledTonalButton({ submit(false) }, enabled = canSend) { Text(if (question || login != null) "取消请求" else "拒绝") }
            if (blocked == null) Button({ submit(true) }, enabled = canApprove, colors = inverseButtonColors()) {
                Text(if (sending) "提交中…" else if (question) "提交回答" else if (login != null) "继续" else "批准")
            }
        }
    }
}

@Composable
private fun ApprovalFieldInput(field: ApprovalField, value: Any?, enabled: Boolean, change: (Any) -> Unit) {
    if (field.description != null && field.description != field.label) Text(field.description, style = MaterialTheme.typography.bodySmall)
    when (field.kind) {
        "boolean" -> {
            Text(field.label)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                FilterChip(value == true, { change(true) }, { Text("是") }, enabled = enabled)
                FilterChip(value == false, { change(false) }, { Text("否") }, enabled = enabled)
            }
        }
        "choice", "choices" -> {
            Text(field.label)
            val selected = (value as? List<*>)?.filterIsInstance<String>().orEmpty()
            for (option in field.choices) {
                val hit = if (field.kind == "choices") option.value in selected else value == option.value
                FilterChip(hit, {
                    change(if (field.kind == "choice") option.value else if (hit) selected - option.value else selected + option.value)
                }, { Text(listOfNotNull(option.label, option.description).joinToString(" · ")) }, enabled = enabled)
            }
            if (field.allowOther) ApprovalTextInput(field, value, enabled, change)
        }
        else -> ApprovalTextInput(field, value, enabled, change)
    }
}

@Composable
private fun ApprovalTextInput(field: ApprovalField, value: Any?, enabled: Boolean, change: (Any) -> Unit) {
    val keyboard = when {
        field.secret -> KeyboardType.Password
        field.kind == "integer" -> KeyboardType.Number
        field.kind == "number" -> KeyboardType.Decimal
        else -> KeyboardType.Text
    }
    OutlinedTextField(value?.toString().orEmpty(), { change(it) }, Modifier.fillMaxWidth(),
        label = { Text(field.label) }, enabled = enabled, keyboardOptions = KeyboardOptions(keyboardType = keyboard),
        visualTransformation = if (field.secret) PasswordVisualTransformation() else VisualTransformation.None)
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
        }, enabled = title.isNotBlank() && description.isNotBlank() && !sending, colors = inverseButtonColors()) { Text("创建任务") }
    }
}

@Composable
internal fun Choice(label: String, options: List<Pair<String, String>>, value: String,
    asRow: Boolean = false, change: (String) -> Unit) {
    var open by remember { mutableStateOf(false) }
    val choice = options.find { it.first == value }?.second
    Box(contentAlignment = Alignment.CenterEnd) {
        if (asRow) PhoneRow(label, value = choice, compact = true, enabled = options.isNotEmpty()) { open = true }
        else OutlinedButton({ open = true }, enabled = options.isNotEmpty(), colors = neutralOutlineColors()) {
            Text(choice ?: label)
            MobileIcon(R.drawable.kubai_chevron_right, 24.dp)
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
    var data by remember(model, path, query) { mutableStateOf<JSONObject?>(null) }
    var loading by remember(model, path, query) { mutableStateOf(path != null) }
    var error by remember(model, path, query) { mutableStateOf<String?>(null) }
    var status by remember(model, path, query) { mutableStateOf<Int?>(null) }
    var retry by remember(model, path, query) { mutableIntStateOf(0) }
    LaunchedEffect(model, path, query, revision, retry, model.connected, model.resourceRevision) {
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
internal fun rememberCachedResource(
    model: Workbench, cacheKey: String, path: String?, revision: String = "", query: Map<String, String> = emptyMap(),
): Resource {
    var data by remember(model, cacheKey, path, query) { mutableStateOf<JSONObject?>(null) }
    var loading by remember(model, cacheKey, path, query) { mutableStateOf(path != null) }
    var error by remember(model, cacheKey, path, query) { mutableStateOf<String?>(null) }
    var status by remember(model, cacheKey, path, query) { mutableStateOf<Int?>(null) }
    var retry by remember(model, cacheKey, path, query) { mutableIntStateOf(0) }
    LaunchedEffect(model, cacheKey, path, query, revision, retry, model.connected, model.resourceRevision) {
        if (path == null) return@LaunchedEffect
        if (data == null) {
            model.readCachedMeta(cacheKey)?.let { cached -> data = cached }
        }
        if (!model.connected) {
            loading = false
            return@LaunchedEffect
        }
        loading = true
        error = null
        status = null
        try {
            val fresh = model.resource(path, query)
            data = fresh
            model.writeCachedMeta(cacheKey, fresh)
        } catch (failure: Exception) {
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
