package dev.entra.entra_client

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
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
internal fun WorkbenchScreen(model: Workbench, showNotices: Boolean, openLogin: (HttpUrl) -> Boolean) {
    val navigation = LocalWorkbenchNavigation.current
    var search by rememberSaveable { mutableStateOf("") }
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
        page = "chat"
    }
    val openPlanningResult: (Workbench, String, String?) -> Unit = { owner, target, messageId ->
        owner.openResult(target, messageId)
        pageBack()
    }
    val notices = if (selected.notice != null) selected else model
    LaunchedEffect(showNotices, notices, notices.notice) {
        if (!showNotices) return@LaunchedEffect
        notices.notice?.let {
            snackbar.showSnackbar(it)
            notices.clearNotice()
        }
    }
    val update = model.updates.release
    val updateNotice = update?.let { stringResource(R.string.update_available, it.name) }
    val viewUpdate = stringResource(R.string.update_view)
    LaunchedEffect(showNotices, update?.code, settings, sheet) {
        if (!showNotices || sheet != null || update == null || updateNotice == null || settings != null ||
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
            BrandLaunchScreen()
            return
        }
        LaunchedEffect(Unit) {
            page = "chat"
            search = ""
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
                    containerColor = colors.surface,
                    snackbarHost = { if (active == null) SnackbarHost(snackbar) },
                    topBar = {
                        if (page == "chat") {
                            HomeHeader(openDrawer) { newMenu = true }
                        } else if (page !in setOf("routines", "outcomes")) {
                            val title = when (page) {
                                "connectors", "github" -> "连接器"
                                else -> navigation.workspace.find { it.id == page }?.label.orEmpty()
                            }
                            MobilePageHeader(title, pageBack)
                        }
                    },
                    bottomBar = {
                        if (page == "chat") HomeDock(search, { search = it }) { settings = "" }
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
                                "chat" -> AssistantList(model, active, search.trim())
                                "connectors", "github" -> ConnectorsScreen(model)
                                "routines" -> RoutinesPage(model, back = pageBack, openChat = openPlanningResult)
                                "outcomes" -> OutcomesPage(model, back = pageBack, openChat = openPlanningResult)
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
    if (newMenu) CreationMenu(model.chatWorkbenches.any { it.bots.isNotEmpty() }, { newMenu = false }) { group ->
        newMenu = false
        sheet = if (group) "channel" else "assistant"
    }
}

@Composable
private fun HomeHeader(openWorkspace: () -> Unit, create: () -> Unit) {
    Row(Modifier.statusBarsPadding().fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 16.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically) {
        Row(Modifier.clip(RoundedCornerShape(8.dp)).clickable(role = Role.Button, onClick = openWorkspace)
            .semantics { contentDescription = "ENTRA 工作区" },
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            BrandWell(32.dp)
            EntraWordmark()
        }
        Spacer(Modifier.weight(1f))
        HeaderButton("新建会话", R.drawable.kubai_plus, create, accent = false)
    }
}

@Composable
private fun HomeDock(search: String, change: (String) -> Unit, openSettings: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Row(Modifier.background(colors.surfaceContainerLow).navigationBarsPadding().fillMaxWidth()
        .padding(horizontal = 16.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        PhoneSearchField(search, change, "搜索助手或消息", Modifier.weight(1f))
        HeaderButton("设置", R.drawable.kubai_settings, openSettings)
    }
}

private data class AssistantRow(
    val owner: Workbench, val name: String, val preview: String, val updated: String,
    val bot: Bot?, val group: Group?, val chat: ChatKey?,
    val unread: Boolean, val pinned: Boolean = false, val running: Boolean, val needsAttention: Boolean,
)

private val previewCodeFence = Regex("```[A-Za-z0-9_+-]*")
private val previewHeadingOrQuote = Regex("(?m)^\\s*(?:#{1,6}|>|[-*+])\\s+")
private val previewMarkdownLink = Regex("!?\\[([^\\]]+)]\\([^)]+\\)")
private val previewInlineSyntax = Regex("`([^`]*)`|\\*\\*(.+?)\\*\\*|__(.+?)__|~~(.+?)~~|(?<!\\*)\\*(?!\\*)(.+?)(?<!\\*)\\*(?!\\*)|(?<![A-Za-z0-9_])_([^_\\n]+)_(?![A-Za-z0-9_])")
private val previewWhitespace = Regex("\\s+")

internal fun formatPreviewText(raw: String): String {
    var text = raw.replace(previewCodeFence, " ")
        .replace(previewHeadingOrQuote, "")
        .replace(previewMarkdownLink, "$1")
    repeat(2) {
        text = text.replace(previewInlineSyntax) { match ->
            (1..6).firstNotNullOfOrNull { idx -> match.groups[idx]?.value } ?: ""
        }
    }
    return text.replace("**", "").replace("~~", "").replace("`", "").replace(previewWhitespace, " ").trim()
}

@Composable
private fun AssistantList(model: Workbench, active: ChatKey?, query: String) {
    val keyboard = LocalSoftwareKeyboardController.current
    val botRows = model.chatWorkbenches.flatMap { owner ->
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
        }
    }
    val rawGroupRows = model.chatWorkbenches.flatMap { owner ->
        val attention = owner.pending.values.map { owner.source(it.conversationId) }.toSet()
        owner.groups.map { group ->
            val chat = ChatKey(group.id, true)
            AssistantRow(owner, group.name, owner.preview(group), group.updated, null, group, chat,
                unread = owner.groupUnread(group), running = owner.groupReplies(chat).isNotEmpty(), needsAttention = chat in attention)
        }
    }
    val groupRows = deduplicateGroupEntries(
        rawGroupRows,
        ownerHostKey = { it.owner.hostKey },
        groupId = { it.group!!.id },
        updated = { it.updated },
        connected = { it.owner.connected },
    )
    val rows = (botRows + groupRows).filter {
        query.isBlank() || it.name.contains(query, ignoreCase = true) || it.preview.contains(query, ignoreCase = true) ||
            (it.group == null && it.owner.displayHost?.contains(query, ignoreCase = true) == true)
    }.sortedWith(compareByDescending<AssistantRow> { it.pinned }.thenByDescending { it.updated })
    val selectedChat = active ?: model.selectedWorkbench.lastOpenedChat
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = 8.dp, vertical = 4.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp)) {
        if (rows.isEmpty() && model.workspaceConnection != WorkspaceConnection.Connecting) item {
            val title = when {
                query.isNotEmpty() -> "没有匹配的会话"
                model.workspaceConnection == WorkspaceConnection.Offline -> stringResource(R.string.workspace_no_cached_chats)
                else -> "暂无会话"
            }
            EmptyState(title, "")
        }
        items(rows, key = { row ->
            if (row.group != null) {
                val (host, id) = canonicalChannelKey(row.owner.hostKey, row.group.id)
                "group:$host:$id"
            } else {
                "${row.owner.hostKey}:bot:${row.bot?.id}"
            }
        }) { row ->
            val selected = row.owner === model.selectedWorkbench && row.chat != null && row.chat == selectedChat
            AssistantListRow(row, selected) {
                keyboard?.hide()
                if (row.chat != null) row.owner.open(row.chat) else row.bot?.let(row.owner::open)
            }
        }
    }
}

@Composable
private fun AssistantListRow(row: AssistantRow, selected: Boolean, open: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val preview = formatPreviewText(row.preview).ifBlank { "暂无消息" }
    val badge = if (row.group != null) null else if (row.bot?.provider == "external-dot-mcp") {
        "云端"
    } else row.owner.displayHost?.let {
        when (row.owner.workspaceConnection) {
            WorkspaceConnection.Connected -> it
            WorkspaceConnection.Connecting -> stringResource(R.string.workspace_host_connecting, it)
            WorkspaceConnection.Offline -> stringResource(R.string.workspace_host_offline, it)
        }
    }
    Box(Modifier.fillMaxWidth().clip(RoundedCornerShape(18.dp))
        .background(if (selected) colors.surfaceContainerHigh.copy(alpha = .6f) else Color.Transparent)
        .clickable(role = Role.Button, onClick = open)) {
        Row(Modifier.fillMaxWidth().heightIn(min = 60.dp).padding(horizontal = 8.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (row.bot != null) BotAvatar(row.bot, 40.dp, row.owner.avatarState(row.bot)) else GroupAvatar(row.owner.groupMembers(row.group), 40.dp)
            Column(Modifier.weight(1f)) {
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(row.name, Modifier.weight(1f, fill = false), maxLines = 1, overflow = TextOverflow.Ellipsis,
                        style = MaterialTheme.typography.titleSmall)
                    if (badge != null) {
                        Text(badge, Modifier.widthIn(max = 120.dp).background(colors.surfaceContainerHigh, RoundedCornerShape(6.dp))
                            .padding(horizontal = 5.dp, vertical = 1.dp),
                            maxLines = 1, overflow = TextOverflow.Ellipsis,
                            style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant)
                    }
                    Spacer(Modifier.weight(1f))
                    MonoLabel(shortTime(row.updated))
                }
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(preview, Modifier.weight(1f), maxLines = 1,
                        overflow = TextOverflow.Ellipsis, color = colors.onSurfaceVariant,
                        style = MaterialTheme.typography.bodySmall)
                    val status = when {
                        row.needsAttention -> "待处理" to colors.tertiary
                        row.unread -> "未读" to colors.primary
                        row.running && row.owner.connected -> "运行中" to Color(0xFF18C964)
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
internal fun GroupAvatar(members: List<Bot>, size: Dp = 46.dp) {
    Box(Modifier.size(size),
        contentAlignment = Alignment.Center) {
        when (members.size) {
            0 -> MobileIcon(R.drawable.kubai_messages, size * .44f, tint = MaterialTheme.colorScheme.onSecondaryContainer)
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
    "FOR_REVIEW" -> "待验收"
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
internal fun EmptyState(title: String, detail: String, icon: Int = R.drawable.kubai_grid) {
    Column(Modifier.fillMaxWidth().padding(16.dp).background(MaterialTheme.colorScheme.surfaceContainerLow, RoundedCornerShape(16.dp)).padding(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        MobileIcon(icon, 24.dp, MaterialTheme.colorScheme.onSurfaceVariant)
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
                TextButton(retry, colors = neutralTextColors()) { Text(stringResource(R.string.workspace_reconnect)) }
            }
        }
    }
}

@Composable
internal fun RetryRow(detail: String, button: String, retry: () -> Unit) {
    Surface(Modifier.padding(8.dp), shape = RoundedCornerShape(14.dp),
        border = androidx.compose.foundation.BorderStroke(1.dp, MaterialTheme.colorScheme.error.copy(alpha = .45f)),
        color = MaterialTheme.colorScheme.errorContainer, contentColor = MaterialTheme.colorScheme.onErrorContainer) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(detail, Modifier.weight(1f), style = MaterialTheme.typography.bodySmall)
            Button(retry, colors = inverseButtonColors()) { Text(button) }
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
