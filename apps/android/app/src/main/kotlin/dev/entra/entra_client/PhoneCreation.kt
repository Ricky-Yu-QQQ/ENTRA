package dev.entra.entra_client

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Create
import androidx.compose.material.icons.outlined.Email
import androidx.compose.material.icons.outlined.Person
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import org.json.JSONArray

@Composable
internal fun CreationMenu(hasAssistants: Boolean, close: () -> Unit, choose: (Boolean) -> Unit) {
    PhoneOverlay("新建", close, fraction = .36f) {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
            PhoneCard {
                PhoneRow("新建助手", icon = Icons.Outlined.Person, click = { choose(false) })
                PanelDivider()
                PhoneRow("新建群聊", icon = Icons.Outlined.Email,
                    detail = if (hasAssistants) null else "创建助手后即可发起群聊", enabled = hasAssistants, click = { choose(true) })
            }
        }
    }
}

@Composable
internal fun NewAssistantPage(model: Workbench, close: () -> Unit) {
    var page by rememberSaveable { mutableStateOf("profile") }
    var selectingRuntime by rememberSaveable { mutableStateOf(false) }
    var look by rememberSaveable(stateSaver = BotLook.saver) { mutableStateOf(BotLook()) }
    var runtime by rememberSaveable(stateSaver = RuntimeChoice.saver) { mutableStateOf(RuntimeChoice()) }
    var name by rememberSaveable { mutableStateOf("") }
    var description by rememberSaveable { mutableStateOf("") }
    var sending by remember { mutableStateOf(false) }
    var issue by remember { mutableStateOf<String?>(null) }
    val back: () -> Unit = {
        when {
            sending -> Unit
            selectingRuntime -> selectingRuntime = false
            page == "profile" -> close()
            else -> page = "profile"
        }
    }
    BackHandler(onBack = back)

    if (page == "appearance") {
        PhoneForm("助手形象", back, action = { PhoneAction("完成", back) }) {
            AvatarPicker(look) { look = it }
        }
        return
    }

    val canCreate = model.connected && name.isNotBlank() && description.isNotBlank() &&
        runtime.provider.isNotBlank() && runtime.model.isNotBlank() && !sending
    PhoneForm("新建助手", back, action = {
        PhoneAction(if (sending) "创建中…" else "创建", {
            sending = true
            issue = null
            model.mutate("api/agents", json("name" to name.trim(), "description" to description.trim(),
                "providerId" to runtime.provider, "modelName" to runtime.model, "reasoningEffort" to runtime.reasoning,
                "avatarId" to look.color, "avatarDesign" to look.design(), "greetingLanguage" to "zh-CN"),
                done = { sending = false }, onError = { issue = it }) {
                close()
                model.openCreatedBot(it)
            }
        }, enabled = canCreate)
    }) {
        Box(Modifier.fillMaxWidth().padding(vertical = 2.dp), contentAlignment = Alignment.Center) {
            Box(Modifier.size(112.dp).clickable(enabled = !sending, role = Role.Button) { page = "appearance" }
                .semantics { contentDescription = "选择助手形象" }, contentAlignment = Alignment.Center) {
                BotAvatar(look.color, look.design(), 100.dp)
                Box(Modifier.size(30.dp).align(Alignment.BottomEnd).background(MaterialTheme.colorScheme.surfaceContainerHighest,
                    CircleShape), contentAlignment = Alignment.Center) {
                    Icon(Icons.Outlined.Create, null, Modifier.size(14.dp))
                }
            }
        }
        FieldGroup("名称") {
            PhoneField(name, { name = it.take(160) }, "为助手取名", enabled = !sending)
        }
        FieldGroup("职责") {
            PhoneField(description, { description = it }, "描述这个助手要做什么", singleLine = false, enabled = !sending)
        }
        PhoneSection("配置") {
            PhoneRow("形象", leading = { BotAvatar(look.color, look.design(), 28.dp) }, enabled = !sending,
                click = { page = "appearance" })
            PanelDivider()
            PhoneRow("运行时与模型", detail = runtime.label().ifBlank { "选择运行时和模型" },
                enabled = !sending, click = { selectingRuntime = true })
        }
        issue?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    }
    if (selectingRuntime) RuntimePicker(model, runtime, { selectingRuntime = false }) {
        runtime = it
        selectingRuntime = false
    }
}

@Composable
internal fun NewChannelPage(model: Workbench, close: () -> Unit) {
    var name by rememberSaveable { mutableStateOf("") }
    var description by rememberSaveable { mutableStateOf("") }
    var memberIds by rememberSaveable { mutableStateOf(arrayListOf<String>()) }
    var lead by rememberSaveable { mutableStateOf("") }
    var pick by rememberSaveable { mutableStateOf<String?>(null) }
    var sending by remember { mutableStateOf(false) }
    var issue by remember { mutableStateOf<String?>(null) }
    val members = model.bots.filter { it.id in memberIds }
    val activeLead = lead.takeIf { it in memberIds } ?: memberIds.firstOrNull()
    val back: () -> Unit = {
        if (pick != null) pick = null
        else if (!sending) close()
    }
    BackHandler(onBack = back)
    PhoneForm("新建群聊", back, action = {
        PhoneAction(if (sending) "创建中…" else "创建", {
            val owner = activeLead ?: return@PhoneAction
            sending = true
            issue = null
            model.mutate("api/channels", json("title" to name.trim(), "instructions" to description.trim(),
                "leadAgentId" to owner, "memberIds" to JSONArray(memberIds)), done = { sending = false }, onError = { issue = it }) {
                close()
                model.open(ChatKey(it.getJSONObject("channel").getString("id"), group = true))
            }
        }, enabled = model.connected && name.isNotBlank() && activeLead != null && !sending)
    }) {
        Box(Modifier.fillMaxWidth().padding(vertical = 8.dp), contentAlignment = Alignment.Center) {
            GroupAvatar(members, 90.dp)
        }
        FieldGroup("群聊名称") {
            PhoneField(name, { name = it.take(160) }, "为群聊取名", enabled = !sending)
        }
        FieldGroup("群聊说明") {
            PhoneField(description, { description = it.take(4000) }, "可选", singleLine = false, enabled = !sending)
        }
        PhoneSection("成员") {
            PhoneRow("添加成员", detail = members.takeIf { it.isNotEmpty() }?.joinToString("、") { it.name },
                value = memberIds.size.takeIf { it > 0 }?.let { "$it 位" }, enabled = !sending, click = { pick = "members" })
            if (members.isNotEmpty()) {
                PanelDivider()
                PhoneRow("负责人", value = members.find { it.id == activeLead }?.name,
                    enabled = !sending, click = { pick = "lead" })
            }
        }
        issue?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    }
    if (pick != null) {
        val pickingLead = pick == "lead"
        PhoneOverlay(if (pickingLead) "选择负责人" else "添加成员", { pick = null }) {
            RecordList {
                PhoneCard {
                    val choices = if (pickingLead) members else model.bots
                    for ((index, bot) in choices.withIndex()) {
                        if (index > 0) PanelDivider()
                        val checked = if (pickingLead) activeLead == bot.id else bot.id in memberIds
                        PhoneRow(bot.name, selected = checked, leading = { BotAvatar(bot, 34.dp) },
                            enabled = pickingLead || checked || memberIds.size < 32, click = {
                                if (pickingLead) {
                                    lead = bot.id
                                    pick = null
                                } else memberIds = ArrayList(if (checked) memberIds - bot.id else memberIds + bot.id)
                            })
                    }
                }
                if (!pickingLead) PhoneAction("完成", { pick = null }, Modifier.fillMaxWidth())
            }
        }
    }
}

@Composable
private fun FieldGroup(title: String, fields: @Composable () -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(title, Modifier.padding(start = 4.dp), style = MaterialTheme.typography.labelLarge,
            color = MaterialTheme.colorScheme.onSurfaceVariant)
        fields()
    }
}
