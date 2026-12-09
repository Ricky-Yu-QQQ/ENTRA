package dev.entra.entra_client

import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.launch
import org.json.JSONObject

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ChatScreen(model: Workbench, chat: ChatKey, snackbar: SnackbarHostState) {
    val transcript = model.transcript(chat)
    val rows = transcript.messages
    val rowsById = remember(rows) { rows.associateBy(Message::rowId) }
    val lazy = rememberLazyListState()
    val scope = rememberCoroutineScope()
    val live = model.live(chat)?.takeUnless { reply ->
        transcript.messages.any { !it.mine && it.assistantInteraction == null && it.run == reply.id }
    }
    val running = model.isRunning(chat)
    val groupLive = model.groupReplies(chat).filterNot { (_, reply) ->
        transcript.messages.any { !it.mine && it.run == reply.id }
    }
    val liveCount = if (live != null || running) 1 else groupLive.size
    val latest = when {
        live != null || running -> "live"
        groupLive.isNotEmpty() -> "live:${groupLive.first().second.id}"
        else -> rows.lastOrNull()?.rowId
    }
    val atTail = remember { derivedStateOf { lazy.firstVisibleItemIndex == 0 && lazy.firstVisibleItemScrollOffset == 0 } }
    if (atTail.value) {
        LaunchedEffect(latest, live, groupLive) {
            if (latest != null) lazy.requestScrollToItem(0)
        }
    }
    LaunchedEffect(transcript.loaded) {
        if (transcript.loaded) {
            model.anchor(chat)?.let { (id, offset) ->
                val index = rows.asReversed().indexOfFirst { it.matchesRow(id) }
                if (index >= 0) lazy.scrollToItem(index + liveCount, offset)
            }
            snapshotFlow {
                if (lazy.isScrollInProgress || lazy.layoutInfo.totalItemsCount == 0) null else {
                    val first = lazy.firstVisibleItemIndex
                    val offset = lazy.firstVisibleItemScrollOffset
                    val id = lazy.layoutInfo.visibleItemsInfo.find { it.index == first }?.key as? String
                    (if (first == 0 && offset == 0) null else id?.takeUnless { it.startsWith("live") || it == "earlier" }) to offset
                }
            }.filterNotNull().collect { (id, offset) -> model.saveAnchor(chat, id, offset) }
        }
    }
    val away by remember { derivedStateOf { lazy.firstVisibleItemIndex > 0 || lazy.firstVisibleItemScrollOffset > 96 } }
    var input by remember { mutableStateOf(TextFieldValue(model.draft(chat))) }
    var sheet by rememberSaveable { mutableStateOf<String?>(null) }
    var attachment by remember { mutableStateOf(model.attachment(chat)) }
    var replyId by rememberSaveable { mutableStateOf<String?>(null) }
    var branchId by rememberSaveable { mutableStateOf<String?>(null) }
    var editing by remember { mutableStateOf<Message?>(null) }
    val reply = replyId?.let(rowsById::get)
    var selectedRowId by remember { mutableStateOf<String?>(null) }
    var addMenu by remember { mutableStateOf(false) }
    var chatMenu by remember { mutableStateOf(false) }
    var focused by remember { mutableStateOf(false) }
    var selectedPending by rememberSaveable { mutableStateOf<String?>(null) }
    var artifactId by rememberSaveable { mutableStateOf<String?>(null) }
    var jumpTarget by rememberSaveable { mutableStateOf<String?>(null) }
    var exchange by rememberSaveable { mutableStateOf<String?>(null) }
    val download = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/octet-stream")) { uri ->
        val id = artifactId
        if (uri != null && id != null) model.saveArtifact(id, uri)
        artifactId = null
    }
    val openArtifact: (JSONObject) -> Unit = {
        artifactId = it.text("id")
        download.launch(it.text("name").ifBlank { "entra-attachment" })
    }

    exchange?.let { messageId ->
        AssistantExchange(model, chat, messageId, openArtifact) { exchange = null }
        return
    }

    if (sheet == "profile") {
        ProfilePage(model, chat, snackbar, openArtifact, jump = {
            jumpTarget = it
            sheet = null
        }) { sheet = null }
        return
    }

    val link = model.messageLink?.takeIf { it.conversation == chat }
    LaunchedEffect(jumpTarget, link, rows, liveCount, transcript.before, transcript.working, transcript.error, model.connected) {
        val target = jumpTarget ?: link?.messageId
        if (target == null && link == null) return@LaunchedEffect
        val reversed = rows.asReversed()
        val exact = target?.let { id -> reversed.indexOfFirst { it.matchesRow(id) } } ?: -1
        val index = if (exact >= 0 || link == null || transcript.before != null && target != null) exact else
            reversed.indexOfFirst {
                val interaction = it.assistantInteraction
                (interaction?.text("requestId") == link.requestId && interaction.text("kind") == link.kind) ||
                    (link.kind == "reply" && link.runId != null && it.run == link.runId && interaction == null && !it.mine)
            }
        when {
            index >= 0 -> {
                lazy.scrollToItem(index + liveCount)
                selectedRowId = rows[rows.lastIndex - index].rowId
                jumpTarget = null
                if (link != null) model.clearMessageLink()
            }
            transcript.working || !transcript.loaded && model.connected && transcript.error == null -> Unit
            model.connected && transcript.error == null && transcript.before != null -> model.load(chat, earlier = true)
            else -> {
                snackbar.showSnackbar("暂时无法定位这条消息")
                jumpTarget = null
                if (link != null) model.clearMessageLink()
            }
        }
    }
    if (sheet == "runtime") model.bot(chat)?.let { bot -> RuntimeSheet(model, bot) { sheet = null } }
    val colors = MaterialTheme.colorScheme
    val thread = model.threads.find { it.id == chat.id }
    val main = thread?.let { model.main(it.botId) }
    val sides = main?.let { model.workspaces(it.botId).filterNot(Thread::archived) }.orEmpty()
    val archived = thread?.archived == true
    val title = thread?.takeIf { it.kind == "side" }?.title ?: model.title(chat)
    val requests = model.pending.values.filter { model.source(it.conversationId) == chat }
    val sending = model.sending(chat)
    val replyReady = replyId == null || (reply != null && (reply.partIndex == null || transcript.canReplyToParts))
    val sendEnabled = model.connected && !archived && (input.text.isNotBlank() || attachment != null) &&
        input.composition == null && !sending && !running && replyReady
    val stopBusy = model.stopping(chat)
    val canStop = !chat.group && (sending || running || stopBusy)
    val submit: () -> Unit = {
        if (sendEnabled) {
            val text = input.text
            val file = attachment
            val acceptedReplyId = replyId
            model.send(chat, text, file, reply?.reference) {
                if (input.text == text && attachment == file) {
                    input = TextFieldValue("")
                    attachment = null
                }
                if (replyId == acceptedReplyId) replyId = null
            }
            scope.launch { lazy.scrollToItem(0) }
        }
    }
    Scaffold(
        modifier = Modifier.imePadding(),
        containerColor = colors.surface,
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            Column(Modifier.statusBarsPadding()) {
                Box(Modifier.fillMaxWidth().heightIn(min = 54.dp).padding(horizontal = 8.dp)) {
                    HeaderButton("返回会话列表", model::leave, Modifier.align(Alignment.CenterStart)) {
                        Icon(Icons.AutoMirrored.Outlined.ArrowBack, null, Modifier.size(20.dp))
                    }
                    Row(Modifier.align(Alignment.Center).padding(horizontal = 84.dp).widthIn(max = 360.dp)
                        .heightIn(min = 40.dp).clip(CircleShape).background(colors.surfaceContainerHigh)
                        .clickable(role = Role.Button) { sheet = "profile" }.padding(horizontal = 10.dp),
                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (chat.group) GroupAvatar(model.groupMembers(model.group(chat)), 28.dp) else BotAvatar(model.bot(chat), 28.dp)
                        Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.titleSmall)
                    }
                    Row(Modifier.align(Alignment.CenterEnd)) {
                        if (!chat.group) HeaderButton("Bot 工作区", Icons.Outlined.Add, { sheet = "threads" })
                        Box {
                            HeaderButton("聊天菜单", { chatMenu = true }, filled = false) { OverflowGlyph() }
                            DropdownMenu(chatMenu, { chatMenu = false }) {
                                DropdownMenuItem(text = { Text(if (chat.group) "群聊资料" else "助手资料") }, onClick = {
                                    chatMenu = false
                                    sheet = "profile"
                                })
                                val bot = model.bot(chat)
                                if (bot != null) DropdownMenuItem(text = { Text("运行时与模型") }, enabled = !model.assistantRunning(bot.id),
                                    onClick = {
                                        chatMenu = false
                                        model.requestProviders()
                                        sheet = "runtime"
                                    })
                                if (!chat.group) DropdownMenuItem(text = { Text("切换工作区") }, onClick = {
                                    chatMenu = false
                                    sheet = "threads"
                                })
                                if (chat.group) DropdownMenuItem(text = { Text("刷新群聊") }, onClick = {
                                    chatMenu = false
                                    model.load(chat)
                                })
                            }
                        }
                    }
                }
                if (main != null && sides.isNotEmpty()) {
                    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 4.dp),
                        horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        for (entry in listOf(main) + sides) {
                            val selected = entry.id == chat.id
                            Text(if (entry.kind == "main") model.title(ChatKey(entry.id)) else entry.title,
                                Modifier.clip(RoundedCornerShape(8.dp)).background(
                                    if (selected) colors.surfaceContainerHigh else Color.Transparent,
                                ).clickable(role = Role.Tab) { model.open(ChatKey(entry.id)) }
                                    .heightIn(min = 32.dp).padding(horizontal = 10.dp, vertical = 6.dp),
                                style = MaterialTheme.typography.bodySmall,
                                color = if (selected) colors.onSurface else colors.onSurfaceVariant)
                        }
                    }
                }
                HorizontalDivider(color = colors.outlineVariant)
            }
        },
        bottomBar = {
            if (archived) Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp),
                horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                Text("此工作区已归档", style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
                TextButton({ model.setWorkspaceArchived(chat, false) }, enabled = model.connected) { Text("恢复工作区") }
            } else Surface(color = colors.surface) {
                Column(Modifier.navigationBarsPadding().padding(start = 12.dp, end = 12.dp, top = 6.dp, bottom = 10.dp)) {
                    if (requests.isNotEmpty()) {
                        val item = requests.first()
                        TextButton({ selectedPending = item.id }) { Text("${requests.size} 项待处理 · ${item.summary}",
                            maxLines = 2, overflow = TextOverflow.Ellipsis) }
                    }
                    val shape = RoundedCornerShape(if ('\n' in input.text || attachment != null || replyId != null) 18.dp else 22.dp)
                    val border = if (focused) colors.primary else if (LocalDarkAppearance.current) Color(0xFF303030) else colors.outline
                    Column(Modifier.fillMaxWidth().border(1.dp, border, shape)
                        .background(colors.surfaceContainer, shape).padding(horizontal = 8.dp, vertical = 8.dp)) {
                        if (replyId != null) {
                            val quoted = reply?.content.orEmpty()
                            ComposerTag("回复 · " + quoted.ifBlank { "消息" }) { replyId = null }
                        }
                        attachment?.let { file -> ComposerTag(file.name) {
                            attachment = null
                            model.attachment(chat, null)
                        } }
                        BasicTextField(
                            value = input,
                            onValueChange = { value ->
                                val cursor = input.selection.start
                                val insertedNewline = input.composition == null && value.composition == null &&
                                    input.selection.collapsed && value.selection.collapsed && value.selection.start == cursor + 1 &&
                                    value.text == input.text.substring(0, cursor) + "\n" + input.text.substring(cursor)
                                val continued = if (insertedNewline) continueOrderedList(input.text, cursor) else null
                                input = if (continued == null) value else TextFieldValue(
                                    continued, TextRange(cursor + continued.length - input.text.length),
                                )
                                if (input.text != model.draft(chat)) model.draft(chat, input.text)
                            },
                            modifier = Modifier.fillMaxWidth().heightIn(max = 120.dp).onFocusChanged { focused = it.hasFocus },
                            textStyle = MaterialTheme.typography.bodyMedium.copy(color = colors.onSurface, lineHeight = 21.sp),
                            cursorBrush = SolidColor(colors.primary),
                            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                            keyboardActions = KeyboardActions(onSend = { submit() }),
                            decorationBox = { field ->
                                if (input.text.isEmpty()) Text(
                                    if (model.connected) "给 ${model.title(chat)} 发消息..." else stringResource(R.string.workspace_draft_placeholder),
                                    maxLines = 1, overflow = TextOverflow.Ellipsis, color = colors.onSurfaceVariant,
                                    style = MaterialTheme.typography.bodyMedium,
                                )
                                field()
                            }
                        )
                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween) {
                            Box {
                                ComposerButton("添加", enabled = true, highlighted = false, { addMenu = true }) {
                                    Icon(Icons.Outlined.Add, null, Modifier.size(17.dp))
                                }
                                DropdownMenu(addMenu, { addMenu = false }) {
                                    DropdownMenuItem(text = { Text("附件") }, onClick = { addMenu = false; sheet = "attachment" })
                                    if (!chat.group) DropdownMenuItem(text = { Text("技能") }, onClick = {
                                        addMenu = false
                                        sheet = "skills"
                                    })
                                }
                            }
                            val label = when {
                                stopBusy -> "正在停止"
                                canStop -> "停止生成"
                                sending -> "正在发送"
                                else -> "发送消息"
                            }
                            ComposerButton(label, if (canStop) !stopBusy && model.connected else sendEnabled,
                                canStop || sending || sendEnabled, {
                                    if (canStop) model.stop(chat) else submit()
                                }) {
                                when {
                                    stopBusy || sending && !canStop ->
                                        CircularProgressIndicator(Modifier.size(16.dp), color = Color.White, strokeWidth = 2.dp)
                                    canStop -> Box(Modifier.size(10.dp).background(Color.White, RoundedCornerShape(2.dp)))
                                    else -> Icon(Icons.AutoMirrored.Outlined.ArrowBack, null, Modifier.size(17.dp).rotate(90f),
                                        tint = if (sendEnabled) Color.White else colors.onSurfaceVariant)
                                }
                            }
                        }
                    }
                }
            }
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            WorkspaceConnectionRow(model.workspaceConnection, model::reconnect)
            if (model.connected) transcript.error?.let { RetryRow(it, "重试") { model.load(chat) } }
            Box(Modifier.weight(1f).fillMaxWidth()) {
                if (!transcript.loaded && transcript.working) {
                    CircularProgressIndicator(Modifier.align(Alignment.Center))
                }
                if (!transcript.loaded && !transcript.working && model.workspaceConnection == WorkspaceConnection.Offline) {
                    Text(stringResource(R.string.workspace_no_cached_history), Modifier.align(Alignment.Center),
                        color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
                }
                if (transcript.loaded && transcript.messages.isEmpty() && liveCount == 0) {
                    Column(Modifier.align(Alignment.Center).padding(24.dp), horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        if (chat.group) GroupAvatar(model.groupMembers(model.group(chat)), 76.dp) else BotAvatar(model.bot(chat), 84.dp)
                        Text(model.title(chat), style = MaterialTheme.typography.titleLarge)
                    }
                }
                LazyColumn(
                    state = lazy, reverseLayout = true, modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    if (live != null || running) item("live") {
                        LiveMessages(live, model, chat, openArtifact)
                    }
                    items(groupLive, key = { (_, reply) -> "live:${reply.id}" }) { (member, reply) ->
                        val source = ChatKey(member.id)
                        LiveMessages(reply, model, source, openArtifact, author = member.botId, stop = { model.stop(source) })
                    }
                    for (index in rows.indices.reversed()) {
                        val row = rows[index]
                        val day = messageDay(row.createdAt)
                        val previous = rows.getOrNull(index - 1)
                        val next = rows.getOrNull(index + 1)
                        val sameGroup = { other: Message? ->
                            chat.group && !row.mine && other != null && !other.mine &&
                                row.author == other.author && day == messageDay(other.createdAt)
                        }
                        item(row.rowId) {
                            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                if (day != null && day != messageDay(previous?.createdAt.orEmpty())) {
                                    val today = LocalDate.now()
                                    val label = when (day) {
                                        today -> "今天"
                                        today.minusDays(1) -> "昨天"
                                        else -> "${day.monthValue}/${day.dayOfMonth}"
                                    }
                                    Box(Modifier.fillMaxWidth().padding(vertical = 5.dp), contentAlignment = Alignment.Center) {
                                        Text(label, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
                                    }
                                }
                                row.quote?.let { quote ->
                                    val quoted = quote.content ?: rowsById[quote.target.rowId]?.content
                                        ?: rows.firstOrNull { it.matchesRow(quote.target.rowId) }?.content
                                    Row(Modifier.fillMaxWidth(),
                                        horizontalArrangement = if (row.mine) Arrangement.End else Arrangement.Start) {
                                        Text("引用 · " + quoted.orEmpty().ifBlank { "消息" },
                                            Modifier.widthIn(max = 560.dp).clickable(role = Role.Button) { jumpTarget = quote.target.rowId }
                                                .padding(horizontal = 8.dp, vertical = 3.dp),
                                            maxLines = 2, overflow = TextOverflow.Ellipsis,
                                            style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
                                    }
                                }
                                MessageBubble(row, model, chat, openArtifact, showAuthor = !sameGroup(previous) && chat.group,
                                    continues = sameGroup(previous), followed = sameGroup(next), selected = selectedRowId == row.rowId,
                                    openExchange = { exchange = row.id },
                                    select = { selectedRowId = row.rowId },
                                    reply = if (!archived && (row.partIndex == null || transcript.canReplyToParts)) {
                                        { replyId = row.rowId }
                                    } else null,
                                    edit = if (!chat.group && !archived && !sending && model.connected &&
                                        transcript.editableMessageId == row.id && row.run != null) {
                                        { editing = row }
                                    } else null,
                                    branch = if (!chat.group && !archived && model.connected && next?.id != row.id) {
                                        { branchId = row.id }
                                    } else null)
                            }
                        }
                    }
                    if (transcript.before != null) item("earlier") {
                        Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                            TextButton({ model.load(chat, earlier = true) }, enabled = model.connected && !transcript.working) {
                                Text(if (transcript.working) "正在加载" else "加载更早消息")
                            }
                        }
                    }
                }
                if (away) FilledTonalButton({ scope.launch { lazy.scrollToItem(0) } },
                    Modifier.align(Alignment.BottomCenter).padding(bottom = 8.dp)) {
                    Icon(Icons.Outlined.KeyboardArrowDown, null)
                    Text("回到最新")
                }
            }
        }
    }
    when (sheet) {
        "threads" -> ThreadSheet(model, chat) { sheet = null }
        "attachment" -> TextAttachmentDialog(attachment, close = { sheet = null }) { file ->
            attachment = file
            model.attachment(chat, file)
            sheet = null
        }
        "skills" -> ChatSkillSheet(model, model.bot(chat)?.id, close = { sheet = null }) { slug ->
            val selection = input.selection
            val insertion = "@$slug "
            val value = input.text.replaceRange(selection.min, selection.max, insertion)
            input = TextFieldValue(value, TextRange(selection.min + insertion.length))
            model.draft(chat, value)
            sheet = null
        }
    }
    editing?.let { message ->
        var text by rememberSaveable(message.id, message.run) { mutableStateOf(message.content) }
        var error by remember { mutableStateOf<String?>(null) }
        var busy by remember { mutableStateOf(false) }
        AlertDialog(onDismissRequest = { if (!busy) editing = null }, title = { Text("编辑并重新处理") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(text, { text = it }, enabled = !busy, label = { Text("消息") }, minLines = 3)
                    error?.let { Text(it, color = colors.error) }
                }
            },
            dismissButton = { TextButton({ editing = null }, enabled = !busy) { Text("取消") } },
            confirmButton = {
                TextButton({
                    busy = true
                    error = null
                    model.reprocess(chat, message, text, done = { busy = false }, error = { error = it }) {
                        editing = null
                        scope.launch { lazy.scrollToItem(0) }
                    }
                }, enabled = !busy && text.isNotBlank() && model.connected) { Text("重新处理") }
            })
    }
    branchId?.let { source ->
        var name by rememberSaveable(source) { mutableStateOf("") }
        AlertDialog(onDismissRequest = { branchId = null }, title = { Text("从这条消息创建工作区") },
            text = { OutlinedTextField(name, { name = it.take(160) }, label = { Text("工作区名称") }, singleLine = true) },
            dismissButton = { TextButton({ branchId = null }) { Text("取消") } },
            confirmButton = {
                TextButton({ model.createWorkspace(chat, name.trim(), source); branchId = null },
                    enabled = model.connected && name.isNotBlank()) { Text("创建工作区") }
            })
    }
    selectedPending?.let(model.pending::get)?.let { item ->
        ApprovalSheet(model, item, close = { selectedPending = null })
    }
}

@Composable
private fun AssistantExchange(
    model: Workbench, chat: ChatKey, messageId: String, download: (JSONObject) -> Unit, close: () -> Unit,
) {
    BackHandler(onBack = close)
    var history by remember { mutableStateOf<JSONObject?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var attempt by remember { mutableIntStateOf(0) }
    val list = rememberLazyListState()
    val rows = history?.objects("messages").orEmpty()
    val participants = history?.objects("participants").orEmpty()
    val focus = history?.string("focusMessageId")
    LaunchedEffect(messageId, attempt) {
        error = null
        try {
            history = model.resource("api/conversations/${chat.id}/messages/$messageId/assistant-chat")
        } catch (reason: kotlinx.coroutines.CancellationException) {
            throw reason
        } catch (reason: Exception) {
            error = reason.message ?: "无法读取私聊记录"
        }
    }
    LaunchedEffect(focus) {
        val index = rows.indexOfFirst { it.text("id") == focus }
        if (index >= 0) list.requestScrollToItem(index)
    }
    Column(Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
            verticalAlignment = Alignment.CenterVertically) {
            if (participants.isEmpty()) Text("Bot 私聊记录", style = MaterialTheme.typography.titleSmall)
            for ((index, participant) in participants.withIndex()) {
                if (index > 0) Text("↔")
                Row(Modifier.weight(1f, fill = false), verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    BotAvatar(model.botWithAddress(participant.text("id")), 24.dp)
                    Text(participant.text("name"), maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
        HorizontalDivider()
        if (history == null) {
            Box(Modifier.fillMaxWidth().weight(1f), contentAlignment = Alignment.Center) {
                if (error == null) CircularProgressIndicator() else Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(error.orEmpty())
                    TextButton({ attempt++ }) { Text("重试") }
                }
            }
        } else LazyColumn(Modifier.fillMaxWidth().weight(1f), state = list, contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp)) {
            items(rows, key = { it.text("id") }) { row ->
                val author = row.text("authorAgentId")
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.Top) {
                    BotAvatar(model.botWithAddress(author), 26.dp)
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(participants.find { it.text("id") == author }?.text("name").orEmpty(),
                            style = MaterialTheme.typography.labelMedium)
                        Surface(shape = MaterialTheme.shapes.medium, color = MaterialTheme.colorScheme.surfaceContainer,
                            border = if (row.text("id") == focus) androidx.compose.foundation.BorderStroke(1.dp, MaterialTheme.colorScheme.outline) else null) {
                            Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp)) {
                                SelectionContainer { MessageText(row.text("content")) }
                                for (file in row.objects("artifacts")) TextButton({ download(file) }) { Text(file.text("name")) }
                            }
                        }
                    }
                }
            }
        }
        HorizontalDivider()
        TextButton(close, Modifier.align(Alignment.CenterHorizontally)) { Text("关闭聊天") }
    }
}

@Composable
private fun LiveMessages(
    reply: LiveReply?, model: Workbench, chat: ChatKey, download: (JSONObject) -> Unit,
    author: String? = null, stop: (() -> Unit)? = null,
) {
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        if (reply != null) {
            reply.parts.entries.forEachIndexed { index, (itemId, text) ->
                key(itemId) {
                    MessageBubble(Message(reply.id, text, mine = false, author = author, run = reply.id),
                        model, chat, download, transient = true, showAuthor = author != null && index == 0)
                }
            }
            if (reply.surfaces.isNotEmpty()) {
                MessageBubble(Message(reply.id, "", mine = false, run = reply.id, surfaces = reply.surfaces.values.toList()),
                    model, chat, download, transient = true)
            }
        }
        val bot = model.bots.find { it.id == author }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
            verticalAlignment = Alignment.CenterVertically) {
            Text(if (bot != null) "${bot.name} · 运行中…" else "运行中…",
                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (stop != null) TextButton(stop) { Text("停止此助手") }
        }
    }
}

@Composable
private fun MessageBubble(
    message: Message, model: Workbench, chat: ChatKey, download: (JSONObject) -> Unit, transient: Boolean = false,
    showAuthor: Boolean = chat.group,
    continues: Boolean = false,
    followed: Boolean = false,
    selected: Boolean = false,
    select: (() -> Unit)? = null,
    reply: (() -> Unit)? = null,
    branch: (() -> Unit)? = null,
    edit: (() -> Unit)? = null,
    openExchange: (() -> Unit)? = null,
) {
    val colors = MaterialTheme.colorScheme
    val interaction = message.assistantInteraction
    val botId = model.bot(chat)?.id
    val own = interaction != null && interaction.string("peerAgentId") == botId
    val linkedThread = interaction?.string("peerConversationId")?.takeIf { own && it != chat.id }
    val kind = interaction?.text("kind")
    val prefix = if (kind == "sent") "→" else "←"
    val content = if (interaction == null) message.content else message.content.removePrefix("$prefix ${interaction.text("peerName")}\n")
    val openLinked = {
        if (linkedThread != null) {
            val target = ChatKey(linkedThread)
            model.open(target, ChatMessageLink(target, interaction.string("peerMessageId"), interaction.text("requestId"),
                when (kind) { "received" -> "sent"; "sent" -> "received"; else -> "reply" }, interaction.string("traceRunId")))
        }
    }
    if (interaction != null && !own && openExchange != null) {
        ChatActivity(openExchange) {
            Text(if (kind == "sent") "已发消息给" else "消息来自")
            ActivityBot(model.botWithAddress(interaction.text("peerAgentId")), interaction.text("peerName"))
        }
        return
    }
    if (linkedThread != null) {
        if (kind == "received") {
            ChatActivity(openLinked) { Text("查看发起消息") }
        } else {
            val title = interaction.string("workspaceTitle") ?: model.threads.find { it.id == linkedThread }?.title.orEmpty()
            val label = when (interaction.string("workspaceActivity")) {
                "updated" -> "已更新任务"
                "progress" -> "收到任务更新"
                "completed" -> "任务已完成"
                "failed" -> "任务失败"
                "cancelled" -> "任务已取消"
                else -> if (kind == "sent") "已下发任务" else "任务回复"
            }
            ChatActivity(openLinked) {
                Text(label)
                if (title.isNotEmpty()) Text(title, Modifier.weight(1f, fill = false), maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            return
        }
    }
    val botColor = LocalWorkbenchNavigation.current.avatarColors[avatarTone(model.bot(chat))]
    val userColor = if (!chat.group && botColor != null && LocalDarkAppearance.current) {
        val base = colors.primaryContainer
        Color((base.red + botColor.red) / 2, (base.green + botColor.green) / 2, (base.blue + botColor.blue) / 2)
    } else colors.primaryContainer
    val pin = if (chat.group && selected) {
        val pinned = model.messagePins(chat).any { it.id == message.id }
        val excerpt = message.content.lineSequence().firstOrNull(String::isNotBlank).orEmpty().ifBlank {
            message.artifacts.firstOrNull()?.text("name").orEmpty().ifBlank { "消息附件" }
        }.take(200)
        (if (pinned) "取消置顶" else "置顶消息") to {
            model.setMessagePin(chat, MessagePin(message.id, excerpt), !pinned)
        }
    } else null
    Column(Modifier.fillMaxWidth(), horizontalAlignment = if (message.mine) Alignment.End else Alignment.Start) {
        if (showAuthor && !message.mine) {
            val author = model.bots.find { it.id == message.author }
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                BotAvatar(author, 24.dp)
                Text(author?.name ?: "助手", style = MaterialTheme.typography.labelMedium, color = colors.onSurfaceVariant)
            }
        }
        BoxWithConstraints(Modifier.fillMaxWidth(), contentAlignment = if (message.mine) Alignment.CenterEnd else Alignment.CenterStart) {
            val actionSpace = 46.dp + with(LocalDensity.current) { 36.sp.toDp() }
            val cap = (maxWidth * .8f).coerceAtMost((maxWidth - actionSpace).coerceAtLeast(0.dp)).coerceAtMost(560.dp)
            val bubble = Modifier.widthIn(max = cap)
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                if (message.mine && selected) MessageActions(message, reply, pin, branch, edit)
                Surface(
                    modifier = if (select == null) bubble else
                        bubble.clickable(interactionSource = null, indication = null, onClick = select),
                    color = if (message.mine) userColor else colors.surfaceContainer,
                    contentColor = if (message.mine) colors.onPrimaryContainer else colors.onSurface,
                    shape = RoundedCornerShape(topStart = if (continues) 6.dp else 18.dp, topEnd = 18.dp,
                        bottomStart = if (followed) 6.dp else 18.dp, bottomEnd = 18.dp),
                ) {
                    Column(Modifier.padding(horizontal = 12.dp, vertical = 7.dp)) {
                        if (content.isNotBlank()) SelectionContainer { MessageText(content) }
                        for (file in message.artifacts) TextButton({ download(file) }) { Text(file.text("name")) }
                        for (surface in message.surfaces) key(surface.text("surfaceId")) {
                            InterfaceCard(surface, model, chat, message.run, if (transient) null else message.id)
                        }
                    }
                }
                if (!message.mine && selected) MessageActions(message, reply, pin, branch, edit)
            }
        }

    }
}

@Composable
private fun ChatActivity(open: () -> Unit, content: @Composable RowScope.() -> Unit) {
    Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
        TextButton(open, colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.onSurfaceVariant)) {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically, content = content)
        }
    }
}

@Composable
private fun RowScope.ActivityBot(bot: Bot?, name: String) {
    BotAvatar(bot, 18.dp)
    Text(name, Modifier.weight(1f, fill = false), maxLines = 1, overflow = TextOverflow.Ellipsis)
}

@Composable
private fun MessageText(text: String) {
    val parts = text.split("```")
    for ((index, part) in parts.withIndex()) {
        if (index % 2 == 0) {
            if (part.isNotBlank()) Text(part.trim(), style = MaterialTheme.typography.bodyMedium.copy(fontSize = 13.sp, lineHeight = 22.sp))
        } else {
            var expanded by rememberSaveable { mutableStateOf(part.length < 600) }
            val language = part.substringBefore('\n').ifBlank { "代码" }
            Surface(color = MaterialTheme.colorScheme.surfaceContainerHigh, shape = MaterialTheme.shapes.small) {
                Column(Modifier.padding(8.dp)) {
                    TextButton({ expanded = !expanded }) { Text(if (expanded) "收起 $language" else "展开 $language") }
                    if (expanded) Text(part.substringAfter('\n', part), style = TextStyle(fontFamily = FontFamily.Monospace))
                }
            }
        }
    }
}

private fun messageDay(value: String) =
    runCatching { Instant.parse(value).atZone(ZoneId.systemDefault()).toLocalDate() }.getOrNull()

private val messageTimeFormat = DateTimeFormatter.ofPattern("HH:mm")

@Composable
private fun MessageActions(message: Message, reply: (() -> Unit)?, pin: Pair<String, () -> Unit>?, branch: (() -> Unit)?, edit: (() -> Unit)?) {
    var menu by remember { mutableStateOf(false) }
    @Suppress("DEPRECATION") val clipboard = LocalClipboardManager.current
    val time = remember(message.createdAt) {
        runCatching { Instant.parse(message.createdAt).atZone(ZoneId.systemDefault()).format(messageTimeFormat) }.getOrNull()
    }
    val clock: @Composable () -> Unit = {
        if (time != null) Text(time, style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, softWrap = false)
    }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        if (message.mine) clock()
        Box {
            Box(Modifier.size(36.dp).clickable(interactionSource = null, indication = null, role = Role.Button) { menu = true }
                .semantics { contentDescription = "消息操作" }, contentAlignment = Alignment.Center) {
                OverflowGlyph()
            }
            DropdownMenu(menu, { menu = false }) {
                if (message.content.isNotBlank()) DropdownMenuItem(text = { Text("复制") }, onClick = {
                    clipboard.setText(AnnotatedString(message.content))
                    menu = false
                })
                if (edit != null) DropdownMenuItem(text = { Text("编辑并重新处理") }, onClick = { edit(); menu = false })
                if (reply != null) DropdownMenuItem(text = { Text("回复") }, onClick = { reply(); menu = false })
                if (branch != null) DropdownMenuItem(text = { Text("从这条消息创建工作区") }, onClick = { branch(); menu = false })
                if (pin != null) DropdownMenuItem(text = { Text(pin.first) }, onClick = { pin.second(); menu = false })
            }
        }
        if (!message.mine) clock()
    }
}

@Composable
private fun ComposerButton(label: String, enabled: Boolean, highlighted: Boolean, action: () -> Unit, icon: @Composable () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Box(Modifier.size(28.dp).clip(CircleShape)
        .background(if (highlighted) colors.primary else colors.surfaceContainerHighest)
        .clickable(enabled = enabled, role = Role.Button, onClick = action)
        .semantics { contentDescription = label }, contentAlignment = Alignment.Center) { icon() }
}

@Composable
private fun ComposerTag(text: String, remove: () -> Unit) {
    Row(Modifier.fillMaxWidth().padding(start = 4.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically) {
        Text(text, Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis,
            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        TextButton(remove) { Text("移除") }
    }
}
