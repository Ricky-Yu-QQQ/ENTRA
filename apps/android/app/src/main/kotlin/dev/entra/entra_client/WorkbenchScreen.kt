package dev.entra.entra_client

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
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
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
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
    var workbenchHost by rememberSaveable { mutableStateOf<String?>(null) }
    var workbenchBot by rememberSaveable { mutableStateOf<String?>(null) }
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
    val pageBack = {
        workbenchHost = null
        workbenchBot = null
        page = "chat"
    }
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
            workbenchHost = null
            workbenchBot = null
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
            NewAssistantPage(model) { sheet = null }
            return
        }
        "channel" -> {
            NewChannelPage(model.creationWorkbench) { sheet = null }
            return
        }
    }

    val workbenchOwner = model.chatWorkbenches.find { it.hostKey == workbenchHost }
    val workbenchAssistant = workbenchOwner?.bots?.find { it.id == workbenchBot }
    if (page == "workbenches" && workbenchOwner != null && workbenchAssistant != null) {
        BotWorkspacesPage(workbenchOwner, workbenchAssistant, active.takeIf { selected === workbenchOwner },
            snackbar, back = { workbenchHost = null; workbenchBot = null }, open = {
                workbenchHost = null
                workbenchBot = null
                page = "chat"
            })
        return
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
        val splitChat = wide && active != null && page == "chat"
        if (active != null && !wide && page == "chat") conversation(active)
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
                    modifier = (if (splitChat) Modifier.width(332.dp) else Modifier.weight(1f)).imePadding(),
                    containerColor = if (page == "chat") colors.surfaceContainerLow else colors.surface,
                    snackbarHost = { if (active == null) SnackbarHost(snackbar) },
                    topBar = {
                        if (page == "chat") {
                            HomeHeader(model, openWorkbenches = { page = "workbenches" }, create = { newMenu = true })
                        } else {
                            val title = when (page) {
                                "workbenches" -> "工作台"
                                "a2ui" -> navigation.settings.first { it.id == "a2ui" }.label
                                else -> navigation.workspace.find { it.id == page }?.label.orEmpty()
                            }
                            MobilePageHeader(title, pageBack)
                        }
                    },
                    bottomBar = {
                        if (page == "chat") HomeDock(openDrawer) { settings = "" }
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
                                "workbenches" -> WorkspaceBotList(model) { owner, bot ->
                                    workbenchHost = owner.hostKey
                                    workbenchBot = bot.id
                                }
                                "a2ui" -> MobileInterfaceCatalog()
                                "routines" -> RoutinesPage(model)
                                "outcomes" -> OutcomesPage(model)
                                else -> EmptyState("此页面不可用", "")
                            }
                        }
                    }
                }
                if (splitChat) {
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
private fun HomeHeader(model: Workbench, openWorkbenches: () -> Unit, create: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val running = model.chatWorkbenches.sumOf { owner -> owner.bots.count { owner.assistantRunning(it.id) } }
    Row(Modifier.statusBarsPadding().fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 16.dp, bottom = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        Text("助手", style = MaterialTheme.typography.titleLarge)
        if (running > 0) Surface(shape = CircleShape, color = colors.surfaceContainer,
            border = BorderStroke(1.dp, colors.outlineVariant),
            modifier = Modifier.semantics { contentDescription = "$running 个助手运行中" }) {
            Row(Modifier.padding(horizontal = 8.dp, vertical = 2.dp), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                Icon(Icons.Outlined.Refresh, null, Modifier.size(14.dp), tint = colors.primary)
                MonoLabel(running.toString(), color = colors.onSurface)
            }
        }
        Spacer(Modifier.weight(1f))
        HeaderButton("后台工作台", openWorkbenches) { MobileIcon(R.drawable.ic_mobile_grid) }
        HeaderButton("新建会话", Icons.Outlined.Add, create, accent = true)
    }
}

@Composable
private fun HomeDock(openWorkspace: () -> Unit, openSettings: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Column(Modifier.background(colors.surfaceContainerLow)) {
        HorizontalDivider(color = colors.outlineVariant)
        Row(Modifier.navigationBarsPadding().fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Row(Modifier.clip(CircleShape).clickable(role = Role.Button, onClick = openWorkspace)
                .semantics { contentDescription = "ENTRA 工作区" }.padding(horizontal = 4.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                BrandWell(28.dp, 23.dp)
                EntraWordmark()
            }
            Spacer(Modifier.weight(1f))
            HeaderButton("设置", Icons.Outlined.Settings, openSettings, filled = false)
        }
    }
}

private enum class AssistantFilter(val label: String) { All("全部"), Running("运行中"), Unread("未读"), Groups("群聊") }

@Composable
private fun AssistantList(model: Workbench, active: ChatKey?) {
    var search by rememberSaveable { mutableStateOf("") }
    var filter by rememberSaveable { mutableStateOf(AssistantFilter.All) }
    var focused by remember { mutableStateOf(false) }
    val query = search.trim()
    val keyboard = LocalSoftwareKeyboardController.current
    val rows = model.chatWorkbenches.flatMap { owner ->
        val attention = owner.pending.values.map { owner.source(it.conversationId) }.toSet()
        owner.bots.map { bot ->
            val matchingWorkspace = if (query.isBlank()) null else owner.workspaces(bot.id).find {
                !it.archived && (it.title.contains(query, ignoreCase = true) || owner.preview(it).contains(query, ignoreCase = true))
            }
            val thread = matchingWorkspace ?: owner.sidebarThread(bot.id)
            val preview = if (matchingWorkspace == null) owner.preview(thread) else listOfNotNull(
                matchingWorkspace.title, owner.preview(matchingWorkspace).takeIf(String::isNotBlank),
            ).joinToString(" · ")
            AssistantRow(owner, bot.name, preview, thread?.updated.orEmpty(),
                bot, null, thread?.let { ChatKey(it.id) }, unread = owner.assistantUnread(bot.id), pinned = owner.pinned(bot),
                running = owner.assistantRunning(bot.id), needsAttention = attention.any { owner.bot(it)?.id == bot.id })
        } + owner.groups.map { group ->
            val chat = ChatKey(group.id, true)
            AssistantRow(owner, group.name, owner.preview(group), group.updated, null, group, chat,
                unread = owner.groupUnread(group), running = owner.groupReplies(chat).isNotEmpty(), needsAttention = chat in attention)
        }
    }.filter {
        query.isBlank() || it.name.contains(query, ignoreCase = true) || it.preview.contains(query, ignoreCase = true) ||
            it.owner.displayHost?.contains(query, ignoreCase = true) == true
    }.sortedWith(compareByDescending<AssistantRow> { it.pinned }.thenByDescending { it.updated })
    val buckets = mapOf(
        AssistantFilter.All to rows,
        AssistantFilter.Running to rows.filter(AssistantRow::running),
        AssistantFilter.Unread to rows.filter(AssistantRow::unread),
        AssistantFilter.Groups to rows.filter { it.group != null },
    )
    val visible = buckets.getValue(filter)
    val selectedChat = active ?: model.selectedWorkbench.lastOpenedChat
    val colors = MaterialTheme.colorScheme
    Column(Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            val hint = "搜索助手、工作台或消息"
            Row(Modifier.fillMaxWidth().heightIn(min = 44.dp).background(colors.surfaceContainer, CircleShape)
                .border(1.dp, if (focused) colors.primary else colors.outlineVariant, CircleShape).padding(horizontal = 12.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Icon(Icons.Outlined.Search, null, Modifier.size(18.dp), tint = colors.onSurfaceVariant)
                BasicTextField(search, { search = it }, Modifier.weight(1f).onFocusChanged { focused = it.hasFocus }
                    .semantics { contentDescription = hint },
                    singleLine = true, textStyle = MaterialTheme.typography.bodyMedium.copy(color = colors.onSurface),
                    cursorBrush = SolidColor(colors.primary), keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                    keyboardActions = KeyboardActions(onSearch = { keyboard?.hide() }), decorationBox = { field ->
                        if (search.isEmpty()) Text(hint, color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
                        field()
                    })
            }
            Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).selectableGroup().padding(bottom = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                for (choice in AssistantFilter.entries) {
                    val chosen = choice == filter
                    val count = buckets.getValue(choice).size
                    Text("${choice.label} ($count)", Modifier.clip(CircleShape)
                        .background(if (chosen) colors.surfaceContainerHighest else colors.surfaceContainer)
                        .border(1.dp, colors.outlineVariant, CircleShape)
                        .selectable(chosen, role = Role.Tab, onClick = { filter = choice })
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                        color = if (chosen) colors.onSurface else colors.onSurfaceVariant,
                        style = MaterialTheme.typography.labelSmall)
                }
            }
        }
        LazyColumn(Modifier.weight(1f).fillMaxWidth(), contentPadding = PaddingValues(horizontal = 8.dp, vertical = 4.dp)) {
            if (visible.isEmpty() && model.workspaceConnection != WorkspaceConnection.Connecting) item {
                val title = when {
                    query.isNotEmpty() || filter != AssistantFilter.All -> "没有匹配的会话"
                    model.workspaceConnection == WorkspaceConnection.Offline -> stringResource(R.string.workspace_no_cached_chats)
                    else -> "暂无会话"
                }
                EmptyState(title, "")
            }
            items(visible, key = { "${it.owner.hostKey}:${it.group != null}:${it.bot?.id ?: it.group?.id}" }) { row ->
                val selected = row.owner === model.selectedWorkbench && row.chat != null && row.chat == selectedChat
                AssistantListRow(row, selected) {
                    keyboard?.hide()
                    if (row.chat != null) row.owner.open(row.chat) else row.bot?.let(row.owner::open)
                }
                HorizontalDivider(color = colors.outlineVariant)
            }
        }
    }
}

@Composable
private fun AssistantListRow(row: AssistantRow, selected: Boolean, open: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val preview = row.preview.replace(leadingMarkdown, "").replace(previewWhitespace, " ").trim().ifBlank { "暂无消息" }
    val host = row.owner.displayHost?.let {
        when (row.owner.workspaceConnection) {
            WorkspaceConnection.Connected -> it
            WorkspaceConnection.Connecting -> stringResource(R.string.workspace_host_connecting, it)
            WorkspaceConnection.Offline -> stringResource(R.string.workspace_host_offline, it)
        }
    }
    Box(Modifier.fillMaxWidth().background(if (selected) colors.surfaceContainer else Color.Transparent)
        .clickable(role = Role.Button, onClick = open)) {
        if (selected) Box(Modifier.matchParentSize()) {
            Spacer(Modifier.width(2.dp).fillMaxHeight().background(colors.inverseSurface))
        }
        Row(Modifier.fillMaxWidth().heightIn(min = 60.dp).padding(horizontal = 8.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (row.bot != null) BotAvatar(row.bot, 40.dp) else GroupAvatar(row.owner.groupMembers(row.group), 40.dp)
            Column(Modifier.weight(1f)) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(row.name, Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis,
                        style = MaterialTheme.typography.titleMedium)
                    MonoLabel(shortTime(row.updated))
                }
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(listOfNotNull(host, preview).joinToString(" · "), Modifier.weight(1f), maxLines = 1,
                        overflow = TextOverflow.Ellipsis, color = colors.onSurfaceVariant,
                        style = MaterialTheme.typography.bodySmall)
                    val status = when {
                        row.needsAttention -> "待处理" to colors.tertiary
                        row.unread -> "未读" to colors.primary
                        row.running -> "运行中" to Color(0xFF18C964)
                        selected && row.owner.connected -> "在线" to Color(0xFF18C964)
                        else -> null
                    }
                    status?.let { (label, tint) ->
                        Box(Modifier.size(8.dp).background(tint, CircleShape).semantics { contentDescription = label })
                    }
                }
            }
        }
    }
}

@Composable
private fun WorkspaceBotList(model: Workbench, select: (Workbench, Bot) -> Unit) {
    val entries = model.chatWorkbenches.flatMap { owner -> owner.bots.map { owner to it } }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = 8.dp, vertical = 8.dp)) {
        if (entries.isEmpty()) item { EmptyState("暂无助手", "") }
        items(entries, key = { (owner, bot) -> "${owner.hostKey}:${bot.id}" }) { (owner, bot) ->
            PhoneRow(bot.name, detail = owner.displayHost, leading = { BotAvatar(bot, 40.dp) }) { select(owner, bot) }
            PanelDivider()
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
    when (date.toLocalDate()) {
        today -> date.format(DateTimeFormatter.ofPattern("HH:mm"))
        today.minusDays(1) -> "昨天"
        else -> date.format(DateTimeFormatter.ofPattern("M/d"))
    }
}.getOrDefault("")
