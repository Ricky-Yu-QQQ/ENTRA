package dev.entra.entra_client

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Email
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import okhttp3.HttpUrl

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun WorkbenchScreen(model: Workbench, resumed: Boolean, openLogin: (HttpUrl) -> Boolean) {
    val navigation = LocalWorkbenchNavigation.current
    var page by rememberSaveable { mutableStateOf("chat") }
    var sheet by rememberSaveable { mutableStateOf<String?>(null) }
    var settings by rememberSaveable { mutableStateOf<String?>(null) }
    var newMenu by remember { mutableStateOf(false) }
    val credentials = model.credentials
    val savedPages = rememberSaveableStateHolder()
    val selected = model.selectedWorkbench
    val active = selected.activeChat
    val snackbar = remember { SnackbarHostState() }
    val drawer = rememberDrawerState(DrawerValue.Closed)
    val scope = rememberCoroutineScope()
    val closeDrawer: () -> Unit = { scope.launch { drawer.close() } }
    val openDrawer: () -> Unit = { scope.launch { drawer.open() } }
    val pageBack = { page = "chat" }
    val notices = if (selected.notice != null) selected else model
    LaunchedEffect(notices, notices.notice) {
        notices.notice?.let {
            snackbar.showSnackbar(it)
            notices.clearNotice()
        }
    }
    val update = model.updates.release
    val updateNotice = update?.let { stringResource(R.string.update_available, it.name) }
    val viewUpdate = stringResource(R.string.update_view)
    LaunchedEffect(resumed, update?.code, settings, sheet) {
        if (!resumed || sheet != null || update == null || updateNotice == null || settings != null ||
            model.updates.announced == update.code) return@LaunchedEffect
        val result = snackbar.showSnackbar(updateNotice, viewUpdate, withDismissAction = true, duration = SnackbarDuration.Long)
        model.updates.announce(update.code)
        if (result == SnackbarResult.ActionPerformed) settings = "updates"
    }
    BackHandler(credentials != null && (drawer.isOpen || active != null || page != "chat")) {
        when {
            drawer.isOpen -> closeDrawer()
            page != "chat" -> pageBack()
            else -> selected.leave()
        }
    }

    if (credentials == null) {
        if (model.busy && model.pairingProgress == null) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
            return
        }
        LaunchedEffect(Unit) {
            page = "chat"
            sheet = null
            settings = null
            newMenu = false
            drawer.snapTo(DrawerValue.Closed)
        }
        PairingScreen(model, openLogin)
        return
    }
    when (sheet) {
        "assistant" -> {
            NewAssistantPage(model.creationWorkbench) { sheet = null }
            return
        }
        "channel" -> {
            NewChannelPage(model.creationWorkbench) { sheet = null }
            return
        }
    }

    val conversation: @Composable (ChatKey) -> Unit = { chat ->
        savedPages.SaveableStateProvider("chat:${selected.hostKey}:${chat.group}:${chat.id}") {
            ChatScreen(selected, chat, snackbar)
        }
    }
    val colors = MaterialTheme.colorScheme
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val wide = maxWidth >= 840.dp
        val drawerWidth = (maxWidth * .85f).coerceAtMost(360.dp)
        if (active != null && !wide) conversation(active)
        else ModalNavigationDrawer(
            drawerState = drawer,
            gesturesEnabled = active == null && page == "chat",
            scrimColor = Color.Black.copy(alpha = .62f),
            drawerContent = {
                ModalDrawerSheet(modifier = Modifier.width(drawerWidth), drawerContainerColor = Color.Transparent,
                    drawerShape = RoundedCornerShape(topEnd = 16.dp, bottomEnd = 16.dp), windowInsets = WindowInsets(0)) {
                    WorkspaceDrawer(model, closeDrawer) { target ->
                        closeDrawer()
                        if (target == "preferences") settings = "" else page = target
                    }
                }
            },
        ) {
            Row(Modifier.fillMaxSize()) {
                Scaffold(
                    modifier = if (wide && active != null) Modifier.width(332.dp) else Modifier.weight(1f),
                    containerColor = if (page == "chat") colors.background else colors.surface,
                    snackbarHost = { if (active == null) SnackbarHost(snackbar) },
                    topBar = {
                        if (page == "chat") {
                            Row(Modifier.statusBarsPadding().fillMaxWidth().height(60.dp).padding(horizontal = 14.dp),
                                horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                                HeaderButton("打开工作区", openDrawer) { SidebarIcon() }
                                Text(navigation.conversations.first { it.id == "chat" }.label, Modifier.weight(1f),
                                    style = MaterialTheme.typography.titleLarge)
                                HeaderButton("新建会话", Icons.Outlined.Add, { newMenu = true })
                            }
                        } else {
                            val entry = navigation.workspace.find { it.id == page }
                            MobilePageHeader(entry?.label.orEmpty(), pageBack)
                        }
                    },
                ) { padding ->
                    Column(Modifier.fillMaxSize().padding(padding)) {
                        if (page == "chat") {
                            WorkspaceConnectionRow(model.workspaceConnection, model::reconnect)
                            if (model.connected) {
                                model.issue?.let { RetryRow(it, "重试", model::refresh) }
                            }
                        }
                        savedPages.SaveableStateProvider(page) {
                            when (page) {
                                "chat" -> AssistantList(model, active)
                                "routines" -> RoutinesPage(model)
                                "outcomes" -> OutcomesPage(model)
                                else -> EmptyState("此页面不可用", "")
                            }
                        }
                    }
                }
                if (active != null && wide) {
                    VerticalDivider(color = colors.outlineVariant)
                    Box(Modifier.weight(1f).fillMaxHeight()) { conversation(active) }
                }
            }
        }
    }

    settings?.let { PhoneSettings(model, openLogin, it) { settings = null } }
    if (newMenu) CreationMenu(model.creationWorkbench.bots.isNotEmpty(), { newMenu = false }) { group ->
        newMenu = false
        sheet = if (group) "channel" else "assistant"
    }
}

@Composable
private fun AssistantList(model: Workbench, active: ChatKey?) {
    var search by rememberSaveable { mutableStateOf("") }
    val query = search.trim()
    val keyboard = LocalSoftwareKeyboardController.current
    val rows = model.chatWorkbenches.flatMap { owner ->
        val attention = owner.pending.values.map { owner.source(it.conversationId) }.toSet()
        owner.bots.map { bot ->
            val thread = owner.sidebarThread(bot.id)
            val chat = thread?.let { ChatKey(it.id) }
            AssistantRow(owner, bot.name, owner.preview(thread), thread?.updated.orEmpty(),
                bot, null, chat, unread = owner.assistantUnread(bot.id), pinned = owner.pinned(bot),
                running = owner.assistantRunning(bot.id), needsAttention = attention.any { owner.bot(it)?.id == bot.id })
        } + owner.groups.map { group ->
            val chat = ChatKey(group.id, true)
            AssistantRow(owner, group.name, owner.preview(group), group.updated, null, group, chat,
                unread = owner.groupUnread(group), running = owner.groupReplies(chat).isNotEmpty(), needsAttention = chat in attention)
        }
    }.filter {
        query.isBlank() || it.name.contains(query, ignoreCase = true) || it.preview.contains(query, ignoreCase = true) ||
            it.owner.hostLabel?.contains(query, ignoreCase = true) == true
    }.sortedWith(compareByDescending<AssistantRow> { it.pinned }.thenByDescending { it.updated })
    val selectedChat = active ?: model.selectedWorkbench.lastOpenedChat
    val colors = MaterialTheme.colorScheme
    Column(Modifier.fillMaxSize().imePadding()) {
        LazyColumn(Modifier.weight(1f).fillMaxWidth(), contentPadding = PaddingValues(horizontal = 8.dp, vertical = 8.dp)) {
            if (rows.isEmpty() && model.workspaceConnection != WorkspaceConnection.Connecting) item {
                val title = when {
                    query.isNotEmpty() -> "没有匹配的会话"
                    model.workspaceConnection == WorkspaceConnection.Offline -> stringResource(R.string.workspace_no_cached_chats)
                    else -> "暂无会话"
                }
                EmptyState(title, "")
            }
            items(rows, key = { "${it.owner.hostKey}:${it.group != null}:${it.bot?.id ?: it.group?.id}" }) { row ->
                val selected = row.owner === model.selectedWorkbench && row.chat != null && row.chat == selectedChat
                Row(Modifier.fillMaxWidth().heightIn(min = 66.dp).clip(RoundedCornerShape(12.dp))
                    .background(if (selected) colors.surfaceContainer else Color.Transparent)
                    .clickable(role = Role.Button) {
                        keyboard?.hide()
                        if (row.chat != null) row.owner.open(row.chat) else row.bot?.let(row.owner::open)
                    }
                    .padding(horizontal = 9.dp, vertical = 9.dp), verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(11.dp)) {
                    if (row.bot != null) BotAvatar(row.bot, 44.dp)
                    else GroupAvatar(row.owner.groupMembers(row.group), 44.dp)
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                            Text(row.name, Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis,
                                style = MaterialTheme.typography.titleMedium)
                            Text(shortTime(row.updated), style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant)
                        }
                        row.owner.hostLabel?.let { host ->
                            val connection = row.owner.workspaceConnection
                            val status = when {
                                connection == model.workspaceConnection -> host
                                connection == WorkspaceConnection.Connecting -> stringResource(R.string.workspace_host_connecting, host)
                                connection == WorkspaceConnection.Offline -> stringResource(R.string.workspace_host_offline, host)
                                else -> host
                            }
                            Text(status, maxLines = 1, overflow = TextOverflow.Ellipsis,
                                style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant)
                        }
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(row.preview.replace(leadingMarkdown, "").replace(previewWhitespace, " ").trim().ifBlank { "暂无消息" },
                                Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis, color = colors.onSurfaceVariant,
                                style = MaterialTheme.typography.bodyMedium)
                            if (row.needsAttention || row.unread || row.running) {
                                val color = when {
                                    row.needsAttention -> colors.tertiary
                                    row.unread -> colors.primary
                                    else -> colors.onSurfaceVariant
                                }
                                Box(Modifier.padding(start = 6.dp).size(8.dp).background(color, CircleShape).semantics {
                                    contentDescription = when {
                                        row.needsAttention -> "待处理"
                                        row.unread -> "未读"
                                        else -> "运行中"
                                    }
                                })
                            }
                        }
                    }
                }
            }
        }
        Row(Modifier.padding(start = 14.dp, end = 14.dp, top = 8.dp, bottom = 12.dp).fillMaxWidth()
            .heightIn(min = 46.dp).background(colors.surfaceContainer, CircleShape).padding(horizontal = 14.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Icon(Icons.Outlined.Search, null, Modifier.size(18.dp), tint = colors.onSurfaceVariant)
            BasicTextField(search, { search = it }, Modifier.weight(1f).semantics { contentDescription = "搜索会话" },
                singleLine = true, textStyle = MaterialTheme.typography.bodyMedium.copy(color = colors.onSurface),
                cursorBrush = SolidColor(colors.primary), keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                keyboardActions = KeyboardActions(onSearch = { keyboard?.hide() }), decorationBox = { field ->
                    if (search.isEmpty()) Text("搜索会话", color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
                    field()
                })
        }
    }
}

private data class AssistantRow(
    val owner: Workbench, val name: String, val preview: String, val updated: String,
    val bot: Bot?, val group: Group?, val chat: ChatKey?,
    val unread: Boolean, val pinned: Boolean = false, val running: Boolean, val needsAttention: Boolean,
)

private val leadingMarkdown = Regex("^\\s*(?:#{1,6}|>|[-*+])\\s+")
private val previewWhitespace = Regex("\\s+")

@Composable
internal fun GroupAvatar(members: List<Bot>, size: Dp = 46.dp) {
    Box(Modifier.size(size).background(MaterialTheme.colorScheme.surfaceContainerHigh, CircleShape),
        contentAlignment = Alignment.Center) {
        when (members.size) {
            0 -> Icon(Icons.Outlined.Email, null, Modifier.size(size * .44f), tint = MaterialTheme.colorScheme.onSecondaryContainer)
            1 -> BotAvatar(members.first(), size * .83f)
            else -> {
                Box(Modifier.align(Alignment.TopStart).padding(size * .07f)) { BotAvatar(members[0], size * .58f) }
                Box(Modifier.align(Alignment.BottomEnd).padding(size * .06f)) { BotAvatar(members[1], size * .58f) }
            }
        }
    }
}

internal fun statusText(status: String): String = when (status) {
    "CREATED" -> "待开始"
    "QUEUED" -> "排队中"
    "RUNNING" -> "运行中"
    "WAITING_USER" -> "等候回复"
    "WAITING_APPROVAL" -> "等候审批"
    "WAITING_EXTERNAL" -> "等候外部"
    "RETRYING" -> "正在重试"
    "COMPLETED" -> "已完成"
    "FAILED" -> "失败"
    "CANCELLED" -> "已取消"
    else -> status
}

@Composable
internal fun StatusLabel(status: String) {
    val label = statusText(status)
    Surface(color = MaterialTheme.colorScheme.secondaryContainer, shape = CircleShape) {
        Text(label, Modifier.padding(horizontal = 10.dp, vertical = 5.dp), style = MaterialTheme.typography.labelMedium)
    }
}

@Composable
internal fun EmptyState(title: String, detail: String) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 40.dp),
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(title, style = MaterialTheme.typography.titleMedium)
        if (detail.isNotBlank()) Text(detail, style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
internal fun WorkspaceConnectionRow(state: WorkspaceConnection, retry: () -> Unit) {
    if (state == WorkspaceConnection.Connected) return
    val colors = MaterialTheme.colorScheme
    Surface(color = colors.surfaceContainerLow) {
        Row(Modifier.fillMaxWidth().heightIn(min = 36.dp).padding(start = 16.dp, end = 8.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (state == WorkspaceConnection.Connecting) {
                CircularProgressIndicator(Modifier.size(12.dp), strokeWidth = 1.5.dp)
            }
            Text(stringResource(state.label), Modifier.weight(1f), color = colors.onSurfaceVariant,
                style = MaterialTheme.typography.bodySmall)
            if (state == WorkspaceConnection.Offline) {
                TextButton(retry) { Text(stringResource(R.string.workspace_reconnect)) }
            }
        }
    }
}

@Composable
internal fun RetryRow(detail: String, button: String, retry: () -> Unit) {
    Surface(color = MaterialTheme.colorScheme.errorContainer) {
        Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(detail, Modifier.weight(1f), style = MaterialTheme.typography.bodySmall)
            TextButton(retry) { Text(button) }
        }
    }
}

internal fun shortTime(value: String): String = runCatching {
    val date = Instant.parse(value).atZone(ZoneId.systemDefault())
    val today = java.time.LocalDate.now()
    date.format(DateTimeFormatter.ofPattern(if (date.toLocalDate() == today) "HH:mm" else "M/d"))
}.getOrDefault("")
