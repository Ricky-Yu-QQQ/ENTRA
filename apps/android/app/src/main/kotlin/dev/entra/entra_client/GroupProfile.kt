package dev.entra.entra_client

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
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
    var adding by rememberSaveable(group.id) { mutableStateOf(false) }
    var changing by remember(group.id) { mutableStateOf(false) }
    var error by remember(group.id) { mutableStateOf<String?>(null) }

    fun changeMembers(ids: List<String>) {
        if (ids.isEmpty() || changing) return
        changing = true
        error = null
        val lead = group.lead.takeIf { it in ids } ?: ids.first()
        model.mutate(path, json("memberIds" to JSONArray(ids), "leadAgentId" to lead), method = "PATCH",
            done = { changing = false }, onError = { error = it }) {
            model.acceptGroup(it)
            adding = false
        }
    }

    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        GroupAvatar(members, 96.dp)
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
                        DetailRow(file.text("name"), file.string("mimeType")) { download(file) }
                    }
                }
            }
        }
        "members" -> {
            Panel {
                for ((index, member) in members.withIndex()) {
                    if (index > 0) PanelDivider()
                    val thread = model.groupThread(group, member.id)
                    Row(Modifier.fillMaxWidth().padding(start = 12.dp, end = 4.dp, top = 5.dp, bottom = 5.dp),
                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        BotAvatar(member, 38.dp)
                        val open = if (thread == null) Modifier else Modifier.clickable(role = Role.Button) {
                            close()
                            model.open(ChatKey(thread.id))
                        }
                        Column(Modifier.weight(1f).then(open).padding(vertical = 7.dp)) {
                            Text(member.name)
                            if (member.id == group.lead) Text("负责人", style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                        if (group.members.size > 1) TextButton({ changeMembers(group.members - member.id) },
                            enabled = !changing) { Text("移除") }
                    }
                }
            }
            val available = model.bots.filterNot { it.id in group.members }
            if (available.isNotEmpty()) {
                TextButton({ adding = true }, enabled = !changing) { Text("添加成员") }
                if (adding) Sheet("添加成员", { if (!changing) adding = false }) {
                    for (member in available) DetailRow(member.name, enabled = !changing) {
                        changeMembers(group.members + member.id)
                    }
                    error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                }
            }
        }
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
