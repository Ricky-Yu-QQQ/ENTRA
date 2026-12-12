package dev.entra.entra_client

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.json.JSONArray
import org.json.JSONObject

@Composable
internal fun ColumnScope.GroupProfile(
    model: Workbench, group: Group, tabs: List<WorkbenchEntry>, tab: String, changeTab: (String) -> Unit,
    chat: ChatKey, download: (JSONObject) -> Unit, jump: (String) -> Unit, close: () -> Unit,
) {
    val members = model.groupMembers(group)
    val path = "api/channels/${group.id}"
    var edit by rememberSaveable(group.id) { mutableStateOf(false) }
    var changing by remember(group.id) { mutableStateOf(false) }
    var error by remember(group.id) { mutableStateOf<String?>(null) }

    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        GroupAvatar(members, 64.dp)
        Text(group.name, style = MaterialTheme.typography.headlineSmall)
    }
    CompactTabs(tabs, tab, changeTab, Modifier.align(Alignment.CenterHorizontally))
    error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    when (tab) {
        "info" -> Panel {
            DetailRow("群聊名称", group.name) { edit = true }
            PanelDivider()
            DetailRow("群聊说明", group.instructions.ifBlank { "添加说明" }) { edit = true }
            PanelDivider()
            DetailRow("负责人", members.find { it.id == group.lead }?.name) { edit = true }
            PanelDivider()
            DetailRow("刷新群聊", enabled = model.connected) { model.load(chat) }
        }
        "library" -> {
            val pins = model.messagePins(chat)
            if (pins.isEmpty()) EmptyState("暂无置顶消息", "在群聊里打开消息菜单，即可置顶。")
            else Panel {
                for ((index, pin) in pins.withIndex()) {
                    if (index > 0) PanelDivider()
                    Row(Modifier.fillMaxWidth().padding(start = 14.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(pin.excerpt, Modifier.weight(1f).clickable(role = Role.Button) { jump(pin.id) }.padding(vertical = 12.dp),
                            maxLines = 2, style = MaterialTheme.typography.bodyMedium)
                        TextButton({ model.setMessagePin(chat, pin, false) }) { Text("取消置顶") }
                    }
                }
            }
            val files = model.transcript(chat).messages.flatMap(Message::artifacts).distinctBy { it.text("id") }
            if (files.isNotEmpty()) {
                Text("附件", style = MaterialTheme.typography.titleSmall)
                Panel {
                    for ((index, file) in files.withIndex()) {
                        if (index > 0) PanelDivider()
                        if (file.previewImage()) MessageAttachment(model, file, download, compact = true)
                        else DetailRow(file.text("name"), file.string("mimeType")) { download(file) }
                    }
                }
            }
        }
        "members" -> GroupMemberRows(model, group, close)

    }

    if (edit) {
        var title by rememberSaveable(group.id) { mutableStateOf(group.name) }
        var instructions by rememberSaveable(group.id) { mutableStateOf(group.instructions) }
        var lead by rememberSaveable(group.id) { mutableStateOf(group.lead) }
        Sheet("编辑群聊", { if (!changing) edit = false }) {
            OutlinedTextField(title, { title = it.take(160) }, Modifier.fillMaxWidth(), label = { Text("群聊名称") }, singleLine = true)
            OutlinedTextField(instructions, { instructions = it.take(4000) }, Modifier.fillMaxWidth(), label = { Text("群聊说明") })
            Text("负责人", style = MaterialTheme.typography.labelLarge)
            Choice("负责人", members.map { it.id to it.name }, lead) { lead = it }
            error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            Button({
                changing = true
                error = null
                model.mutate(path, json("title" to title.trim(), "instructions" to instructions.trim(), "leadAgentId" to lead),
                    method = "PATCH", done = { changing = false }, onError = { error = it }) {
                    model.acceptGroup(it)
                    edit = false
                }
            }, enabled = !changing && title.isNotBlank() && lead in group.members) { Text("保存") }
        }
    }
}


@Composable
internal fun GroupMembersOverlay(model: Workbench, group: Group, close: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val dark = LocalDarkAppearance.current
    Box(Modifier.fillMaxSize()) {
        Box(Modifier.matchParentSize().background(Color.Black.copy(alpha = if (dark) .60f else .35f))
            .clickable(interactionSource = null, indication = null, onClick = close))
        BoxWithConstraints(Modifier.fillMaxSize().systemBarsPadding().padding(start = 12.dp, end = 12.dp, top = 64.dp, bottom = 12.dp)) {
            Surface(modifier = Modifier.align(Alignment.TopCenter).widthIn(max = 448.dp).fillMaxWidth()
                .heightIn(max = maxHeight).semantics { paneTitle = "群聊成员" },
                color = if (dark) ChatReplyColor() else colors.surfaceContainer,
                shape = RoundedCornerShape(24.dp), border = BorderStroke(1.dp, colors.outlineVariant)) {
                Column(Modifier.fillMaxWidth().padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    GroupMemberRows(model, group, close, showHeader = true)
                }
            }
        }
    }
}

@Composable
private fun ColumnScope.GroupMemberRows(model: Workbench, group: Group, close: () -> Unit, showHeader: Boolean = false) {
    val members = model.groupMembers(group)
    val colors = MaterialTheme.colorScheme
    val dark = LocalDarkAppearance.current
    val red = LocalWorkbenchNavigation.current.avatarColors.getValue("coral")
    val border = if (dark) Color.White.copy(alpha = .05f) else colors.outlineVariant
    val available = model.bots.filterNot { it.id in group.members }
    var adding by rememberSaveable(group.id) { mutableStateOf(false) }
    var search by rememberSaveable(group.id) { mutableStateOf("") }
    val focus = LocalFocusManager.current
    val query = search.trim()
    var changing by remember(group.id) { mutableStateOf(false) }
    var error by remember(group.id) { mutableStateOf<String?>(null) }

    val back: () -> Unit = {
        if (adding) {
            if (!changing) {
                focus.clearFocus()
                adding = false
                search = ""
                error = null
            }
        } else close()
    }
    BackHandler(enabled = showHeader || adding, onBack = back)

    fun changeMembers(ids: List<String>) {
        if (ids.isEmpty() || changing) return
        changing = true
        error = null
        val lead = group.lead.takeIf { it in ids } ?: ids.first()
        model.mutate("api/channels/${group.id}", json("memberIds" to JSONArray(ids), "leadAgentId" to lead), method = "PATCH",
            done = { changing = false }, onError = { error = it }) {
            model.acceptGroup(it)
            adding = false
            search = ""
        }
    }

    if (showHeader || adding) Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        if (adding) GroupMemberControl("返回成员列表", R.drawable.kubai_arrow_left, back, enabled = !changing)
        Text(if (adding) "添加成员" else "群聊成员 (${group.members.size + 1})", Modifier.weight(1f),
            style = MaterialTheme.typography.titleMedium)
        if (showHeader) GroupMemberControl("关闭成员面板", R.drawable.kubai_x, close)
    }

    if (adding) PhoneSearchField(search, { search = it }, "搜索助手", Modifier.fillMaxWidth())
    val scroll = if (showHeader) key(adding, query) { Modifier.verticalScroll(rememberScrollState()) } else Modifier
    Surface(modifier = if (showHeader) Modifier.weight(1f, fill = false) else Modifier,
        color = if (dark) Color(0xFF0B0B0C) else colors.surfaceContainerLow,
        shape = RoundedCornerShape(18.dp), border = BorderStroke(1.dp, border)) {
        Column(Modifier.fillMaxWidth().then(scroll)) {
            if (adding) {
                val candidates = available.filter { it.name.contains(query, ignoreCase = true) }
                if (candidates.isEmpty()) {
                    val message = if (available.isEmpty()) "没有可添加的助手" else "没有匹配的助手"
                    Text(message, Modifier.padding(12.dp), color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)
                }
                for ((index, member) in candidates.withIndex()) {
                    if (index > 0) HorizontalDivider(color = border)
                    Row(Modifier.fillMaxWidth().clickable(enabled = model.connected && !changing, role = Role.Button) {
                        focus.clearFocus()
                        changeMembers(group.members + member.id)
                    }.padding(12.dp), verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        BotAvatar(member, 32.dp)
                        Text(member.name, Modifier.weight(1f), style = MaterialTheme.typography.labelMedium,
                            maxLines = 1, overflow = TextOverflow.Ellipsis)
                        MobileIcon(R.drawable.kubai_user_plus, 18.dp, colors.onSurfaceVariant)
                    }
                }
            } else {
                for ((index, member) in members.withIndex()) {
                    if (index > 0) HorizontalDivider(color = border)
                    val thread = model.groupThread(group, member.id)
                    val open = if (thread == null) Modifier else Modifier.clickable(role = Role.Button) {
                        close()
                        model.open(ChatKey(thread.id))
                    }
                    Row(Modifier.fillMaxWidth().padding(12.dp), verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Row(Modifier.weight(1f).then(open), verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            BotAvatar(member, 32.dp)
                            Text(member.name, style = MaterialTheme.typography.labelMedium,
                                maxLines = 1, overflow = TextOverflow.Ellipsis,
                                modifier = if (member.id == group.lead) Modifier.semantics { contentDescription = "\${member.name}，负责人" }
                                    else Modifier)
                        }
                        if (group.members.size > 1) Box(Modifier.clip(CircleShape)
                            .background(red.copy(alpha = if (dark) .20f else .15f))
                            .border(1.dp, red.copy(alpha = .40f), CircleShape)
                            .clickable(enabled = model.connected && !changing, role = Role.Button) {
                                changeMembers(group.members - member.id)
                            }.padding(horizontal = 12.dp, vertical = 2.dp)) {
                            Text("移除", style = MaterialTheme.typography.labelSmall, color = if (dark) colors.onSurface else red)
                        }
                    }
                }
                HorizontalDivider(color = border)
                Row(Modifier.fillMaxWidth().clickable(enabled = available.isNotEmpty() && model.connected && !changing,
                    role = Role.Button) { adding = true; error = null }.padding(12.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    MobileIcon(R.drawable.kubai_user_plus, 18.dp, colors.onSurfaceVariant)
                    Text("添加成员", style = MaterialTheme.typography.labelMedium, color = colors.onSurfaceVariant)
                }
            }
        }
    }
    error?.let { Text(it, color = colors.error, style = MaterialTheme.typography.bodySmall) }
}

@Composable
private fun GroupMemberControl(label: String, icon: Int, click: () -> Unit, enabled: Boolean = true) {
    val colors = MaterialTheme.colorScheme
    Surface(onClick = click, enabled = enabled, modifier = Modifier.size(32.dp).semantics { contentDescription = label },
        shape = CircleShape, color = colors.surfaceContainerHigh, contentColor = colors.onSurfaceVariant) {
        Box(contentAlignment = Alignment.Center) { MobileIcon(icon, 18.dp) }
    }
}
