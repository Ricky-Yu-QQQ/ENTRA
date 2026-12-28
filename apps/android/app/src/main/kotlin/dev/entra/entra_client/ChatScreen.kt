package dev.entra.entra_client

import android.content.ActivityNotFoundException
import android.content.Intent
import android.speech.RecognizerIntent

import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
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
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.blur
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.invisibleToUser
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.launch
import org.commonmark.ext.gfm.tables.TableBlock
import org.commonmark.ext.gfm.tables.TableCell
import org.commonmark.node.BlockQuote
import org.commonmark.node.BulletList
import org.commonmark.node.FencedCodeBlock
import org.commonmark.node.Heading
import org.commonmark.node.IndentedCodeBlock
import org.commonmark.node.ListItem
import org.commonmark.node.Node
import org.commonmark.node.OrderedList
import org.commonmark.node.ThematicBreak
import org.json.JSONObject

internal sealed interface QuoteAction {
    data class Jump(val targetRowId: String) : QuoteAction
    data class OpenWorkspace(val conversationId: String, val interaction: JSONObject) : QuoteAction
}

internal data class QuotePresentation(val text: String, val action: QuoteAction?)

internal fun resolveMessageQuote(
    row: Message,
    original: Message?,
    replyTarget: ReplyTarget?,
    botId: String?,
    chatId: String,
    hasEarlier: Boolean,
): QuotePresentation? {
    val quote = row.quote ?: return null
    val interaction = original?.assistantInteraction ?: replyTarget?.assistantInteraction
    if (interaction?.optBoolean("taskNeedsUserInput") == true) return null
    val assistantReply = !row.mine && interaction?.text("kind") == "reply"
    if (assistantReply && interaction.string("taskId") != null) return null
    if (assistantReply && (interaction.string("workspaceTitle") != null ||
            interaction.string("workspaceActivity") != null ||
            interaction.string("peerConversationId") != null)) {
        val title = interaction.string("workspaceTitle")?.trim()?.takeIf(String::isNotEmpty)
        val text = if (title != null) "查看工作台回复 · $title" else "查看工作台回复"
        val peerConversationId = interaction.string("peerConversationId")?.takeIf { it != chatId }
        val ownPeer = botId == null || interaction.string("peerAgentId") == botId
        val action = if (peerConversationId != null && ownPeer) {
            QuoteAction.OpenWorkspace(peerConversationId, interaction)
        } else if (original != null || hasEarlier) {
            QuoteAction.Jump(quote.target.rowId)
        } else null
        return QuotePresentation(text, action)
    }
    val partText = quote.content?.trim().orEmpty()
    val bodyText = when {
        original != null -> stripInteractionPrefix(original.content, original.assistantInteraction).trim()
        replyTarget != null -> stripInteractionPrefix(replyTarget.content, replyTarget.assistantInteraction).trim()
        else -> ""
    }
    val fallbackTitle = interaction?.string("taskTitle")?.trim()?.takeIf(String::isNotEmpty)
        ?: interaction?.string("workspaceTitle")?.trim()?.takeIf(String::isNotEmpty)
    val attachmentLabel = when {
        original != null && original.artifacts.isNotEmpty() ->
            original.artifacts.first().string("name")?.takeIf(String::isNotBlank) ?: "${original.artifacts.size} 个附件"
        replyTarget != null && replyTarget.attachmentCount > 0 ->
            replyTarget.firstAttachmentName?.takeIf(String::isNotBlank) ?: "${replyTarget.attachmentCount} 个附件"
        else -> null
    }
    val text = partText.ifEmpty { bodyText }.ifEmpty { fallbackTitle.orEmpty() }.ifEmpty { attachmentLabel.orEmpty() }
    if (text.isNotEmpty()) {
        val action = if (original != null || hasEarlier) QuoteAction.Jump(quote.target.rowId) else null
        return QuotePresentation(text, action)
    }
    if (row.mine && original == null && replyTarget == null && hasEarlier) {
        return QuotePresentation("查看更早的引用消息", QuoteAction.Jump(quote.target.rowId))
    }
    return null
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalComposeUiApi::class)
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
    var planningSection by rememberSaveable { mutableStateOf<String?>(null) }
    var planningRecord by rememberSaveable { mutableStateOf<String?>(null) }
    val draftFiles = model.attachments(chat)
    var followUpMode by rememberSaveable(chat.id, chat.group) { mutableStateOf("queue") }
    var replyId by rememberSaveable { mutableStateOf<String?>(null) }
    var branchId by rememberSaveable { mutableStateOf<String?>(null) }
    var editing by remember { mutableStateOf<Message?>(null) }
    val reply = replyId?.let(rowsById::get)
    var selectedRowId by remember(chat) { mutableStateOf<String?>(null) }
    var addMenu by remember { mutableStateOf(false) }
    var moreMenu by remember { mutableStateOf(false) }
    var workspaceBusy by remember { mutableStateOf(false) }
    var focused by remember { mutableStateOf(false) }
    var selectedPending by rememberSaveable { mutableStateOf<String?>(null) }
    var artifactId by rememberSaveable { mutableStateOf<String?>(null) }
    var jumpTarget by rememberSaveable { mutableStateOf<String?>(null) }
    var exchange by rememberSaveable { mutableStateOf<String?>(null) }
    val focus = LocalFocusManager.current
    val insertDraft: (String) -> Unit = { insertion ->
        val selection = input.selection
        val value = input.text.replaceRange(selection.min, selection.max, insertion)
        input = TextFieldValue(value, TextRange(selection.min + insertion.length))
        model.draft(chat, value)
    }
    val voice = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        if (model.activeChat == chat) {
            result.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull()?.let(insertDraft)
        }
    }
    val download = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/octet-stream")) { uri ->
        val id = artifactId
        if (uri != null && id != null) model.saveArtifact(id, uri)
        artifactId = null
    }
    var activePreview by remember(chat) { mutableStateOf<PreviewTarget?>(null) }
    @Suppress("DEPRECATION") val clipboard = LocalClipboardManager.current
    val saveArtifact: (JSONObject) -> Unit = {
        artifactId = it.text("id")
        download.launch(it.text("name").ifBlank { "entra-attachment" })
    }
    val handleFileLink: (String?, ParsedFileLink) -> Unit = { msgId, fileLink ->
        if (fileLink.previewable && msgId != null) {
            activePreview = PreviewTarget.MessageFile(msgId, fileLink)
        } else {
            clipboard.setText(AnnotatedString(fileLink.path))
            scope.launch { snackbar.showSnackbar("已复制路径：${fileLink.fileName}") }
        }
    }
    val handleWebLink: (String) -> Unit = { url ->
        activePreview = PreviewTarget.WebPage(url)
    }

    val openImages: (List<JSONObject>, Int) -> Unit = { list, idx -> activePreview = PreviewTarget.ImageGallery(list, idx) }
    val openArtifact: (JSONObject) -> Unit = {
        activePreview = if (it.previewImage()) PreviewTarget.ImageGallery(listOf(it), 0) else PreviewTarget.Artifact(it)
    }
    activePreview?.let { previewTarget ->
        FullScreenPreviewHost(
            model = model,
            target = previewTarget,
            saveArtifact = saveArtifact,
            onOpenWebLink = handleWebLink,
            onNotice = { msg -> scope.launch { snackbar.showSnackbar(msg) } },
        ) { activePreview = null }
    }

    exchange?.let { messageId ->
        AssistantExchange(model, chat, messageId, openArtifact) { exchange = null }
        return
    }

    if (sheet == "profile") {
        ProfilePage(model, chat, snackbar, openArtifact, workbenches = { sheet = "profile-workbenches" }, initialSection = planningSection, initialRecord = planningRecord) {
            sheet = null
            planningSection = null
            planningRecord = null
        }
        return
    }

    val thread = model.threads.find { it.id == chat.id }
    val workspace = thread?.takeIf { it.kind == "side" }
    val parentChat = when (thread?.kind) {
        "side" -> (model.threads.find { it.id == thread.parent && !it.archived } ?: model.main(thread.botId))?.let { ChatKey(it.id) }
        "channel" -> model.source(chat.id).takeUnless { it == chat }
        else -> null
    }
    val leaveChat: () -> Unit = {
        if (parentChat == null) model.leave() else model.open(parentChat)
    }
    if (sheet == "workbenches" || sheet == "profile-workbenches" || sheet == "return-workbenches") model.bot(chat)?.let { bot ->
        BotWorkspacesPage(model, bot, chat, snackbar, back = {
            val origin = sheet
            sheet = if (origin == "profile-workbenches") "profile" else null
            if (origin == "return-workbenches") leaveChat()
        }, open = { sheet = null })
        return
    }

    val link = model.messageLink?.takeIf { it.conversation == chat }
    val openPlanningRecord: (String, String) -> Unit = { section, id ->
        planningSection = section
        planningRecord = id
        sheet = "profile"
    }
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
    val colors = MaterialTheme.colorScheme
    val group = model.group(chat).takeIf { chat.group }
    val members = model.groupMembers(group)
    val palette = LocalWorkbenchNavigation.current.avatarColors
    val memberColors = remember(members, palette) {
        members.filter { avatarTone(it) != "white" }.mapNotNull { bot ->
            palette[avatarTone(bot)]?.let { bot.name to it }
        }.toMap()
    }
    val runtimeBot = if (group == null) model.bot(chat) else model.botWithAddress(group.lead)
    val chatFont = LocalChatFontSize.current
    val chatTextStyle = MaterialTheme.typography.bodyMedium.copy(
        fontSize = chatFont.sizeSp.sp,
        lineHeight = chatFont.lineHeightSp.sp,
    )
    val back: () -> Unit = {
        focus.clearFocus()
        if (workspace != null) sheet = "return-workbenches" else leaveChat()
    }
    BackHandler(enabled = (workspace != null || parentChat != null) && sheet == null && editing == null && branchId == null && selectedPending == null,
        onBack = back)
    val archived = thread?.archived == true
    val parent = runtimeBot?.let { model.main(it.id) }
    val statusInset = WindowInsets.safeDrawing.asPaddingValues().calculateTopPadding()
    // Keep the first timestamp below the opaque part of the scrim, including the workspace toolbar.
    val headerHeight = statusInset + if (workspace == null) 84.dp else 132.dp
    val showLoadError = model.connected && transcript.error != null
    val approvalIds = remember(rows) { rows.mapNotNull { it.assistantInteraction?.string("approvalId") }.toSet() }
    val requests = model.pending.values.filter { model.source(it.conversationId) == chat && it.id !in approvalIds }
    val sending = model.sending(chat)
    val replyReady = replyId == null || (reply != null && (reply.partIndex == null || transcript.canReplyToParts))
    val hasContent = input.text.isNotBlank() || draftFiles.isNotEmpty()
    val sendEnabled = model.connected && !archived && hasContent &&
        input.composition == null && !sending && (!chat.group || !running) && replyReady
    val stopBusy = model.stopping(chat)
    val groupRunning = chat.group && (groupLive.isNotEmpty() || transcript.channelRunsCount > 0)
    val canStop = stopBusy || (!hasContent && if (chat.group) groupRunning else (sending || running))
    val activeFollowUpMode = if (!chat.group && running) (if (workspace == null) "steer" else followUpMode) else null
    val firstUnread = model.firstUnreadMessageId(chat)
    val activityByRow = remember(rows, transcript.channelTaskActivities, chat.group) {
        if (!chat.group || transcript.channelTaskActivities.isEmpty()) emptyMap()
        else {
            val map = mutableMapOf<String, MutableList<ChannelTaskActivity>>()
            for (activity in transcript.channelTaskActivities) {
                val targetRow = rows.lastOrNull { it.createdAt <= activity.createdAt } ?: rows.firstOrNull()
                if (targetRow != null) map.getOrPut(targetRow.rowId) { mutableListOf() }.add(activity)
            }
            map
        }
    }
    val submit: () -> Unit = {
        if (sendEnabled) {
            val text = input.text
            val files = draftFiles.toList()
            val acceptedReplyId = replyId
            val mode = activeFollowUpMode
            model.send(chat, text, files, reply?.reference, followUpMode = mode) {
                if (input.text == text) input = TextFieldValue("")
                if (replyId == acceptedReplyId) replyId = null
            }
            scope.launch { lazy.scrollToItem(0) }
        }
    }
    val membersOpen = sheet == "members" && group != null
    val memberBackdrop = if (membersOpen) Modifier.blur(8.dp).semantics { invisibleToUser() } else Modifier
    Box(Modifier.fillMaxSize().imePadding()) {
        Box(Modifier.fillMaxSize().then(memberBackdrop)) {
            Scaffold(
                contentWindowInsets = WindowInsets(0),
                containerColor = colors.surface,
                snackbarHost = { SnackbarHost(snackbar) },
                bottomBar = {
                    Column(Modifier.navigationBarsPadding().fillMaxWidth().padding(start = 12.dp, end = 12.dp, bottom = 16.dp)) {
                        ChatConnectionNotice(model.workspaceConnection, model::reconnect)
                        if (archived) {
                            Row(Modifier.fillMaxWidth().padding(horizontal = 4.dp),
                                horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                Text("此工作台已归档", style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
                                TextButton({ model.setWorkspaceArchive(chat, archived = false) }, enabled = model.connected, colors = neutralTextColors()) { Text("恢复工作台") }
                            }
                        } else {
                            if (requests.isNotEmpty()) {
                                val item = requests.first()
                                TextButton({ selectedPending = item.id }, colors = neutralTextColors()) {
                                    Text("${requests.size} 项待处理 · ${item.summary}", maxLines = 2, overflow = TextOverflow.Ellipsis)
                                }
                            }
                            if (model.connected && running && !stopBusy && runtimeBot != null) {
                                val state = model.avatarState(runtimeBot, chat)
                                val run = model.live(chat)
                                val runId = run?.id ?: thread?.runId
                                val label = remember(state, runId, run?.runningSteps, rows) {
                                    executionLabel(state, runId, run?.runningSteps?.values?.lastOrNull(), rows)
                                }
                                if (label != null) {
                                    Row(Modifier.fillMaxWidth().padding(start = 10.dp, end = 10.dp, bottom = 6.dp),
                                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                        BotAvatar(runtimeBot, 20.dp, state)
                                        Text(label, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant,
                                            maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    }
                                }
                            }
                            val mentionQuery = if (chat.group && group != null && input.selection.collapsed && input.composition == null) {
                                activeMentionQuery(input.text, input.selection.start)
                            } else null
                            if (mentionQuery != null) {
                                val candidates = buildList {
                                    add(null to "所有人")
                                    for (member in members) add(member to member.name)
                                }.filter { (_, name) -> name.contains(mentionQuery.query, ignoreCase = true) }
                                if (candidates.isNotEmpty()) {
                                    Surface(
                                        Modifier.fillMaxWidth().padding(bottom = 6.dp).heightIn(max = 220.dp),
                                        shape = RoundedCornerShape(16.dp),
                                        color = colors.surfaceContainer,
                                        border = BorderStroke(1.dp, colors.outlineVariant),
                                        shadowElevation = 4.dp,
                                    ) {
                                        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(vertical = 4.dp)) {
                                            for ((member, name) in candidates) {
                                                Row(
                                                    Modifier.fillMaxWidth().clickable(role = Role.Button) {
                                                        val replacement = "@$name "
                                                        val updated = input.text.replaceRange(mentionQuery.start, mentionQuery.end, replacement)
                                                        input = TextFieldValue(updated, TextRange(mentionQuery.start + replacement.length))
                                                        model.draft(chat, updated)
                                                    }.padding(horizontal = 12.dp, vertical = 9.dp),
                                                    verticalAlignment = Alignment.CenterVertically,
                                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                                ) {
                                                    if (member != null) BotAvatar(member, 24.dp)
                                                    else Box(
                                                        Modifier.size(24.dp).background(colors.primaryContainer, CircleShape),
                                                        contentAlignment = Alignment.Center,
                                                    ) {
                                                        Text("@", style = MaterialTheme.typography.labelMedium, color = colors.primary)
                                                    }
                                                    Text(name, Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium,
                                                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                                                    if (member == null) {
                                                        Text("通知全部成员", style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant)
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                            if (transcript.queuedPrompts.isNotEmpty() && !chat.group) {
                                Column(Modifier.fillMaxWidth().padding(bottom = 6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                    for (entry in transcript.queuedPrompts) {
                                        val isMain = workspace == null
                                        val snippet = entry.content.trim().ifBlank { "${entry.artifacts.size} 个附件" }
                                        val statusLabel = when {
                                            entry.status == "queued" && isMain -> "当前回复结束后优先处理"
                                            entry.status == "queued" && entry.steerUnsupported -> "当前运行器不支持追加，已排队"
                                            entry.status == "queued" -> "排队中 · 等待当前回复结束"
                                            entry.status == "failed" -> "消息未处理"
                                            entry.status == "cancelled" -> "已取消"
                                            else -> ""
                                        }
                                        Surface(
                                            Modifier.fillMaxWidth(),
                                            shape = RoundedCornerShape(12.dp),
                                            color = colors.surfaceContainer,
                                            border = BorderStroke(1.dp, colors.outlineVariant),
                                        ) {
                                            Row(Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                                Column(Modifier.weight(1f)) {
                                                    Text(snippet, style = MaterialTheme.typography.bodySmall,
                                                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                                                    if (statusLabel.isNotEmpty()) {
                                                        Text(statusLabel, style = MaterialTheme.typography.labelSmall,
                                                            color = colors.onSurfaceVariant)
                                                    }
                                                }
                                                val steerRun = entry.steerRunId
                                                if (!isMain && entry.status == "queued" && !stopBusy && steerRun != null) {
                                                    TextButton({ model.steerQueued(chat, entry.id, steerRun) },
                                                        enabled = model.connected, colors = neutralTextColors()) {
                                                        Text("改为追加")
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                            if (!chat.group && workspace == null && model.connected) {
                                WakeBanner(model, running) { sheet = "wakes" }
                            }
                            if (!chat.group && running && model.connected) {
                                Row(Modifier.fillMaxWidth().padding(horizontal = 6.dp, vertical = 2.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    if (workspace != null) {
                                        FilterChip(followUpMode == "queue", { followUpMode = "queue" }, { Text("排队") })
                                        FilterChip(followUpMode == "steer", { followUpMode = "steer" }, { Text("追加") })
                                    } else {
                                        Text("运行中发送将优先处理", style = MaterialTheme.typography.labelSmall,
                                            color = colors.onSurfaceVariant)
                                    }
                                }
                            }
                            val shape = RoundedCornerShape(24.dp)
                            val elevation = if (LocalDarkAppearance.current) 0.dp else 2.dp
                            Column(Modifier.fillMaxWidth().shadow(elevation, shape)
                                .border(1.dp, if (focused) colors.onSurfaceVariant else colors.outlineVariant, shape)
                                .background(colors.surfaceContainer, shape).padding(6.dp)) {
                                if (replyId != null) {
                                    val quoted = reply?.let { stripInteractionPrefix(it.content, it.assistantInteraction) }.orEmpty()
                                    ComposerTag("回复 · " + quoted.ifBlank { "消息" }) { replyId = null }
                                }
                                if (draftFiles.isNotEmpty()) {
                                    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 4.dp, vertical = 4.dp),
                                        horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                        for (file in draftFiles) key(file.id) {
                                            DraftAttachmentChip(file) { model.removeAttachment(chat, file.id) }
                                        }
                                    }
                                }
                                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                    Box {
                                        ComposerButton("添加附件或工具", enabled = true, highlighted = false, { addMenu = true }) {
                                            MobileIcon(R.drawable.kubai_plus, 18.dp)
                                        }
                                        DropdownMenu(addMenu, { addMenu = false }, shape = RoundedCornerShape(14.dp), containerColor = colors.surfaceContainer) {
                                            DropdownMenuItem(leadingIcon = { MobileIcon(R.drawable.kubai_plus) }, text = { Text("附件") }, onClick = { addMenu = false; sheet = "attachment" })
                                            if (!chat.group) DropdownMenuItem(leadingIcon = { MobileIcon(R.drawable.kubai_sparkles) }, text = { Text("技能") }, onClick = {
                                                addMenu = false
                                                sheet = "skills"
                                            })
                                        }
                                    }
                                    val hint = when {
                                        !model.connected -> stringResource(R.string.workspace_draft_placeholder)
                                        chat.group -> "输入消息，可用 @ 点名"
                                        workspace != null && rows.isEmpty() -> "输入指令开始工作台任务"
                                        workspace != null -> "在工作区中继续发消息"
                                        else -> "发消息给 ${model.title(chat)}"
                                    }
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
                                        modifier = Modifier.weight(1f).heightIn(max = 120.dp).padding(horizontal = 4.dp, vertical = 6.dp)
                                            .onFocusChanged { focused = it.hasFocus }.semantics { contentDescription = "消息输入" },
                                        textStyle = chatTextStyle.copy(color = colors.onSurface),
                                        cursorBrush = SolidColor(colors.primary),
                                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                                        keyboardActions = KeyboardActions(onSend = { submit() }),
                                        decorationBox = { field ->
                                            if (input.text.isEmpty()) Text(hint, maxLines = 1, overflow = TextOverflow.Ellipsis,
                                                color = colors.onSurfaceVariant, style = chatTextStyle)
                                            field()
                                        },
                                    )
                                    ComposerButton("语音输入", enabled = true, highlighted = false, action = {
                                        focus.clearFocus()
                                        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                                            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                                        try {
                                            voice.launch(intent)
                                        } catch (_: ActivityNotFoundException) {
                                            scope.launch { snackbar.showSnackbar("此设备没有可用的语音输入服务") }
                                        }
                                    }) { MobileIcon(R.drawable.kubai_mic, 17.dp, colors.onSurfaceVariant) }
                                    val label = when {
                                        stopBusy -> "正在停止"
                                        canStop -> "停止生成"
                                        sending -> "正在发送"
                                        activeFollowUpMode == "steer" -> "优先发送"
                                        activeFollowUpMode == "queue" -> "排队发送"
                                        else -> "发送消息"
                                    }
                                    ComposerButton(label, if (canStop) !stopBusy && model.connected else sendEnabled,
                                        highlighted = sendHighlighted(sendEnabled, canStop, sending),
                                        action = {
                                            if (canStop) {
                                                if (chat.group) model.stopChannel(chat) else model.stop(chat)
                                            } else submit()
                                        }) {
                                        when {
                                            stopBusy || sending && !canStop ->
                                                CircularProgressIndicator(Modifier.size(16.dp), color = colors.inverseOnSurface, strokeWidth = 2.dp)
                                            canStop -> MobileIcon(R.drawable.kubai_square, 14.dp, colors.inverseOnSurface)
                                            else -> MobileIcon(R.drawable.kubai_arrow_up, 19.dp,
                                                tint = if (sendEnabled) colors.inverseOnSurface else colors.onSurfaceVariant)
                                        }
                                    }
                                }
                            }
                        }
                    }
                },
            ) { padding ->
                Column(Modifier.fillMaxSize().padding(padding)) {
                    if (showLoadError) Box(Modifier.fillMaxWidth().padding(top = headerHeight)) {
                        transcript.error?.let { RetryRow(it, "重试") { model.load(chat, force = true) } }
                    }
                    Box(Modifier.weight(1f).fillMaxWidth().clickable(interactionSource = null, indication = null) {
                        selectedRowId = null
                    }) {
                        if (!transcript.loaded && transcript.working) {
                            CircularProgressIndicator(Modifier.align(Alignment.Center))
                        }
                        if (!transcript.loaded && !transcript.working && model.workspaceConnection == WorkspaceConnection.Offline) {
                            Text(stringResource(R.string.workspace_no_cached_history), Modifier.align(Alignment.Center),
                                color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
                        }
                        LazyColumn(
                            state = lazy, reverseLayout = true, modifier = Modifier.fillMaxSize(),
                            contentPadding = PaddingValues(start = 16.dp, end = 16.dp,
                                top = if (showLoadError) 6.dp else headerHeight, bottom = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(12.dp, Alignment.Top),
                        ) {
                            if (live != null || running) item("live") {
                                LiveMessages(live, model, chat, openImages, openArtifact, isWorkspace = workspace != null, onWebLink = handleWebLink)
                            }
                            items(groupLive, key = { (_, reply) -> "live:${reply.id}" }) { (member, reply) ->
                                val source = ChatKey(member.id)
                                LiveMessages(reply, model, source, openImages, openArtifact, author = member.botId,
                                    stop = { model.stop(source) }, memberColors = memberColors, isWorkspace = false, onWebLink = handleWebLink)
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
                                        if (row.rowId == firstUnread) {
                                            Row(Modifier.fillMaxWidth().padding(vertical = 4.dp),
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                                HorizontalDivider(Modifier.weight(1f), color = colors.primary.copy(alpha = .45f))
                                                Text("以下为新消息", style = MaterialTheme.typography.labelSmall, color = colors.primary)
                                                HorizontalDivider(Modifier.weight(1f), color = colors.primary.copy(alpha = .45f))
                                            }
                                        }
                                        if (day != null && day != messageDay(previous?.createdAt.orEmpty())) {
                                            val today = LocalDate.now()
                                            val label = when (day) {
                                                today -> "今天"
                                                today.minusDays(1) -> "昨天"
                                                else -> "${day.monthValue}/${day.dayOfMonth}"
                                            }
                                            Box(Modifier.fillMaxWidth().padding(vertical = 5.dp), contentAlignment = Alignment.Center) {
                                                MonoLabel(listOf(label, shortTime(row.createdAt).takeIf { day == today }).filterNotNull().joinToString(" "))
                                            }
                                        }
                                        row.quote?.let { quote ->
                                            val original = rowsById[quote.target.rowId] ?: rows.firstOrNull { it.matchesRow(quote.target.rowId) }
                                            val presentation = resolveMessageQuote(
                                                row = row,
                                                original = original,
                                                replyTarget = transcript.replyTargets[quote.target.id],
                                                botId = model.bot(chat)?.id,
                                                chatId = chat.id,
                                                hasEarlier = transcript.before != null,
                                            ) ?: return@let
                                            val modifier = when (val action = presentation.action) {
                                                is QuoteAction.OpenWorkspace -> Modifier.clickable(role = Role.Button) {
                                                    val target = ChatKey(action.conversationId)
                                                    model.open(target, ChatMessageLink(
                                                        target,
                                                        action.interaction.string("peerMessageId"),
                                                        action.interaction.text("requestId"),
                                                        "reply",
                                                        action.interaction.string("traceRunId"),
                                                    ))
                                                }
                                                is QuoteAction.Jump -> Modifier.clickable(role = Role.Button) {
                                                    jumpTarget = action.targetRowId
                                                }
                                                null -> Modifier
                                            }
                                            Row(Modifier.fillMaxWidth(),
                                                horizontalArrangement = if (row.mine) Arrangement.End else Arrangement.Start) {
                                                Text("引用 · " + presentation.text,
                                                    Modifier.widthIn(max = 560.dp).then(modifier)
                                                        .padding(horizontal = 8.dp, vertical = 3.dp),
                                                    maxLines = 2, overflow = TextOverflow.Ellipsis,
                                                    style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
                                            }
                                        }
                                        val approvalId = row.assistantInteraction?.string("approvalId")
                                        if (approvalId != null) {
                                            val snapshot = transcript.approvals[approvalId]
                                            ApprovalMessage(row, model.approvalStatus(approvalId, snapshot),
                                                model.connected && model.pendingApproval(approvalId, snapshot) != null) {
                                                selectedPending = approvalId
                                            }
                                        } else MessageBubble(row, model, chat, openImages, openArtifact, showAuthor = !sameGroup(previous) && chat.group,
                                            continues = sameGroup(previous), followed = sameGroup(next), selected = selectedRowId == row.rowId,
                                            isWorkspace = workspace != null,
                                            memberColors = memberColors,
                                            onFileLink = handleFileLink,
                                            onWebLink = handleWebLink,
                                            openExchange = { exchange = row.id },
                                            openPlanning = openPlanningRecord,
                                            select = { selectedRowId = if (selectedRowId == row.rowId) null else row.rowId },
                                            quote = if (chat.group && !archived) ({ replyId = row.rowId }) else null,
                                            reply = if (!archived && (row.partIndex == null || transcript.canReplyToParts)) {
                                                {
                                                    replyId = row.rowId
                                                    if (chat.group && row.author in group?.members.orEmpty()) (members.find { it.id == row.author }?.name ?: row.authorName)?.let { name ->
                                                        val mention = "@$name "
                                                        if (!input.text.startsWith(mention)) {
                                                            val value = mention + input.text
                                                            input = TextFieldValue(value, TextRange(value.length))
                                                            model.draft(chat, value)
                                                        }
                                                    }
                                                }
                                            } else null,
                                            edit = if (!chat.group && !archived && !sending && model.connected &&
                                                transcript.editableMessageId == row.id && row.run != null) {
                                                { editing = row }
                                            } else null,
                                            branch = if (workspace != null && !chat.group && !archived && model.connected && next?.id != row.id) {
                                                { branchId = row.id }
                                            } else null)
                                        val isLastPart = next?.id != row.id
                                        val promptFailure = if (!chat.group && isLastPart) transcript.promptFailures[row.id] else null
                                        if (promptFailure != null) {
                                            Surface(
                                                Modifier.fillMaxWidth(),
                                                shape = RoundedCornerShape(12.dp),
                                                color = colors.errorContainer.copy(alpha = .45f),
                                                border = BorderStroke(1.dp, colors.error.copy(alpha = .35f)),
                                            ) {
                                                Row(Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                                                    verticalAlignment = Alignment.CenterVertically,
                                                    horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                                    Text(promptFailureText(promptFailure, !row.mine),
                                                        Modifier.weight(1f),
                                                        style = MaterialTheme.typography.bodySmall,
                                                        color = colors.error)
                                                    if (!archived && model.connected && !sending && !running &&
                                                        transcript.editableMessageId == row.id && row.run != null) {
                                                        TextButton({
                                                            model.reprocess(chat, row, row.content, done = {},
                                                                error = { msg -> scope.launch { snackbar.showSnackbar(msg) } }) {
                                                                scope.launch { lazy.scrollToItem(0) }
                                                            }
                                                        }, colors = neutralTextColors()) { Text("重试") }
                                                    }
                                                }
                                            }
                                        }
                                        if (chat.group && row.mine) {
                                            val failures = transcript.channelFailures.filter { it.prompt == row.id }
                                            for (failure in failures) {
                                                val retryState = transcript.channelRetryStates.find {
                                                    it.prompt == failure.prompt && it.agentId == failure.agentId
                                                }?.state
                                                val retrying = retryState == "running" || retryState == "queued"
                                                val memberBot = model.botWithAddress(failure.agentId)
                                                val memberName = memberBot?.name ?: "群成员"
                                                Surface(
                                                    Modifier.fillMaxWidth(),
                                                    shape = RoundedCornerShape(12.dp),
                                                    color = colors.surfaceContainer,
                                                    border = BorderStroke(1.dp, colors.outlineVariant),
                                                ) {
                                                    Row(Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                                                        verticalAlignment = Alignment.CenterVertically,
                                                        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                                        BotAvatar(memberBot, 22.dp)
                                                        Text(
                                                            if (retrying) "正在重新投递给$memberName" else "未能送达$memberName",
                                                            Modifier.weight(1f),
                                                            style = MaterialTheme.typography.bodySmall,
                                                            color = if (retrying) colors.onSurfaceVariant else colors.error,
                                                        )
                                                        if (!archived && !retrying) {
                                                            TextButton({ model.retryChannelMember(chat, failure.prompt, failure.agentId) },
                                                                enabled = model.connected, colors = neutralTextColors()) { Text("重试") }
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                        activityByRow[row.rowId]?.forEach { activity ->
                                            val label = when (activity.taskStatus) {
                                                "FOR_REVIEW" -> "已收到结果，待验收"
                                                "COMPLETED" -> "已交付"
                                                "FAILED" -> "任务失败"
                                                "CANCELLED" -> "已取消"
                                                else -> taskActivityLabel(activity.workspaceActivity)
                                            }
                                            Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
                                                ChatActivity({
                                                    val targetWorkspace = activity.workspaceId?.takeIf { activity.workspaceActivity == "started" }
                                                    if (targetWorkspace != null) model.open(ChatKey(targetWorkspace))
                                                    else openPlanningRecord("tasks", activity.taskId)
                                                }, plain = true) {
                                                    MobileIcon(R.drawable.kubai_list_check, 15.dp)
                                                    Text(label)
                                                    if (activity.taskTitle.isNotBlank()) {
                                                        Text(activity.taskTitle, Modifier.weight(1f, fill = false),
                                                            maxLines = 1, overflow = TextOverflow.Ellipsis)
                                                    }
                                                }

                                            }
                                        }
                                    }
                                }
                            }
                            if (transcript.before != null) item("earlier") {
                                Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                                    TextButton({ model.load(chat, earlier = true) }, enabled = model.connected && !transcript.working, colors = neutralTextColors()) {
                                        Text(if (transcript.working) "正在加载" else "加载更早消息")
                                    }
                                }
                            }
                        }
                        if (transcript.loaded && transcript.messages.isEmpty() && liveCount == 0) {
                            Column(Modifier.align(Alignment.Center).padding(24.dp), horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                if (workspace == null) {
                                    if (chat.group) GroupAvatar(model.groupMembers(group), 76.dp) else BotAvatar(model.bot(chat), 84.dp, model.avatarState(model.bot(chat), chat), animate = true)
                                    Text(model.title(chat), style = MaterialTheme.typography.titleLarge)
                                } else {
                                    Box(Modifier.size(52.dp).background(colors.surfaceContainer, RoundedCornerShape(18.dp)),
                                        contentAlignment = Alignment.Center) { MobileIcon(R.drawable.kubai_waypoints, 23.dp) }
                                    Text("新后台工作台已就绪", style = MaterialTheme.typography.titleMedium)
                                    Text("发送首条指令即可在独立工作区运行，完成后会自动回传摘要。",
                                        style = MaterialTheme.typography.bodyMedium, color = colors.onSurfaceVariant,
                                        textAlign = TextAlign.Center)
                                }
                            }
                        }
                        Box(Modifier.align(Alignment.BottomCenter).fillMaxWidth().height(28.dp)
                            .background(Brush.verticalGradient(listOf(Color.Transparent, colors.surface))))
                        if (away) FilledTonalButton({ scope.launch { lazy.scrollToItem(0) } },
                            Modifier.align(Alignment.BottomCenter).padding(bottom = 8.dp)) {
                            MobileIcon(R.drawable.kubai_chevron_down, 24.dp)
                            Text("回到最新")
                        }
                    }
                }
            }
            ChatHeader(model, chat, workspace, parentChat != null, running, back,
                inspect = {
                    focus.clearFocus()
                    sheet = if (group == null) "profile" else "members"
                }, menuOpen = moreMenu, toggleMenu = {
                    focus.clearFocus()
                    moreMenu = !moreMenu
                }, dismissMenu = { moreMenu = false }) {
                if (group == null) {
                    ChatMenuItem("自动唤醒设置", R.drawable.kubai_activity, enabled = model.connected) {
                        moreMenu = false
                        sheet = "wakes"
                    }
                    ChatMenuItem("上下文用量", R.drawable.kubai_activity, enabled = model.connected) {
                        moreMenu = false
                        sheet = "usage"
                    }
                    val count = runtimeBot?.let { bot -> model.workspaces(bot.id).count { !it.archived } } ?: 0
                    ChatMenuItem("切换工作台", R.drawable.kubai_waypoints, value = count.toString(), navigate = true,
                        enabled = runtimeBot != null) { moreMenu = false; sheet = "workbenches" }
                    ChatMenuItem("新建后台工作台", R.drawable.kubai_plus,
                        enabled = model.connected && parent != null && !workspaceBusy) {
                        moreMenu = false
                        workspaceBusy = true
                        parent?.let { model.createWorkspace(ChatKey(it.id), NewWorkbenchTitle, done = { workspaceBusy = false }) }
                    }
                }
                if (runtimeBot != null) {
                    val override = workspace?.runtimeOverride
                    val modelLabel = (override?.modelName ?: runtimeBot.model).substringAfterLast('/').ifBlank { "默认" }
                    val effortLabel = (if (override != null) override.reasoningEffort else runtimeBot.reasoning)?.let(::reasoningLabel)
                    val detail = if (override != null) "$modelLabel · 已覆盖" else modelLabel
                    val runtimeEnabled = model.connected && if (workspace != null) !running else !model.assistantRunning(runtimeBot.id)
                    ChatMenuItem("模型与推理强度", R.drawable.kubai_zap,
                        detail = detail, value = effortLabel, navigate = true,
                        tint = colors.primary, enabled = runtimeEnabled) {
                        moreMenu = false
                        sheet = "runtime"
                    }
                }
                ChatMenuItem(if (group == null) "助手资料" else "群聊资料", R.drawable.kubai_settings, navigate = true) {
                    moreMenu = false
                    sheet = "profile"
                }
                if (group == null) {
                    HorizontalDivider(Modifier.padding(horizontal = 6.dp, vertical = 4.dp), color = colors.outlineVariant)
                    ChatMenuItem(if (archived) "恢复工作台" else "归档当前工作台", R.drawable.kubai_archive,
                        tint = colors.onSurfaceVariant, enabled = workspace != null && model.connected && !running && !workspaceBusy) {
                        moreMenu = false
                        model.setWorkspaceArchive(chat, archived = !archived)
                    }
                }
            }
            if (moreMenu) Box(Modifier.matchParentSize().background(Color.Black.copy(alpha = .45f)))
        }
        if (membersOpen) GroupMembersOverlay(model, group) { sheet = null }
    }
    when (sheet) {
        "wakes" -> if (!chat.group) AutomaticWakeSheet(model) { sheet = null }
        "usage" -> if (!chat.group) ChatUsageSheet(model, chat, running) { sheet = null }
        "runtime" -> runtimeBot?.let { RuntimeSheet(model, it, workspace = workspace) { sheet = null } }
        "attachment" -> AttachmentPickerSheet(draftFiles, close = { sheet = null }) { files ->
            model.addAttachments(chat, files)
        }
        "skills" -> ChatSkillSheet(model, model.bot(chat)?.id, close = { sheet = null }) { slug ->
            insertDraft("@$slug ")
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
            dismissButton = { TextButton({ editing = null }, enabled = !busy, colors = neutralTextColors()) { Text("取消") } },
            confirmButton = {
                TextButton({
                    busy = true
                    error = null
                    model.reprocess(chat, message, text, done = { busy = false }, error = { error = it }) {
                        editing = null
                        scope.launch { lazy.scrollToItem(0) }
                    }
                }, enabled = !busy && text.isNotBlank() && model.connected, colors = neutralTextColors()) { Text("重新处理") }
            })
    }
    branchId?.let { source ->
        var name by rememberSaveable(source) { mutableStateOf("") }
        AlertDialog(onDismissRequest = { branchId = null }, title = { Text("从这条消息创建工作区") },
            text = { OutlinedTextField(name, { name = it.take(160) }, label = { Text("工作区名称") }, singleLine = true) },
            dismissButton = { TextButton({ branchId = null }, colors = neutralTextColors()) { Text("取消") } },
            confirmButton = {
                TextButton({ model.createWorkspace(chat, name.trim(), source); branchId = null },
                    enabled = model.connected && name.isNotBlank(), colors = neutralTextColors()) { Text("创建工作区") }
            })
    }
    val selectedApproval = selectedPending?.let { model.pendingApproval(it, transcript.approvals[it]) }
    LaunchedEffect(selectedPending, selectedApproval) {
        if (selectedApproval == null) selectedPending = null
    }
    selectedApproval?.let { item ->
        ApprovalSheet(model, item, close = { selectedPending = null })
    }
}

@Composable
private fun ColumnScope.ChatConnectionNotice(state: WorkspaceConnection, retry: () -> Unit) {
    if (state == WorkspaceConnection.Connected) return
    val colors = MaterialTheme.colorScheme
    val offline = state == WorkspaceConnection.Offline
    Surface(Modifier.align(Alignment.CenterHorizontally).padding(bottom = 8.dp),
        color = colors.surfaceContainer, contentColor = colors.onSurfaceVariant,
        shape = CircleShape, border = BorderStroke(1.dp, colors.outlineVariant), shadowElevation = 2.dp) {
        val action = if (offline) Modifier.clickable(role = Role.Button, onClick = retry) else Modifier
        Row(action.heightIn(min = 36.dp).padding(horizontal = 14.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (offline) MobileIcon(R.drawable.kubai_wifi_off, 16.dp)
            else CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 1.5.dp)
            Text(stringResource(state.label), style = MaterialTheme.typography.labelMedium)
            if (offline) {
                Box(Modifier.width(1.dp).height(14.dp).background(colors.outline))
                Text(stringResource(R.string.workspace_reconnect), color = colors.onSurface, style = MaterialTheme.typography.labelMedium)
            }
        }
    }
}

// Draw before applying insets so scrolling messages never show through system icons.
internal fun Modifier.chatHeaderBackground(surface: Color) = drawBehind {
    drawRect(Brush.verticalGradient(
        colors = listOf(surface, surface.copy(alpha = 0f)),
        startY = (size.height - 32.dp.toPx()).coerceAtLeast(0f),
        endY = size.height,
    ))
}

@Composable
private fun ChatHeader(
    model: Workbench, chat: ChatKey, workspace: Thread?, hasParent: Boolean, running: Boolean,
    back: () -> Unit, inspect: () -> Unit, menuOpen: Boolean, toggleMenu: () -> Unit, dismissMenu: () -> Unit,
    actions: @Composable ColumnScope.() -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val members = model.groupMembers(model.group(chat).takeIf { chat.group })
    val pillColor = colors.surfaceContainer.copy(alpha = .95f)
    Column(Modifier.fillMaxWidth().chatHeaderBackground(colors.surface)
        .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top))
        .padding(start = 12.dp, end = 12.dp, top = 12.dp, bottom = 32.dp),
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Box(Modifier.fillMaxWidth()) {
            val backLabel = when {
                workspace != null -> "返回工作台列表"
                hasParent -> "返回上级对话"
                else -> "返回助手列表"
            }
            HeaderButton(backLabel, back, Modifier.align(Alignment.CenterStart).alpha(if (menuOpen) .48f else 1f)) {
                MobileIcon(R.drawable.kubai_arrow_left)
            }
            Surface(onClick = inspect, modifier = Modifier.align(Alignment.Center).alpha(if (menuOpen) .48f else 1f)
                .padding(horizontal = 48.dp)
                .widthIn(max = 420.dp).semantics { contentDescription = if (chat.group) "群聊成员" else "助手资料" },
                shape = CircleShape, color = pillColor, border = BorderStroke(1.dp, colors.outlineVariant)) {
                Row(Modifier.heightIn(min = 40.dp).padding(horizontal = 12.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (chat.group) GroupAvatar(members, 24.dp) else BotAvatar(model.bot(chat), 24.dp, model.avatarState(model.bot(chat)), animate = true)
                    val title = if (chat.group) model.title(chat)
                        else model.bot(chat)?.name ?: model.title(chat)
                    Text(title, Modifier.weight(1f, fill = false), style = MaterialTheme.typography.labelLarge,
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                    if (chat.group) MobileIcon(R.drawable.kubai_chevron_right, 16.dp, colors.onSurfaceVariant)
                }
            }
            Box(Modifier.align(Alignment.CenterEnd)) {
                HeaderButton(if (menuOpen) "关闭更多操作" else "更多操作", R.drawable.kubai_more_horizontal, toggleMenu)
                DropdownMenu(menuOpen, dismissMenu, modifier = Modifier.width(264.dp), offset = DpOffset(0.dp, 12.dp),
                    shape = RoundedCornerShape(24.dp), containerColor = colors.surfaceContainerLow.copy(alpha = .95f),
                    border = BorderStroke(1.dp, colors.outlineVariant), shadowElevation = 12.dp, content = actions)
            }
        }
        if (workspace != null) Row(Modifier.heightIn(min = 40.dp), verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp)) {
            MobileIcon(R.drawable.kubai_waypoints, 15.dp, colors.onSurfaceVariant)
            Text(workspace.title, Modifier.weight(1f, fill = false), style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (running && model.connected) WorkbenchRunningRing(model.reduceMotion, Modifier.size(12.dp))
            if (!workspace.archived && !menuOpen) HeaderButton("归档工作台", { model.setWorkspaceArchive(chat, archived = true) },
                filled = false, enabled = model.connected && !running && !model.sending(chat)) {
                MobileIcon(R.drawable.kubai_archive, 16.dp, colors.onSurfaceVariant)
            }
        }
    }
}

@Composable
private fun ChatMenuItem(
    title: String, icon: Int, value: String? = null, navigate: Boolean = false, enabled: Boolean = true,
    tint: Color = MaterialTheme.colorScheme.onSurface, detail: String? = null, action: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val foreground = if (enabled) tint else colors.onSurfaceVariant.copy(alpha = .55f)
    Row(Modifier.fillMaxWidth().padding(horizontal = 6.dp).clip(RoundedCornerShape(12.dp))
        .clickable(enabled = enabled, role = Role.Button, onClick = action)
        .heightIn(min = 40.dp).padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        MobileIcon(icon, 18.dp, foreground)
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.labelMedium,
                color = if (enabled) colors.onSurface else foreground, maxLines = 2, overflow = TextOverflow.Ellipsis)
            if (detail != null) MonoLabel(detail)
        }
        if (value != null || navigate) Row(verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            value?.let { MonoLabel(it, Modifier.widthIn(max = 72.dp)) }
            if (navigate) MobileIcon(R.drawable.kubai_chevron_right, 15.dp, colors.onSurfaceVariant)
        }
    }
}

@Composable
private fun ChatFade(modifier: Modifier, top: Boolean) {
    val surface = MaterialTheme.colorScheme.surface
    val colors = if (top) listOf(surface, Color.Transparent) else listOf(Color.Transparent, surface)
    Box(modifier.fillMaxWidth().height(28.dp).background(Brush.verticalGradient(colors)))
}

@Composable
internal fun ChatReplyColor(): Color =
    if (LocalDarkAppearance.current) Color(0xFF1E1E20) else Color(0xFFF2F2F4)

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
    var exchangePreview by remember(messageId) { mutableStateOf<PreviewTarget?>(null) }
    @Suppress("DEPRECATION") val clipboard = LocalClipboardManager.current
    val openExchangeWebLink: (String) -> Unit = { url -> exchangePreview = PreviewTarget.WebPage(url) }
    exchangePreview?.let { previewTarget ->
        FullScreenPreviewHost(
            model = model,
            target = previewTarget,
            saveArtifact = download,
            onOpenWebLink = openExchangeWebLink,
            onNotice = { model.report(it) },
        ) { exchangePreview = null }
    }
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
    val colors = MaterialTheme.colorScheme
    Column(Modifier.fillMaxSize().background(colors.surface).statusBarsPadding().navigationBarsPadding()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 12.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            HeaderButton("返回对话", R.drawable.kubai_arrow_left, close)
            Surface(Modifier.weight(1f), shape = CircleShape, color = colors.surfaceContainer,
                border = BorderStroke(1.dp, colors.outlineVariant)) {
                Row(Modifier.heightIn(min = 40.dp).padding(horizontal = 12.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                    verticalAlignment = Alignment.CenterVertically) {
                    if (participants.isEmpty()) Text("Bot 私聊记录", style = MaterialTheme.typography.labelMedium)
                    for ((index, participant) in participants.withIndex()) {
                        if (index > 0) Text("⇄", color = colors.onSurfaceVariant)
                        Row(Modifier.weight(1f, fill = false), verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            BotAvatar(model.botWithAddress(participant.text("id")), 20.dp)
                            Text(participant.text("name"), style = MaterialTheme.typography.labelMedium,
                                maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
            }
        }
        if (history == null) {
            Box(Modifier.fillMaxWidth().weight(1f), contentAlignment = Alignment.Center) {
                if (error == null) CircularProgressIndicator() else Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(error.orEmpty())
                    TextButton({ attempt++ }, colors = neutralTextColors()) { Text("重试") }
                }
            }
        } else Box(Modifier.fillMaxWidth().weight(1f)) {
            LazyColumn(Modifier.fillMaxSize(), state = list,
                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp)) {
                items(rows, key = { it.text("id") }) { row ->
                    val author = row.text("authorAgentId")
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Row(Modifier.fillMaxWidth().padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            BotAvatar(model.botWithAddress(author), 20.dp)
                            Text(participants.find { it.text("id") == author }?.text("name").orEmpty(),
                                Modifier.weight(1f), style = MaterialTheme.typography.labelMedium)
                            MonoLabel(shortTime(row.text("createdAt")))
                        }
                        Surface(Modifier.fillMaxWidth(), shape = RoundedCornerShape(18.dp),
                            color = if (model.replyBackground) ChatReplyColor() else Color.Transparent,
                            border = if (row.text("id") == focus) BorderStroke(1.dp, colors.outlineVariant) else null) {
                            Column(if (model.replyBackground) Modifier.padding(horizontal = 16.dp, vertical = 12.dp)
                                else Modifier.padding(4.dp)) {
                                SelectionContainer {
                                    MessageText(
                                        row.text("content"),
                                        onCanvas = !model.replyBackground,
                                        onFileLink = { fileLink ->
                                            val rowId = row.text("id")
                                            if (fileLink.previewable && rowId.isNotBlank()) {
                                                exchangePreview = PreviewTarget.MessageFile(rowId, fileLink)
                                            } else {
                                                clipboard.setText(AnnotatedString(fileLink.path))
                                                model.report("已复制路径：${fileLink.fileName}")
                                            }
                                        },
                                        onWebLink = openExchangeWebLink,
                                    )
                                }
                                for (file in row.objects("artifacts")) MessageAttachment(model, file, download)
                            }
                        }
                    }
                }
            }
            ChatFade(Modifier.align(Alignment.TopCenter), top = true)
            ChatFade(Modifier.align(Alignment.BottomCenter), top = false)
        }
        Surface(onClick = close, modifier = Modifier.align(Alignment.CenterHorizontally).padding(bottom = 20.dp, top = 12.dp),
            shape = CircleShape, color = colors.surfaceContainer, border = BorderStroke(1.dp, colors.outlineVariant)) {
            Text("关闭聊天", Modifier.padding(horizontal = 20.dp, vertical = 10.dp), style = MaterialTheme.typography.labelMedium)
        }
    }
}

@Composable
private fun DraftAttachmentChip(file: DraftAttachment, remove: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    if (file.isImage) {
        val preview by produceState<androidx.compose.ui.graphics.ImageBitmap?>(null, file.id) {
            value = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.Default) {
                runCatching { decodeAttachment(java.util.Base64.getDecoder().decode(file.bytesBase64), 160) }.getOrNull()
            }
        }
        Box(Modifier.size(56.dp)) {
            Box(Modifier.matchParentSize().padding(top = 4.dp, end = 4.dp)
                .clip(RoundedCornerShape(10.dp))
                .background(colors.surfaceContainerHigh)
                .border(1.dp, colors.outlineVariant, RoundedCornerShape(10.dp)),
                contentAlignment = Alignment.Center) {
                val bitmap = preview
                if (bitmap != null) {
                    androidx.compose.foundation.Image(bitmap, file.name, Modifier.fillMaxSize(),
                        contentScale = androidx.compose.ui.layout.ContentScale.Crop)
                } else {
                    MobileIcon(R.drawable.kubai_grid, 18.dp, colors.onSurfaceVariant)
                }
            }
            Box(Modifier.align(Alignment.TopEnd).size(18.dp)
                .clip(CircleShape).background(colors.inverseSurface)
                .clickable(role = Role.Button, onClickLabel = "移除附件", onClick = remove),
                contentAlignment = Alignment.Center) {
                MobileIcon(R.drawable.kubai_x, 11.dp, colors.inverseOnSurface)
            }
        }
    } else {
        Surface(shape = RoundedCornerShape(12.dp), color = colors.surfaceContainerHigh,
            border = BorderStroke(1.dp, colors.outlineVariant)) {
            Row(Modifier.padding(start = 10.dp, end = 6.dp, top = 6.dp, bottom = 6.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                MobileIcon(R.drawable.kubai_folder, 15.dp, colors.onSurfaceVariant)
                Column(Modifier.widthIn(max = 140.dp)) {
                    Text(file.name, style = MaterialTheme.typography.labelSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(formatAttachmentSize(file.sizeBytes), style = MaterialTheme.typography.labelSmall,
                        color = colors.onSurfaceVariant)
                }
                Box(Modifier.size(22.dp).clip(CircleShape).clickable(role = Role.Button, onClickLabel = "移除附件", onClick = remove),
                    contentAlignment = Alignment.Center) {
                    MobileIcon(R.drawable.kubai_x, 13.dp, colors.onSurfaceVariant)
                }
            }
        }
    }
}

@Composable
private fun LiveMessages(
    reply: LiveReply?, model: Workbench, chat: ChatKey,
    openImages: (List<JSONObject>, Int) -> Unit, download: (JSONObject) -> Unit,
    author: String? = null, stop: (() -> Unit)? = null, memberColors: Map<String, Color> = emptyMap(),
    isWorkspace: Boolean = false,
    onWebLink: ((String) -> Unit)? = null,
) {
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        if (reply != null) {
            if (isWorkspace && reply.steps.isNotEmpty()) {
                LiveRunTraceSection(reply.steps)
            }
            reply.parts.entries.forEachIndexed { index, (itemId, text) ->
                key(itemId) {
                    MessageBubble(Message(reply.id, text, mine = false, author = author, run = reply.id),
                        model, chat, openImages, download, transient = true, showAuthor = author != null && index == 0,
                        isWorkspace = isWorkspace, onWebLink = onWebLink, memberColors = memberColors)
                }
            }
            if (reply.surfaces.isNotEmpty()) {
                MessageBubble(Message(reply.id, "", mine = false, run = reply.id, surfaces = reply.surfaces.values.toList()),
                    model, chat, openImages, download, transient = true, isWorkspace = isWorkspace, onWebLink = onWebLink)
            }
        }
        val bot = author?.let(model::botWithAddress)
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
            verticalAlignment = Alignment.CenterVertically) {
            Text(if (bot != null) "${bot.name} · 运行中…" else "运行中…",
                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (stop != null) TextButton(stop, colors = neutralTextColors()) { Text("停止此助手") }
        }
    }
}

@Composable
private fun MessageBubble(
    message: Message, model: Workbench, chat: ChatKey,
    openImages: (List<JSONObject>, Int) -> Unit, download: (JSONObject) -> Unit, transient: Boolean = false,
    showAuthor: Boolean = chat.group,
    continues: Boolean = false,
    followed: Boolean = false,
    selected: Boolean = false,
    isWorkspace: Boolean = false,
    select: (() -> Unit)? = null,
    quote: (() -> Unit)? = null,
    reply: (() -> Unit)? = null,
    branch: (() -> Unit)? = null,
    edit: (() -> Unit)? = null,
    openExchange: (() -> Unit)? = null,
    openPlanning: ((String, String) -> Unit)? = null,
    onFileLink: ((String?, ParsedFileLink) -> Unit)? = null,
    onWebLink: ((String) -> Unit)? = null,
    memberColors: Map<String, Color> = emptyMap(),
) {
    val colors = MaterialTheme.colorScheme
    val interaction = message.assistantInteraction
    val botId = model.bot(chat)?.id
    val own = interaction != null && interaction.string("peerAgentId") == botId
    val linkedThread = interaction?.string("peerConversationId")?.takeIf { own && it != chat.id }
    val kind = interaction?.text("kind")
    val content = stripInteractionPrefix(message.content, interaction)
    val openLinked = {
        if (linkedThread != null) {
            val target = ChatKey(linkedThread)
            model.open(target, ChatMessageLink(target, interaction.string("peerMessageId"), interaction.text("requestId"),
                when (kind) { "received" -> "sent"; "sent" -> "received"; else -> "reply" }, interaction.string("traceRunId")))
        }
    }
    if (own && openPlanning != null) {
        interaction.string("outcomeId")?.let { id ->
            ChatActivity({ openPlanning("outcomes", id) }) { Text("目标更新"); Text(content, maxLines = 1, overflow = TextOverflow.Ellipsis) }
            return
        }
        interaction.string("routineId")?.let { id ->
            ChatActivity({ openPlanning("automations", id) }) { Text("已创建自动化"); Text(content, maxLines = 1, overflow = TextOverflow.Ellipsis) }
            return
        }
    }
    if (interaction != null && !own && openExchange != null) {
        ChatActivity(openExchange) {
            Text(if (kind == "sent") "已发消息给" else "消息来自")
            ActivityBot(model.botWithAddress(interaction.text("peerAgentId")), interaction.text("peerName"))
        }
        return
    }
    val taskId = interaction?.string("taskId")
    if (own && taskId != null && openPlanning != null && kind != "received") {
        val activity = interaction.string("workspaceActivity")
        val label = taskActivityLabel(
            activity,
            taskUpdateByUser = interaction.optBoolean("taskUpdateByUser"),
            delivery = interaction.string("workspaceDelivery")?.takeIf { interaction.string("workspaceDelegationId") == null },
            reportId = interaction.string("reportMessageId"),
        )
        Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
            ChatActivity({
                if (activity == "started" && linkedThread != null) openLinked() else openPlanning("tasks", taskId)
            }, plain = true) {
                MobileIcon(R.drawable.kubai_list_check, 15.dp)
                Text(label)
                interaction.string("taskTitle")?.let { title ->
                    Text(title, Modifier.weight(1f, fill = false), maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
        return
    }
    if (linkedThread != null) {
        if (kind == "received") {
            ChatActivity(openLinked) { Text(if (interaction.optBoolean("taskUpdateByUser")) "查看用户补充" else "查看发起消息") }
        } else if (kind == "reply" && taskId == null && model.threads.any { it.id == chat.id && it.kind == "side" }) {
            ChatActivity(openLinked) {
                Text(if (interaction.string("workspaceActivity") == "progress") "已向主聊天更新" else "已回复主聊天")
            }
            if (content.isBlank() && message.artifacts.isEmpty()) return
        } else {
            val title = interaction.string("workspaceTitle")
                ?: model.threads.find { it.id == linkedThread }?.title.orEmpty()
            ChatActivity(openLinked) {
                Text(if (kind == "sent") "已给工作台发消息" else "收到工作台回复")
                MobileIcon(R.drawable.kubai_waypoints, 15.dp)
                if (title.isNotEmpty()) Text(title, Modifier.weight(1f, fill = false), maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            return
        }
    }
    val dark = LocalDarkAppearance.current
    val palette = LocalWorkbenchNavigation.current.avatarColors
    val userColor = userBubbleColor(if (chat.group) null else model.bot(chat), chat.group, dark, palette)
    val plainReply = !message.mine && (isWorkspace || ((interaction == null || kind == "reply") && !model.replyBackground))
    val groupReply = !message.mine && (chat.group || showAuthor)
    val author = message.author?.let(model::botWithAddress)
    val showTrace = isWorkspace && !message.mine && !transient && (message.traceRef != null || message.traceSteps.isNotEmpty())
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.Bottom) {
        if (groupReply) {
            Box(Modifier.size(28.dp)) {
                if (!followed) BotAvatar(author, 28.dp)
            }
        }
        Column(Modifier.weight(1f), horizontalAlignment = if (message.mine) Alignment.End else Alignment.Start,
            verticalArrangement = Arrangement.spacedBy(4.dp)) {
            if (showAuthor && !message.mine) {
                val accent = memberColors[author?.name]
                val nameColor = if (accent == null) colors.onSurfaceVariant else if (dark) accent else colors.onSurface
                Text(author?.name ?: message.authorName ?: "助手", Modifier.padding(horizontal = 4.dp),
                    style = MaterialTheme.typography.labelSmall, color = nameColor)
            }
            if (showTrace) {
                RunTraceSection(model, chat, message)
            }
            BoxWithConstraints(Modifier.fillMaxWidth(), contentAlignment = if (message.mine) Alignment.CenterEnd else Alignment.CenterStart) {
                val actionSpace = 50.dp + with(LocalDensity.current) { 16.sp.toDp() }
                val width = if (message.mine) maxWidth * .85f else maxWidth
                val cap = width.coerceAtMost(if (selected) (maxWidth - actionSpace).coerceAtLeast(0.dp) else maxWidth)
                    .coerceAtMost(680.dp)
                val bubble = Modifier.widthIn(max = cap)
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    if (message.mine && selected) MessageActions(message, quote, reply, branch, edit)
                    Surface(
                        modifier = if (select == null) bubble else
                            bubble.clickable(interactionSource = null, indication = null, onClick = select),
                        color = if (plainReply) Color.Transparent else if (message.mine) userColor else ChatReplyColor(),
                        contentColor = if (message.mine) Color.White else colors.onSurface,
                        border = if (!plainReply && dark && (chat.group || message.mine)) BorderStroke(1.dp, colors.outlineVariant) else null,
                        shape = if (plainReply) androidx.compose.ui.graphics.RectangleShape else RoundedCornerShape(topStart = if (continues) 6.dp else 18.dp, topEnd = 18.dp,
                            bottomStart = if (followed) 6.dp else 18.dp, bottomEnd = 18.dp),
                    ) {
                        Column(if (plainReply) Modifier.padding(vertical = 4.dp)
                            else Modifier.padding(horizontal = 16.dp, vertical = if (message.mine) 9.dp else 12.dp)) {
                            if (content.isNotBlank()) {
                                SelectionContainer {
                                    MessageText(
                                        content,
                                        memberColors,
                                        literal = message.mine,
                                        onCanvas = plainReply,
                                        onFileLink = if (!message.mine) {
                                            { fileLink -> onFileLink?.invoke(if (transient) null else message.id, fileLink) }
                                        } else null,
                                        onWebLink = if (!message.mine) onWebLink else null,
                                    )
                                }
                            }
                            MessageAttachments(model, message.artifacts, openImages, download)
                            for (surface in message.surfaces) key(surface.text("surfaceId")) {
                                InterfaceCard(surface, model, chat, message.run, if (transient) null else message.id)
                            }
                        }
                    }
                    if (!message.mine && selected) MessageActions(message, quote, reply, branch, edit)
                }
            }
        }
    }
}

@Composable
private fun ApprovalMessage(message: Message, status: String?, canReview: Boolean, review: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val link = message.assistantInteraction ?: return
    val summary = message.content.removePrefix("← ${link.text("peerName")}\n")
    val title = link.string("taskTitle") ?: link.string("workspaceTitle")
    Column(Modifier.widthIn(max = 460.dp).fillMaxWidth()
        .border(1.dp, colors.outlineVariant, RoundedCornerShape(14.dp)).padding(horizontal = 14.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(5.dp)) {
        title?.let { Text(it, style = MaterialTheme.typography.labelMedium, color = colors.onSurfaceVariant) }
        Text(when (status) {
            "approved" -> "已批准"
            "rejected" -> "已拒绝"
            "pending" -> "需要确认"
            else -> "审批请求"
        }, style = MaterialTheme.typography.titleSmall)
        Text(summary, style = MaterialTheme.typography.bodySmall)
        if (status == "pending") TextButton(review, enabled = canReview, colors = neutralTextColors()) { Text("处理审批") }
    }
}

@Composable
private fun ChatActivity(open: () -> Unit, plain: Boolean = false, content: @Composable RowScope.() -> Unit) {
    val colors = MaterialTheme.colorScheme
    val decoration = if (plain) Modifier else Modifier.background(colors.surfaceContainerLow).border(1.dp, colors.outlineVariant, CircleShape)
    Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
        Row(Modifier.clip(CircleShape).then(decoration).clickable(role = Role.Button, onClick = open)
            .padding(horizontal = 12.dp, vertical = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
            CompositionLocalProvider(LocalContentColor provides colors.onSurfaceVariant) {
                ProvideTextStyle(MaterialTheme.typography.labelSmall) { content() }
                MobileIcon(R.drawable.kubai_chevron_right, 14.dp)
            }
        }
    }
}

@Composable
private fun RowScope.ActivityBot(bot: Bot?, name: String) {
    BotAvatar(bot, 18.dp)
    Text(name, Modifier.weight(1f, fill = false), color = MaterialTheme.colorScheme.onSurface,
        maxLines = 1, overflow = TextOverflow.Ellipsis)
}

internal data class MentionQuery(val start: Int, val end: Int, val query: String)

private val mentionTokenRegex = Regex("(?:^|[^a-zA-Z0-9._%+-])@([^@\\s]*)$")

internal fun activeMentionQuery(text: String, cursor: Int): MentionQuery? {
    val safeCursor = cursor.coerceIn(0, text.length)
    val match = mentionTokenRegex.find(text.substring(0, safeCursor)) ?: return null
    val query = match.groupValues[1]
    val atIndex = safeCursor - query.length - 1
    return MentionQuery(atIndex, safeCursor, query)
}

internal fun traceActionLabel(label: String, kind: String): String = when (label) {
    "listFiles" -> "列出目录"
    "githubIssues", "github_read_issues" -> "查询 GitHub Issue"
    "githubPullRequests", "github_read_pull_requests" -> "查询 GitHub PR"
    "gmailSearch", "gmail_search" -> "搜索 Gmail 邮件"
    "gmailRead", "gmail_read" -> "读取 Gmail 邮件"
    "gmailSend", "gmail_send" -> "发送 Gmail 邮件"
    "commandExecution", "exec_command", "shell" -> "运行命令"
    "contextCompaction", "compact_context", "context_compaction" -> "压缩上下文"
    "imageView", "view_image", "viewImage" -> "查看图片"
    "imageGeneration" -> "生成图片"
    "fileChange", "apply_patch" -> "修改文件"
    "runTests" -> "运行测试"
    "checkBuild" -> "检查构建"
    "inspectGit" -> "检查 Git 记录和改动"
    "searchFiles" -> "搜索文件"
    "readFiles", "read_file", "readFile" -> "读取文件"
    "webSearch" -> "搜索网页"
    else -> if (kind == "command" || label.contains('\n') || label.contains(';') || label.startsWith("$ ")) "运行命令" else label
}

private fun traceStepLabel(step: JSONObject): String {
    val actions = step.objects("actions")
    if (actions.isEmpty()) return traceActionLabel(step.text("label"), step.text("kind"))
    return actions.map { action ->
        traceActionLabel(action.text("kind"), step.text("kind")) + action.string("target")?.takeIf(String::isNotBlank)?.let { " $it" }.orEmpty()
    }.distinct().joinToString("、")
}

private fun formatElapsedMs(ms: Long): String = when {
    ms < 1000L -> "${ms} ms"
    ms < 60_000L -> String.format("%.1f 秒", ms / 1000.0).replace(".0 秒", " 秒")
    else -> "${ms / 60_000L} 分 ${(ms % 60_000L) / 1000L} 秒"
}

@Composable
private fun LiveRunTraceSection(steps: List<JSONObject>) {
    var expanded by remember { mutableStateOf(false) }
    val colors = MaterialTheme.colorScheme
    Column(Modifier.fillMaxWidth().padding(vertical = 2.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(
            Modifier.clip(RoundedCornerShape(8.dp)).clickable(role = Role.Button) { expanded = !expanded }
                .padding(horizontal = 4.dp, vertical = 3.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            MobileIcon(if (expanded) R.drawable.kubai_chevron_down else R.drawable.kubai_chevron_right, 14.dp, colors.onSurfaceVariant)
            Text("执行过程 · ${steps.size} 步", style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant)
        }
        if (expanded) {
            Surface(
                Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(10.dp),
                color = colors.surfaceContainerLow,
                border = BorderStroke(1.dp, colors.outlineVariant),
            ) {
                Column(Modifier.padding(8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    for (step in steps) {
                        TraceStepRow(step, model = null, traceUrl = null, version = null, stepIndex = null)
                    }
                }
            }
        }
    }
}

@Composable
private fun RunTraceSection(model: Workbench, chat: ChatKey, message: Message) {
    var expanded by rememberSaveable(message.id) { mutableStateOf(false) }
    var steps by remember(message.id) { mutableStateOf(message.traceSteps.takeIf { it.isNotEmpty() }) }
    var loading by remember(message.id) { mutableStateOf(false) }
    var error by remember(message.id) { mutableStateOf<String?>(null) }
    var retry by remember(message.id) { mutableIntStateOf(0) }
    val ref = message.traceRef
    val count = ref?.count ?: message.traceSteps.size
    val colors = MaterialTheme.colorScheme
    LaunchedEffect(expanded, ref, retry) {
        if (!expanded || steps != null || ref == null) return@LaunchedEffect
        loading = true
        error = null
        try {
            val result = model.resource(
                "api/conversations/${chat.id}/messages/${message.id}/trace",
                mapOf("version" to ref.version, "page" to "0"),
            )
            steps = result.objects("steps")
        } catch (failure: Exception) {
            if (failure is CancellationException) throw failure
            error = failure.message ?: "无法读取执行过程"
        } finally {
            loading = false
        }
    }
    Column(Modifier.fillMaxWidth().padding(vertical = 2.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(
            Modifier.clip(RoundedCornerShape(8.dp)).clickable(role = Role.Button) { expanded = !expanded }
                .padding(horizontal = 4.dp, vertical = 3.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            MobileIcon(if (expanded) R.drawable.kubai_chevron_down else R.drawable.kubai_chevron_right, 14.dp, colors.onSurfaceVariant)
            Text("已执行 $count 个步骤", style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant)
        }
        if (expanded) {
            Surface(
                Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(10.dp),
                color = colors.surfaceContainerLow,
                border = BorderStroke(1.dp, colors.outlineVariant),
            ) {
                Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    when {
                        loading && steps == null -> Text("正在加载…", style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
                        error != null && steps == null -> Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(error.orEmpty(), Modifier.weight(1f), style = MaterialTheme.typography.bodySmall, color = colors.error)
                            TextButton({ retry++ }, colors = neutralTextColors()) { Text("重试") }
                        }
                        steps != null -> steps.orEmpty().forEachIndexed { idx, step ->
                            TraceStepRow(
                                step, model = model,
                                traceUrl = ref?.let { "api/conversations/${chat.id}/messages/${message.id}/trace" },
                                version = ref?.version, stepIndex = idx,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun TraceStepRow(step: JSONObject, model: Workbench?, traceUrl: String?, version: String?, stepIndex: Int?) {
    val colors = MaterialTheme.colorScheme
    val status = step.text("status")
    val hasDetail = step.optBoolean("hasDetail") || !step.string("detail").isNullOrBlank()
    var open by remember(step.text("id")) { mutableStateOf(false) }
    var detail by remember(step.text("id")) { mutableStateOf(step.string("detail")) }
    var detailLoading by remember(step.text("id")) { mutableStateOf(false) }
    LaunchedEffect(open) {
        if (!open || detail != null || model == null || traceUrl == null || version == null || stepIndex == null) return@LaunchedEffect
        detailLoading = true
        try {
            val result = model.resource(traceUrl, mapOf("version" to version, "step" to stepIndex.toString(), "offset" to "0"))
            detail = result.string("detail").orEmpty()
        } catch (failure: Exception) {
            if (failure is CancellationException) throw failure
            detail = failure.message ?: "无法读取步骤详情"
        } finally {
            detailLoading = false
        }
    }
    val dotColor = when (status) {
        "completed" -> Color(0xFF18C964)
        "failed" -> colors.error
        "running" -> colors.primary
        else -> colors.onSurfaceVariant
    }
    val elapsed = (step.opt("durationMs") as? Number)?.toLong()?.takeIf { it >= 0 }
        ?: run {
            val s = step.string("startedAt")?.let { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() }
            val e = step.string("finishedAt")?.let { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() }
            if (s != null && e != null && e >= s) e - s else null
        }
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(
            Modifier.fillMaxWidth().let {
                if (hasDetail) it.clip(RoundedCornerShape(6.dp)).clickable(role = Role.Button) { open = !open } else it
            }.padding(vertical = 3.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Box(Modifier.size(7.dp).background(dotColor, CircleShape))
            Text(traceStepLabel(step), Modifier.weight(1f), style = MaterialTheme.typography.bodySmall,
                maxLines = 2, overflow = TextOverflow.Ellipsis)
            if (elapsed != null) MonoLabel(formatElapsedMs(elapsed))
            if (hasDetail) MobileIcon(if (open) R.drawable.kubai_chevron_down else R.drawable.kubai_chevron_right, 13.dp, colors.onSurfaceVariant)
        }
        if (open) {
            val body = when {
                detailLoading && detail == null -> "正在加载…"
                else -> detail.orEmpty().ifBlank { "（无输出）" }
            }
            SelectionContainer {
                Text(
                    body,
                    Modifier.fillMaxWidth().background(colors.surfaceContainerHigh, RoundedCornerShape(6.dp))
                        .horizontalScroll(rememberScrollState()).padding(8.dp),
                    style = MaterialTheme.typography.labelSmall.copy(fontFamily = LocalEntraMono.current, lineHeight = 17.sp),
                )
            }
        }
    }
}

@Composable
internal fun MessageText(
    text: String,
    memberColors: Map<String, Color> = emptyMap(),
    literal: Boolean = false,
    onCanvas: Boolean = false,
    onFileLink: ((ParsedFileLink) -> Unit)? = null,
    onWebLink: ((String) -> Unit)? = null,
) {
    val dark = LocalDarkAppearance.current
    val chatFont = LocalChatFontSize.current
    val palette = remember(dark, onCanvas) { markdownPalette(dark, onCanvas) }
    val baseStyle = MaterialTheme.typography.bodyMedium.copy(
        fontSize = chatFont.sizeSp.sp,
        lineHeight = chatFont.lineHeightSp.sp,
        color = if (literal) Color.Unspecified else palette.body,
    )
    val names = remember(memberColors) {
        memberColors.keys.filter(String::isNotBlank).sortedByDescending(String::length)
            .takeIf { it.isNotEmpty() }?.joinToString("|", transform = Regex::escape)?.let { alternatives ->
                Regex("(?<![A-Za-z0-9_])(?:$alternatives)(?![A-Za-z0-9_])")
            }
    }
    val mono = LocalEntraMono.current
    val linkColor = palette.link
    @Suppress("DEPRECATION") val clipboard = LocalClipboardManager.current
    val effectiveOnFileLink = remember(onFileLink, clipboard) {
        onFileLink ?: { fileLink: ParsedFileLink -> clipboard.setText(AnnotatedString(fileLink.path)) }
    }
    val blocks = remember(text, literal) { markdownBlocks(text, literal) }
    MarkdownBlockList(blocks, baseStyle, mono, palette, linkColor, names, memberColors, dark && !literal, effectiveOnFileLink, onWebLink, listDepth = 0)
}

@Composable
private fun MarkdownBlockList(
    blocks: List<Node>,
    baseStyle: TextStyle,
    mono: androidx.compose.ui.text.font.FontFamily,
    palette: MarkdownPalette,
    linkColor: Color,
    names: Regex?,
    memberColors: Map<String, Color>,
    darkMentions: Boolean,
    onFileLink: (ParsedFileLink) -> Unit,
    onWebLink: ((String) -> Unit)?,
    listDepth: Int = 0,
) {
    val colors = MaterialTheme.colorScheme
    val dark = LocalDarkAppearance.current
    @Suppress("DEPRECATION") val clipboard = LocalClipboardManager.current
    val blockGap = if (listDepth == 0) 10.dp else 4.dp
    Column(verticalArrangement = Arrangement.spacedBy(blockGap)) {
        for (block in blocks) {
            when (block) {
                is TableBlock -> {
                    val table = remember(block) { extractMarkdownTable(block) }
                    if (table.headers.isNotEmpty() || table.rows.isNotEmpty()) {
                        Surface(
                            shape = RoundedCornerShape(10.dp),
                            color = Color.Transparent,
                            border = BorderStroke(1.dp, colors.outlineVariant),
                        ) {
                            Column(Modifier.horizontalScroll(rememberScrollState())) {
                                if (table.headers.isNotEmpty()) {
                                    Row(Modifier.background(colors.surfaceContainerHigh)) {
                                        table.headers.forEachIndexed { colIndex, cell ->
                                            val text = remember(cell, mono, palette, linkColor, names, memberColors, dark, darkMentions, onFileLink, onWebLink) {
                                                markdownText(
                                                    cell, mono, linkColor = linkColor,
                                                    names = names, memberColors = memberColors, dark = dark,
                                                    palette = palette, highlightMentionsDark = darkMentions,
                                                    onFileLink = onFileLink, onWebLink = onWebLink,
                                                )
                                            }
                                            Box(
                                                Modifier.widthIn(min = 84.dp, max = 240.dp).padding(horizontal = 12.dp, vertical = 8.dp),
                                                contentAlignment = when (table.alignments.getOrNull(colIndex)) {
                                                    TableCell.Alignment.RIGHT -> Alignment.CenterEnd
                                                    TableCell.Alignment.CENTER -> Alignment.Center
                                                    else -> Alignment.CenterStart
                                                },
                                            ) {
                                                MarkdownInlineText(
                                                    text,
                                                    baseStyle.copy(
                                                        color = palette.strong,
                                                        fontWeight = FontWeight.SemiBold,
                                                        fontSize = (baseStyle.fontSize.value - 1f).coerceAtLeast(12f).sp,
                                                        lineHeight = (baseStyle.lineHeight.value - 2f).coerceAtLeast(17f).sp,
                                                    ),
                                                    memberColors,
                                                    palette,
                                                    dark,
                                                )
                                            }
                                        }
                                    }
                                    HorizontalDivider(color = colors.outlineVariant)
                                }
                                table.rows.forEachIndexed { rowIndex, row ->
                                    if (rowIndex > 0) HorizontalDivider(color = colors.outlineVariant)
                                    Row {
                                        row.forEachIndexed { colIndex, cell ->
                                            val text = remember(cell, mono, palette, linkColor, names, memberColors, dark, darkMentions, onFileLink, onWebLink) {
                                                markdownText(
                                                    cell, mono, linkColor = linkColor,
                                                    names = names, memberColors = memberColors, dark = dark,
                                                    palette = palette, highlightMentionsDark = darkMentions,
                                                    onFileLink = onFileLink, onWebLink = onWebLink,
                                                )
                                            }
                                            Box(
                                                Modifier.widthIn(min = 84.dp, max = 240.dp).padding(horizontal = 12.dp, vertical = 8.dp),
                                                contentAlignment = when (table.alignments.getOrNull(colIndex)) {
                                                    TableCell.Alignment.RIGHT -> Alignment.CenterEnd
                                                    TableCell.Alignment.CENTER -> Alignment.Center
                                                    else -> Alignment.CenterStart
                                                },
                                            ) {
                                                MarkdownInlineText(
                                                    text,
                                                    baseStyle.copy(
                                                        fontSize = (baseStyle.fontSize.value - 1f).coerceAtLeast(12f).sp,
                                                        lineHeight = (baseStyle.lineHeight.value - 2f).coerceAtLeast(17f).sp,
                                                    ),
                                                    memberColors,
                                                    palette,
                                                    dark,
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                is Heading -> {
                    val scale = markdownHeadingScale(block.level)
                    val headingStyle = baseStyle.copy(
                        color = palette.strong,
                        fontSize = (baseStyle.fontSize.value * scale).sp,
                        lineHeight = (baseStyle.lineHeight.value * scale).sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                    val content = remember(block, mono, palette, linkColor, names, memberColors, dark, darkMentions, onFileLink, onWebLink) {
                        markdownText(
                            block, mono, linkColor = linkColor,
                            names = names, memberColors = memberColors, dark = dark,
                            scaleHeading = false, palette = palette, highlightMentionsDark = darkMentions,
                            onFileLink = onFileLink, onWebLink = onWebLink,
                        )
                    }
                    if (content.isNotEmpty()) {
                        MarkdownInlineText(content, headingStyle, memberColors, palette, dark, Modifier.padding(top = 4.dp))
                    }
                }
                is BulletList, is OrderedList -> {
                    var number = (block as? OrderedList)?.markerStartNumber ?: 1
                    val itemGap = if (listDepth == 0) 6.dp else 4.dp
                    val bulletMarker = if (listDepth == 0) "•" else "◦"
                    Column(verticalArrangement = Arrangement.spacedBy(itemGap)) {
                        for (item in generateSequence(block.firstChild) { it.next }.filterIsInstance<ListItem>()) {
                            val marker = if (block is OrderedList) "${number++}." else bulletMarker
                            val children = remember(item) { generateSequence(item.firstChild) { it.next }.toList() }
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Text(
                                    marker,
                                    Modifier.widthIn(min = if (block is OrderedList) 20.dp else 10.dp),
                                    style = baseStyle.copy(fontWeight = FontWeight.Medium),
                                    color = colors.onSurfaceVariant,
                                )
                                Box(Modifier.weight(1f)) {
                                    MarkdownBlockList(
                                        children, baseStyle, mono, palette, linkColor,
                                        names, memberColors, darkMentions, onFileLink, onWebLink,
                                        listDepth = listDepth + 1,
                                    )
                                }
                            }
                        }
                    }
                }
                is BlockQuote -> {
                    val children = remember(block) { generateSequence(block.firstChild) { it.next }.toList() }
                    Row(
                        Modifier.fillMaxWidth().height(IntrinsicSize.Min).clip(RoundedCornerShape(6.dp))
                            .background(colors.surfaceContainerLow.copy(alpha = if (dark) .55f else .85f)),
                    ) {
                        Box(Modifier.width(3.dp).fillMaxHeight()
                            .background(colors.outline, RoundedCornerShape(2.dp)))
                        Box(Modifier.weight(1f).padding(horizontal = 12.dp, vertical = 8.dp)) {
                            MarkdownBlockList(
                                children, baseStyle.copy(color = colors.onSurfaceVariant), mono, palette, linkColor,
                                names, memberColors, darkMentions, onFileLink, onWebLink, listDepth = listDepth,
                            )
                        }
                    }
                }
                is FencedCodeBlock, is IndentedCodeBlock -> {
                    val part = when (block) {
                        is FencedCodeBlock -> block.literal.trimEnd('\n')
                        is IndentedCodeBlock -> block.literal.trimEnd('\n')
                        else -> ""
                    }
                    val rawInfo = (block as? FencedCodeBlock)?.info.orEmpty().trim()
                    val displayLang = rawInfo.substringBefore(' ').ifBlank { "代码" }
                    val syntax = remember(dark) { syntaxPalette(dark) }
                    val highlighted = remember(part, rawInfo, dark) { highlightCode(part, rawInfo, dark) }
                    var expanded by rememberSaveable(part.hashCode()) { mutableStateOf(part.length < 600) }
                    var copied by remember { mutableStateOf(false) }
                    LaunchedEffect(copied) {
                        if (copied) {
                            delay(1500)
                            copied = false
                        }
                    }
                    Surface(color = syntax.background, shape = RoundedCornerShape(10.dp), border = BorderStroke(1.dp, colors.outlineVariant)) {
                        Column(Modifier.fillMaxWidth()) {
                            Row(
                                Modifier.fillMaxWidth().padding(start = 12.dp, end = 6.dp, top = 4.dp, bottom = 4.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(displayLang, Modifier.weight(1f), style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant)
                                TextButton({
                                    clipboard.setText(AnnotatedString(part))
                                    copied = true
                                }, contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp), colors = neutralTextColors()) {
                                    Text(if (copied) "已复制" else "复制", style = MaterialTheme.typography.labelSmall)
                                }
                                if (part.length >= 600) {
                                    TextButton({ expanded = !expanded },
                                        contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                                        colors = neutralTextColors()) {
                                        Text(if (expanded) "收起" else "展开", style = MaterialTheme.typography.labelSmall)
                                    }
                                }
                            }
                            if (expanded) {
                                HorizontalDivider(color = colors.outlineVariant)
                                Text(
                                    highlighted,
                                    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(12.dp),
                                    style = MaterialTheme.typography.bodySmall.copy(
                                        fontFamily = mono,
                                        fontFeatureSettings = "tnum",
                                        lineHeight = 19.sp,
                                        color = syntax.plain,
                                    ),
                                )
                            }
                        }
                    }
                }
                is ThematicBreak -> {
                    HorizontalDivider(Modifier.padding(vertical = 4.dp), color = colors.outlineVariant)
                }
                else -> {
                    val paragraph = remember(block, mono, palette, linkColor, names, memberColors, dark, darkMentions, onFileLink, onWebLink) {
                        markdownText(
                            block, mono, linkColor = linkColor,
                            names = names, memberColors = memberColors, dark = dark,
                            palette = palette, highlightMentionsDark = darkMentions,
                            onFileLink = onFileLink, onWebLink = onWebLink,
                        )
                    }
                    if (paragraph.isNotEmpty()) {
                        MarkdownInlineText(paragraph, baseStyle, memberColors, palette, dark)
                    }
                }
            }
        }
    }
}

@Composable
private fun MarkdownInlineText(
    paragraph: AnnotatedString,
    style: TextStyle,
    memberColors: Map<String, Color>,
    palette: MarkdownPalette,
    dark: Boolean,
    modifier: Modifier = Modifier,
) {
    val inlineCodes = paragraph.getStringAnnotations(INLINE_CODE_TAG, 0, paragraph.length)
    val underlines = paragraph.getStringAnnotations("member", 0, paragraph.length)
    val inlineContent = remember(dark) { fileChipInlineContent(dark) }
    var layout by remember { mutableStateOf<TextLayoutResult?>(null) }
    Text(
        text = paragraph,
        style = style,
        inlineContent = inlineContent,
        onTextLayout = { layout = it },
        modifier = if (underlines.isEmpty() && inlineCodes.isEmpty()) modifier else modifier.drawBehind {
            val measured = layout ?: return@drawBehind
            if (measured.layoutInput.text != paragraph) return@drawBehind
            val corner = CornerRadius(4.dp.toPx(), 4.dp.toPx())
            val hPad = 2.dp.toPx()
            val vInset = 1.dp.toPx()
            val stroke = Stroke(width = 1.dp.toPx())
            for (code in inlineCodes) {
                if (code.start >= code.end) continue
                val firstLine = measured.getLineForOffset(code.start)
                val lastLine = measured.getLineForOffset(code.end - 1)
                for (line in firstLine..lastLine) {
                    val start = maxOf(code.start, measured.getLineStart(line))
                    val end = minOf(code.end, measured.getLineEnd(line, visibleEnd = true))
                    if (start >= end) continue
                    val bounds = measured.getPathForRange(start, end).getBounds()
                    val left = bounds.left - hPad
                    val right = bounds.right + hPad
                    val top = measured.getLineTop(line) + vInset
                    val bottom = measured.getLineBottom(line) - vInset
                    if (right <= left || bottom <= top) continue
                    val topLeft = Offset(left, top)
                    val rectSize = Size(right - left, bottom - top)
                    drawRoundRect(color = palette.codeBg, topLeft = topLeft, size = rectSize, cornerRadius = corner)
                    drawRoundRect(color = palette.codeBorder, topLeft = topLeft, size = rectSize, cornerRadius = corner, style = stroke)
                }
            }
            for (member in underlines) {
                if (member.start >= member.end) continue
                val firstLine = measured.getLineForOffset(member.start)
                val lastLine = measured.getLineForOffset(member.end - 1)
                for (line in firstLine..lastLine) {
                    val start = maxOf(member.start, measured.getLineStart(line))
                    val end = minOf(member.end, measured.getLineEnd(line, visibleEnd = true))
                    if (start >= end) continue
                    val bounds = measured.getPathForRange(start, end).getBounds()
                    val y = minOf(measured.getLineBottom(line) - 1.dp.toPx(), measured.getLineBaseline(line) + 2.dp.toPx())
                    drawLine(memberColors.getValue(member.item), Offset(bounds.left, y), Offset(bounds.right, y), 2.dp.toPx())
                }
            }
        },
    )
}

private fun messageDay(value: String) =
    runCatching { Instant.parse(value).atZone(ZoneId.systemDefault()).toLocalDate() }.getOrNull()

private val messageTimeFormat = DateTimeFormatter.ofPattern("HH:mm")

@Composable
private fun MessageActions(message: Message, quote: (() -> Unit)?, reply: (() -> Unit)?, branch: (() -> Unit)?, edit: (() -> Unit)?) {
    var menu by remember { mutableStateOf(false) }
    @Suppress("DEPRECATION") val clipboard = LocalClipboardManager.current
    val time = remember(message.createdAt) {
        runCatching { Instant.parse(message.createdAt).atZone(ZoneId.systemDefault()).format(messageTimeFormat) }.getOrNull()
    }
    Column(
        horizontalAlignment = if (message.mine) Alignment.End else Alignment.Start,
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Box {
            Box(Modifier.size(32.dp).clickable(interactionSource = null, indication = null, role = Role.Button) { menu = true }
                .semantics { contentDescription = "消息操作" }, contentAlignment = Alignment.Center) {
                MobileIcon(R.drawable.kubai_more_horizontal, 16.dp)
            }
            DropdownMenu(menu, { menu = false }) {
                if (message.content.isNotBlank()) DropdownMenuItem(text = { Text("复制") }, onClick = {
                    clipboard.setText(AnnotatedString(message.content))
                    menu = false
                })
                if (edit != null) DropdownMenuItem(text = { Text("编辑并重新处理") }, onClick = { edit(); menu = false })
                if (quote != null) DropdownMenuItem(text = { Text("引用") }, onClick = { quote(); menu = false })
                if (reply != null) DropdownMenuItem(text = { Text("回复") }, onClick = { reply(); menu = false })
                if (branch != null) DropdownMenuItem(text = { Text("从这条消息创建工作区") }, onClick = { branch(); menu = false })
            }
        }
        if (time != null) {
            Text(
                time,
                maxLines = 1,
                softWrap = false,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.labelSmall.copy(
                    fontFamily = LocalEntraMono.current,
                    fontFeatureSettings = "tnum",
                    fontSize = 11.sp,
                    lineHeight = 14.sp,
                ),
            )
        }
    }
}

@Composable
private fun ComposerButton(label: String, enabled: Boolean, highlighted: Boolean, action: () -> Unit, icon: @Composable () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Box(Modifier.size(36.dp).clip(CircleShape)
        .background(if (highlighted) colors.inverseSurface else colors.surfaceContainerHigh)
        .clickable(enabled = enabled, role = Role.Button, onClick = action)
        .semantics { contentDescription = label }, contentAlignment = Alignment.Center) { icon() }
}

@Composable
private fun ComposerTag(text: String, remove: () -> Unit) {
    Row(Modifier.fillMaxWidth().padding(start = 4.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically) {
        Text(text, Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis,
            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        TextButton(remove, colors = neutralTextColors()) { Text("移除") }
    }
}
