package dev.entra.entra_client

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Email
import androidx.compose.material.icons.outlined.Person
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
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
    var editAppearance by rememberSaveable { mutableStateOf(false) }
    var selectingHost by rememberSaveable { mutableStateOf(false) }
    var selectingRuntime by rememberSaveable { mutableStateOf<String?>(null) }
    var chosenHost by rememberSaveable { mutableStateOf<String?>(null) }
    val hosts = model.chatWorkbenches
    val host = if (chosenHost == null) model.creationWorkbench else hosts.find { it.hostKey == chosenHost }
    var look by rememberSaveable(stateSaver = BotLook.saver) {
        mutableStateOf(BotLook(color = "ocean", material = "flat", eyes = "toonDot"))
    }
    var runtime by rememberSaveable(host?.hostKey, stateSaver = RuntimeChoice.saver) { mutableStateOf(RuntimeChoice()) }
    var name by rememberSaveable { mutableStateOf("") }
    var sending by remember { mutableStateOf(false) }
    var issue by remember { mutableStateOf<String?>(null) }
    val back: () -> Unit = {
        when {
            sending -> Unit
            selectingRuntime != null -> selectingRuntime = null
            selectingHost -> selectingHost = false
            editAppearance -> editAppearance = false
            else -> close()
        }
    }
    BackHandler(onBack = back)

    if (editAppearance) {
        PhoneForm("助手形象", back, action = { PhoneAction("完成", back) }) {
            AvatarPicker(look) { look = it }
        }
        return
    }

    val colors = MaterialTheme.colorScheme
    val canCreate = host?.connected == true && name.isNotBlank() &&
        runtime.provider.isNotBlank() && runtime.model.isNotBlank() && !sending
    PhoneForm("创建新 Bot", back, close = true, action = {
        PhoneAction(if (sending) "创建中…" else "创建", {
            if (host != null && canCreate) {
                sending = true
                issue = null
                host.mutate("api/agents", json("name" to name.trim(),
                    "providerId" to runtime.provider, "modelName" to runtime.model, "reasoningEffort" to runtime.reasoning,
                    "avatarId" to look.color, "avatarDesign" to look.design(), "greetingLanguage" to "zh-CN"),
                    done = { sending = false }, onError = { issue = it }) {
                    close()
                    host.openCreatedBot(it)
                }
            }
        }, enabled = canCreate)
    }) {
        Box(Modifier.fillMaxWidth().heightIn(min = 88.dp), contentAlignment = Alignment.Center) {
            Box(Modifier.clickable(enabled = !sending, role = Role.Button) { editAppearance = true }
                .semantics { contentDescription = "更多助手形象设置" }) {
                BotAvatar(look.color, look.design(), 58.dp)
            }
        }
        OutlinedTextField(name, { name = it.take(160) }, modifier = Modifier.fillMaxWidth()
            .semantics { contentDescription = "Bot 名称" }, singleLine = true, enabled = !sending,
            textStyle = MaterialTheme.typography.bodyMedium.copy(textAlign = TextAlign.Center),
            placeholder = { Text("Bot 名称", Modifier.fillMaxWidth(), textAlign = TextAlign.Center) },
            shape = RoundedCornerShape(12.dp),
            colors = OutlinedTextFieldDefaults.colors(
                focusedContainerColor = colors.surfaceContainer, unfocusedContainerColor = colors.surfaceContainer,
                unfocusedBorderColor = colors.outlineVariant,
            ))
        CompactAvatarPicker(look, !sending) { look = it }
        PhoneCard {
            PhoneRow("默认模型", value = runtime.model.ifBlank { "选择模型" }, enabled = host?.connected == true && !sending, compact = true) {
                selectingRuntime = "model"
            }
            PanelDivider()
            PhoneRow("推理强度", enabled = host?.connected == true && runtime.model.isNotBlank() && !sending,
                compact = true, trailing = { ReasoningIndicator(runtime.reasoning) }) { selectingRuntime = "effort" }
            PanelDivider()
            PhoneRow("所在主机", value = host?.displayHost ?: "选择主机", enabled = !sending, compact = true) { selectingHost = true }
        }
        issue?.let { Text(it, color = colors.error) }
    }
    if (selectingHost) Sheet("所在主机", { selectingHost = false }) {
        PhoneCard {
            for ((index, entry) in hosts.withIndex()) {
                if (index > 0) PanelDivider()
                PhoneRow(entry.displayHost ?: "工作区主机", value = androidx.compose.ui.res.stringResource(entry.workspaceConnection.label),
                    selected = entry === host, leading = { ConnectionDot(entry.connected) }) {
                    chosenHost = entry.hostKey
                    issue = null
                    selectingHost = false
                }
            }
        }
    }
    if (selectingRuntime != null && host != null) RuntimePicker(host, runtime, { selectingRuntime = null },
        chooseEffortFirst = selectingRuntime == "effort") {
        runtime = it
        selectingRuntime = null
    }
}

private val compactShapes = listOf("orb" to "圆球", "cloud" to "云朵", "squircle" to "方圆", "star" to "星形",
    "ears" to "立耳", "heart" to "心形", "drop" to "水滴", "triangle" to "三角", "capsule" to "胶囊", "cat" to "猫")

@Composable
private fun CompactAvatarPicker(look: BotLook, enabled: Boolean, change: (BotLook) -> Unit) {
    val colors = MaterialTheme.colorScheme
    val swatches = LocalWorkbenchNavigation.current.avatarColors
    val swatchOrder = listOf("white" to "单色", "coral" to "珊瑚红", "tangerine" to "活力橙", "ochre" to "琥珀黄",
        "jade" to "翡翠绿", "lagoon" to "薄荷青", "ocean" to "电光蓝", "iris" to "霓虹紫", "lilac" to "玫红")
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp),
        horizontalAlignment = Alignment.CenterHorizontally) {
        Column(Modifier.fillMaxWidth().selectableGroup(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            for (line in compactShapes.chunked(5)) Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly) {
                for ((shape, label) in line) {
                    val selected = look.shape == shape
                    Box(Modifier.size(44.dp).border(1.dp, if (selected) colors.outline else Color.Transparent, CircleShape)
                        .selectable(selected, enabled = enabled, role = Role.RadioButton, onClick = { change(look.copy(shape = shape)) })
                        .semantics { contentDescription = label }, contentAlignment = Alignment.Center) {
                        BotAvatar(look.color, look.copy(shape = shape).design(), 31.dp)
                    }
                }
            }
        }
        Row(Modifier.background(colors.surfaceContainer, CircleShape).border(1.dp, colors.outlineVariant, CircleShape)
            .padding(4.dp).selectableGroup(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            for ((eyes, label) in listOf("classic" to "经典小眼", "toonDot" to "大眼", "sparkle" to "闪烁星眼")) {
                val selected = eyes == look.eyes
                Box(Modifier.size(width = 40.dp, height = 28.dp).background(
                    if (selected) colors.surfaceContainerHigh else Color.Transparent, CircleShape)
                    .selectable(selected, enabled = enabled, role = Role.RadioButton, onClick = { change(look.copy(eyes = eyes)) })
                    .semantics { contentDescription = label }, contentAlignment = Alignment.Center) {
                    if (eyes == "sparkle") Text("✧", style = MaterialTheme.typography.titleMedium)
                    else Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        repeat(2) {
                            Box(Modifier.size(width = if (eyes == "classic") 3.dp else 5.dp, height = if (eyes == "classic") 7.dp else 5.dp)
                                .background(colors.onSurface, CircleShape))
                        }
                    }
                }
            }
        }
        Row(Modifier.horizontalScroll(rememberScrollState()).selectableGroup(), horizontalArrangement = Arrangement.spacedBy(5.dp)) {
            for ((tone, label) in swatchOrder) {
                val selected = tone == look.color
                val color = if (tone == "white") colors.inverseSurface else swatches.getValue(tone)
                Box(Modifier.size(29.dp).border(1.dp, if (selected) colors.outline else Color.Transparent, CircleShape)
                    .selectable(selected, enabled = enabled, role = Role.RadioButton, onClick = { change(look.copy(color = tone)) })
                    .semantics { contentDescription = label }, contentAlignment = Alignment.Center) {
                    Box(Modifier.size(24.dp).background(color, CircleShape).border(1.dp, colors.outlineVariant, CircleShape))
                }
            }
        }
    }
}

@Composable
private fun ReasoningIndicator(effort: String?) {
    val colors = MaterialTheme.colorScheme
    val fill = when (effort) {
        "minimal" -> .19f
        "low" -> .35f
        "medium" -> .55f
        "high" -> .75f
        "xhigh" -> 1f
        else -> 0f
    }
    Box(Modifier.width(116.dp).height(24.dp).background(colors.surfaceContainerHigh, CircleShape).padding(2.dp),
        contentAlignment = Alignment.CenterStart) {
        if (fill > 0f) Box(Modifier.fillMaxWidth(fill).fillMaxHeight().background(colors.primary, CircleShape))
        Text(effort?.let(::reasoningLabel) ?: "默认", Modifier.align(Alignment.CenterEnd).padding(horizontal = 6.dp),
            style = MaterialTheme.typography.labelSmall, color = colors.onSurface)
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
