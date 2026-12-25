package dev.entra.entra_client

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.json.JSONObject

private val assistantCapabilities = listOf(
    "目标" to listOf("outcomes"),
    "任务" to listOf("tasks"),
    "自动化" to listOf("automations"),
    "记忆与整理" to listOf("memory", "dream"),
    "技能与指令" to listOf("skills", "instructions"),
)

@Composable
internal fun ProfilePage(
    model: Workbench, chat: ChatKey, snackbar: SnackbarHostState, download: (JSONObject) -> Unit,
    workbenches: () -> Unit, initialSection: String? = null, initialRecord: String? = null, close: () -> Unit,
) {
    val navigation = LocalWorkbenchNavigation.current
    val bot = model.bot(chat)
    val group = model.group(chat).takeIf { chat.group }
    val tabs = if (chat.group) navigation.channelTabs else navigation.assistantTabs
    var tab by rememberSaveable { mutableStateOf(tabs.first().id) }
    var capability by rememberSaveable(initialSection) {
        mutableStateOf(initialSection?.let { section -> assistantCapabilities.firstOrNull { section in it.second }?.first })
    }
    var capabilityTab by rememberSaveable(initialSection) { mutableStateOf(initialSection) }
    var pendingRecord by rememberSaveable(initialRecord) { mutableStateOf(initialRecord) }
    var workspaceDefault by rememberSaveable { mutableStateOf(false) }
    var runtime by rememberSaveable { mutableStateOf(false) }
    var menu by remember { mutableStateOf(false) }
    val focus = LocalFocusManager.current
    val back: () -> Unit = {
        focus.clearFocus()
        if (capability != null) capability = null else close()
    }
    val detailScroll = rememberScrollState()
    val title = capability ?: if (chat.group) "群聊资料" else "助手资料"
    val selectedEntries = assistantCapabilities.firstOrNull { it.first == capability }?.second
    val canChangeRuntime = bot != null && model.connected && !model.assistantRunning(bot.id)
    val planning = capability in listOf("任务", "目标", "自动化")
    BackHandler(onBack = back)
    Scaffold(containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            if (!planning) Box(Modifier.statusBarsPadding().fillMaxWidth().heightIn(min = 60.dp).padding(horizontal = 12.dp, vertical = 8.dp)) {
                HeaderButton("返回", back, Modifier.align(Alignment.CenterStart)) {
                    MobileIcon(R.drawable.kubai_arrow_left, 20.dp)
                }
                Text(title, Modifier.align(Alignment.Center).padding(horizontal = 52.dp),
                    style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (bot != null && capability == null) Box(Modifier.align(Alignment.CenterEnd)) {
                    HeaderButton("助手设置", R.drawable.kubai_settings, { menu = true })
                    DropdownMenu(menu, { menu = false }) {
                        DropdownMenuItem(text = { Text("默认模型") }, enabled = canChangeRuntime, onClick = {
                            menu = false
                            runtime = true
                        })
                        DropdownMenuItem(text = { Text(if (model.pinned(bot)) "取消置顶助手" else "置顶助手") }, onClick = {
                            menu = false
                            model.pin(bot)
                        })
                        val side = model.threads.find { it.id == chat.id && it.kind == "side" }
                        if (side != null) DropdownMenuItem(
                            text = { Text(if (side.archived) "恢复工作台" else "归档工作台") },
                            enabled = model.connected && !model.isRunning(chat), onClick = {
                                menu = false
                                model.setWorkspaceArchive(chat, archived = !side.archived, applied = close)
                            })
                        if (side?.workspaceOrigin == "bot") side.autoArchive?.let { enabled ->
                            DropdownMenuItem(text = { Text(if (enabled) "保留工作台" else "启用自动归档") },
                                enabled = model.connected, onClick = {
                                    menu = false
                                    model.setWorkspaceArchive(chat, archived = if (enabled) false else null, autoArchive = !enabled)
                                })
                        }
                    }
                }
            }
        },
    ) { padding ->
        Box(Modifier.fillMaxSize().padding(padding).pointerInput(focus) {
            detectTapGestures { focus.clearFocus() }
        }) {
            when {
                selectedEntries != null && bot != null -> {
                    val entries = navigation.assistant.filter { it.id in selectedEntries }
                    val selected = entries.find { it.id == capabilityTab } ?: entries.first()
                    Column(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
                        if (entries.size > 1) CompactTabs(entries, selected.id, { capabilityTab = it }, Modifier.padding(vertical = 4.dp))
                        key(selected.id) {
                            AssistantResourcePage(model, bot, selected.id, pendingRecord, back) { owner, target, messageId ->
                                capability = null
                                owner.openResult(target, messageId)
                                close()
                            }
                        }
                    }
                }
                bot != null && !chat.group -> Column(Modifier.fillMaxSize().imePadding().verticalScroll(detailScroll)
                    .padding(start = 12.dp, end = 12.dp, top = 4.dp, bottom = 20.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    AssistantProfileHeader(model, bot)
                    CompactTabs(tabs, tab, { focus.clearFocus(); tab = it }, Modifier.align(Alignment.CenterHorizontally))
                    if (tab == "files") AssistantFiles(model, bot, download)
                    else AssistantInfo(model, bot, chat, canChangeRuntime, { runtime = true }, { workspaceDefault = true }, workbenches) { label ->
                        focus.clearFocus()
                        capabilityTab = null
                        pendingRecord = null
                        capability = label
                    }
                }
                group != null -> Column(Modifier.fillMaxSize().imePadding().verticalScroll(detailScroll)
                    .padding(horizontal = 12.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
                    GroupProfile(model, group, tabs, tab, { tab = it }, chat, download, close)
                }
                else -> EmptyState("资料暂不可用", "等待工作区同步。")
            }
        }
    }
    if (workspaceDefault && bot != null) RuntimeSheet(model, bot, workspaceDefault = true) { workspaceDefault = false }
    if (runtime && bot != null) RuntimeSheet(model, bot) { runtime = false }
}

@Composable
private fun AssistantProfileHeader(model: Workbench, bot: Bot) {
    var appearance by rememberSaveable(bot.id) { mutableStateOf(false) }
    val focus = LocalFocusManager.current
    val state = when {
        !model.connected -> stringResource(model.workspaceConnection.label)
        model.assistantRunning(bot.id) -> "运行中"
        bot.status == "paused" -> "暂停"
        else -> "空闲"
    }
    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Box(Modifier.clickable(role = Role.Button) { focus.clearFocus(); appearance = true }
            .semantics { contentDescription = "编辑助手形象" }) {
            BotAvatar(bot, 64.dp, model.avatarState(bot), animate = true)
        }
        EditableBotName(model, bot.id, bot.name)
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            ConnectionDot(model.connected)
            Text(listOfNotNull(state, model.displayHost).joinToString(" · "),
                color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.labelSmall)
        }
    }
    if (appearance) BotAppearanceSheet(model, bot) { appearance = false }
}

@Composable
private fun AssistantInfo(
    model: Workbench, bot: Bot, chat: ChatKey, canChangeRuntime: Boolean,
    openRuntime: () -> Unit, openDefault: () -> Unit, workbenches: () -> Unit, open: (String) -> Unit,
) {
    val sides = model.workspaces(bot.id).filterNot(Thread::archived)
    val running = if (model.connected) sides.count { model.isRunning(ChatKey(it.id)) } else 0
    val current = model.threads.find { it.id == chat.id && it.kind == "side" && it.botId == bot.id }
    val directory = bot.workspace.replace('\\', '/').trimEnd('/').substringAfterLast('/')
    PhoneSection("当前工作台") {
        PhoneRow(current?.title ?: directory.takeUnless { it.isBlank() || it == bot.id } ?: "主聊天",
            detail = if (running > 0) "$running 个后台工作台运行中" else "${sides.size} 个后台工作台",
            leading = { MobileIcon(R.drawable.kubai_waypoints, tint = MaterialTheme.colorScheme.primary) },
            titleLines = 1, click = workbenches)
    }
    PhoneSection("环境与模型") {
        PhoneRow("所在主机", value = model.displayHost ?: "等待同步", compact = true)
        PanelDivider()
        PhoneRow("运行时", value = providerLabel(bot.provider), leading = { RuntimeBadge(bot.provider) })
        PanelDivider()
        PhoneRow("默认模型", value = bot.model.ifBlank { "默认" }, enabled = canChangeRuntime, compact = true, click = openRuntime)
        if (bot.provider != "external-dot-mcp") {
            PanelDivider()
            PhoneRow("新工作区默认模型", value = bot.workspaceRuntime?.modelName ?: "未设置",
                enabled = model.connected, compact = true, click = openDefault)
        }
        if (bot.role.isNotBlank() && bot.role != "Assistant") {
            PanelDivider()
            PhoneRow("角色", value = bot.role, compact = true)
        }
    }
    val paths = (listOf(bot.workspace) + model.threads.filter { it.botId == bot.id }.map { it.workspace })
        .filter(String::isNotBlank).distinct()
    val taskCount = model.tasks.count { it.text("agentId") == bot.id && it.taskDisplayStatus() !in setOf("COMPLETED", "FAILED", "CANCELLED") }
    val query = mapOf("agentId" to bot.id)
    val goals = if (model.connected) rememberResource(model, "api/outcomes", query = query).data else null
    val rules = if (model.connected) rememberResource(model, "api/routines", query = query).data else null
    PhoneSection("工作区与能力") {
        Directories(paths, bot.workspace)
        PanelDivider()
        assistantCapabilities.forEach { (label, sections) ->
            val icon = when (sections.first()) {
                "outcomes" -> R.drawable.kubai_target
                "tasks" -> R.drawable.kubai_list_check
                "automations" -> R.drawable.kubai_calendar_clock
                "memory" -> R.drawable.kubai_database
                else -> R.drawable.kubai_sparkles
            }
            val count = when (sections.first()) {
                "outcomes" -> goals?.optJSONArray("outcomes")?.length()
                "tasks" -> taskCount
                "automations" -> rules?.optJSONArray("routines")?.length()
                else -> null
            }
            PhoneRow(label, icon = icon, value = count?.takeIf { it > 0 }?.toString(), compact = true) { open(label) }
            if (label != assistantCapabilities.last().first) PanelDivider()
        }
    }
}

@Composable
private fun EditableBotName(model: Workbench, id: String, value: String) {
    var editing by rememberSaveable(id) { mutableStateOf(false) }
    var input by rememberSaveable(id) { mutableStateOf(value) }
    var busy by remember(id) { mutableStateOf(false) }
    var error by remember(id) { mutableStateOf<String?>(null) }
    var wasFocused by remember(editing) { mutableStateOf(false) }
    if (!editing) {
        Text(value, Modifier.clip(MaterialTheme.shapes.small)
            .clickable(enabled = !busy, role = Role.Button) {
                if (error == null) input = value
                editing = true
            }.semantics { contentDescription = "编辑名称" }.padding(vertical = 4.dp, horizontal = 8.dp),
            style = MaterialTheme.typography.titleLarge)
    } else {
        val focus = remember { FocusRequester() }
        val focusManager = LocalFocusManager.current
        val keyboard = LocalSoftwareKeyboardController.current
        OutlinedTextField(input, { input = it.take(160) },
            Modifier.fillMaxWidth().focusRequester(focus).onFocusChanged {
                if (it.isFocused) wasFocused = true
                else if (wasFocused && editing) {
                    editing = false
                    val next = input.trim()
                    if (next.isBlank()) error = "名称不能为空"
                    else if (next != value) {
                        busy = true
                        error = null
                        model.mutate("api/agents/$id", json("name" to next), method = "PATCH",
                            done = { busy = false }, onError = { error = it }) { model.acceptBot(it) }
                    } else error = null
                }
            }, label = { Text("名称") }, singleLine = true,
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
            keyboardActions = KeyboardActions(onDone = { focusManager.clearFocus() }))
        LaunchedEffect(Unit) {
            focus.requestFocus()
            keyboard?.show()
        }
    }
    error?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
}

@Composable
private fun Directories(paths: List<String>, defaultPath: String) {
    var expanded by rememberSaveable { mutableStateOf(false) }
    val clipboard = LocalClipboardManager.current
    val focus = LocalFocusManager.current
    PhoneRow("工作目录", value = if (expanded) "收起" else if (paths.isEmpty()) "暂无目录" else null,
        leading = { MobileIcon(R.drawable.kubai_folder, tint = MaterialTheme.colorScheme.onSurfaceVariant) },
        enabled = paths.isNotEmpty(), compact = true) {
        focus.clearFocus()
        expanded = !expanded
    }
    if (expanded) for (path in paths) {
        Row(Modifier.fillMaxWidth().padding(start = 14.dp, end = 8.dp, bottom = 8.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(if (path == defaultPath) "默认目录" else "会话目录", style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant)
                SelectionContainer { Text(path, style = MaterialTheme.typography.bodyMedium) }
            }
            TextButton({ clipboard.setText(AnnotatedString(path)) }, Modifier.semantics { contentDescription = "复制路径" }, colors = neutralTextColors()) {
                Text("复制")
            }
        }
    }
}

@Composable
private fun AssistantFiles(model: Workbench, bot: Bot, download: (JSONObject) -> Unit) {
    val files = rememberResource(model, "api/agents/${bot.id}/artifacts")
    var filter by rememberSaveable { mutableStateOf("all") }
    fun media(file: JSONObject) = file.text("mimeType").substringBefore('/') in setOf("image", "audio", "video")
    val records = files.data?.objects("artifacts").orEmpty()
    val filtered = records.filter { filter == "all" || media(it) == (filter == "media") }
    CompactTabs(listOf(WorkbenchEntry("all", "全部"), WorkbenchEntry("media", "媒体"), WorkbenchEntry("files", "文件")),
        filter, { filter = it })
    ResourceFeedback(files)
    if (files.data != null && filtered.isEmpty()) EmptyState("暂无附件", "")
    if (filtered.isNotEmpty()) Panel {
        for ((index, file) in filtered.withIndex()) {
            if (index > 0) PanelDivider()
            if (file.previewImage()) MessageAttachment(model, file, download, compact = true)
            else DetailRow(file.text("name"), file.string("conversationTitle") ?: file.string("mimeType")) { download(file) }
        }
    }
}
