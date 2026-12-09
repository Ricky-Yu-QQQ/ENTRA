package dev.entra.entra_client

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.DateRange
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material.icons.automirrored.outlined.List
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.Star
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
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import org.json.JSONObject

@Composable
internal fun ProfilePage(
    model: Workbench, chat: ChatKey, snackbar: SnackbarHostState, download: (JSONObject) -> Unit,
    jump: (String) -> Unit, close: () -> Unit,
) {
    val navigation = LocalWorkbenchNavigation.current
    val bot = model.bot(chat)
    val group = model.group(chat).takeIf { chat.group }
    val tabs = if (chat.group) navigation.channelTabs else navigation.assistantTabs
    var tab by rememberSaveable { mutableStateOf(tabs.first().id) }
    var section by rememberSaveable { mutableStateOf<String?>(null) }
    val entry = navigation.assistant.find { it.id == section }
    val focus = LocalFocusManager.current
    val back: () -> Unit = {
        focus.clearFocus()
        if (entry != null) section = null else close()
    }
    BackHandler(onBack = back)
    val detailScroll = rememberScrollState()
    Scaffold(containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = { MobilePageHeader(entry?.label ?: if (chat.group) "群聊资料" else "助手资料", back) }) { padding ->
        Box(Modifier.fillMaxSize().padding(padding).pointerInput(focus) {
            detectTapGestures { focus.clearFocus() }
        }) {
            when {
                entry != null && bot != null -> key(entry.id) {
                    AssistantResourcePage(model, bot, entry.id) { target ->
                        section = null
                        model.open(model.source(target))
                        close()
                    }
                }
                bot != null && !chat.group -> Column(Modifier.fillMaxSize().verticalScroll(detailScroll)
                    .padding(horizontal = 16.dp, vertical = 16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                    AssistantProfileHeader(model, bot)
                    CompactTabs(tabs, tab, { focus.clearFocus(); tab = it }, Modifier.align(Alignment.CenterHorizontally))
                    if (tab == "files") AssistantFiles(model, bot, download)
                    else AssistantInfo(model, bot, navigation.assistant) {
                        focus.clearFocus()
                        section = it
                    }
                }
                group != null -> Column(Modifier.fillMaxSize().verticalScroll(detailScroll)
                    .padding(horizontal = 16.dp, vertical = 16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                    GroupProfile(model, group, tabs, tab, { tab = it }, chat, download, jump, close)
                }
                else -> EmptyState("资料暂不可用", "等待工作区同步。")
            }
        }
    }
}

@Composable
private fun AssistantProfileHeader(model: Workbench, bot: Bot) {
    var appearance by rememberSaveable(bot.id) { mutableStateOf(false) }
    val running = model.assistantRunning(bot.id)
    val focus = LocalFocusManager.current
    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Box(Modifier.clip(CircleShape).clickable(role = Role.Button) { focus.clearFocus(); appearance = true }
            .semantics { contentDescription = "编辑助手形象" }.padding(3.dp)) {
            BotAvatar(bot, 96.dp)
        }
        EditableBotName(model, bot.id, bot.name)
        Text(when {
            running -> "运行中"
            bot.status == "paused" -> "暂停"
            else -> "空闲"
        }, color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
    }
    if (appearance) BotAppearanceSheet(model, bot) { appearance = false }
}

@Composable
private fun AssistantInfo(model: Workbench, bot: Bot, sections: List<WorkbenchEntry>, open: (String) -> Unit) {
    val running = model.assistantRunning(bot.id)
    var runtime by rememberSaveable(bot.id) { mutableStateOf(false) }
    val focus = LocalFocusManager.current
    Panel {
        DetailRow("运行时与模型", model.runtimeTitle(bot), Icons.Outlined.Settings, enabled = !running) {
            focus.clearFocus()
            model.requestProviders()
            runtime = true
        }
        if (bot.role.isNotBlank() && bot.role != "Assistant") {
            PanelDivider()
            DetailRow("角色", bot.role)
        }
        val paths = (listOf(bot.workspace) + model.threads.filter { it.botId == bot.id }.map { it.workspace })
            .filter(String::isNotBlank).distinct()
        if (paths.isNotEmpty()) {
            PanelDivider()
            Directories(paths, defaultPath = bot.workspace)
        }
    }
    Panel {
        for ((index, entry) in sections.withIndex()) {
            if (index > 0) PanelDivider()
            val icon = when (entry.id) {
                "tasks" -> Icons.AutoMirrored.Outlined.List
                "automations" -> Icons.Outlined.DateRange
                "memory" -> Icons.Outlined.Info
                "dream" -> Icons.Outlined.Check
                "skills" -> Icons.Outlined.Star
                else -> Icons.AutoMirrored.Outlined.List
            }
            DetailRow(entry.label, icon = icon) { open(entry.id) }
        }
    }
    TextButton({ model.pin(bot) }) {
        Text(if (model.pinned(bot)) "取消置顶助手" else "置顶助手")
    }
    if (runtime) RuntimeSheet(model, bot) { runtime = false }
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
            }.semantics { contentDescription = "编辑名称" }.padding(vertical = 7.dp, horizontal = 10.dp),
            style = MaterialTheme.typography.headlineSmall)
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
    DetailRow("工作目录", if (expanded) "收起" else "${paths.size} 个目录") {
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
            TextButton({ clipboard.setText(AnnotatedString(path)) }, Modifier.semantics { contentDescription = "复制路径" }) {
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
            DetailRow(file.text("name"), file.string("conversationTitle").takeUnless { it.isNullOrBlank() } ?: file.string("mimeType")) {
                download(file)
            }
        }
    }
}
