package dev.entra.entra_client

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import org.json.JSONObject

internal val avatarTricks = linkedMapOf(
    "wink" to "眨单眼", "nod" to "点点头", "peek" to "探头看", "scan" to "左顾右盼",
    "stretch" to "伸懒腰", "wobble" to "抖抖毛", "groove" to "踩节拍", "hop" to "连跳两下",
    "dodge" to "闪身", "orbit" to "画个圈", "twirl" to "旋身", "flip" to "前空翻",
    "roll" to "侧翻", "puff" to "鼓起来", "star" to "变星星", "ears" to "冒猫耳",
)

internal data class BotLook(
    val color: String = "white",
    val shape: String = "orb",
    val material: String = "plush",
    val accessory: String = "none",
    val glasses: String = "none",
    val brows: String = "none",
    val tint: String? = null,
    val tricks: List<String>? = null,
    val trickInterval: String? = null,
) {
    fun forDisplay(offline: Boolean) = if (offline) copy(tint = "#949494") else this

    // Match the creation rule in @entra/contracts, including the monochrome endpoints.
    val reservedGray: Boolean get() {
        val value = tint ?: return false
        if (value.lowercase() in listOf("#000000", "#ffffff", "#111112")) return false
        val rgb = listOf(1, 3, 5).map { value.substring(it, it + 2).toInt(16) }
        return rgb.max() - rgb.min() < 18
    }

    fun design() = json("shape" to shape, "material" to material, "accessory" to accessory,
        "glasses" to glasses, "eyes" to "glance", "brows" to brows).apply {
        tint?.let { put("tint", it) }
        tricks?.let { put("tricks", org.json.JSONArray(it)) }
        trickInterval?.let { put("trickInterval", it) }
    }

    companion object {
        fun from(color: String, design: JSONObject?) = if (design == null) BotLook(color) else BotLook(
            color, when (val shape = design.text("shape")) {
                "", "round" -> "orb"
                "square" -> "squircle"
                else -> shape
            }, design.text("material").takeIf { it == "plush" || it == "short" } ?: "flat",
            when (val accessory = design.text("accessory")) {
                "headphones", "frost" -> accessory
                else -> "none"
            },
            design.string("glasses") ?: when (design.text("accessory")) {
                "glasses" -> "round"
                "shades" -> "shades"
                else -> "none"
            },
            design.text("brows").ifBlank { "none" },
            design.string("tint")?.takeIf { it.matches(Regex("#[0-9a-fA-F]{6}")) },
            design.optJSONArray("tricks")?.let { design.strings("tricks").filter(avatarTricks::containsKey).distinct() },
            design.string("trickInterval")?.takeIf { it in listOf("often", "rare", "normal", "off") },
        )

        fun from(bot: Bot) = from(avatarTone(bot), bot.design)
        val saver = Saver<BotLook, String>(
            save = { json("color" to it.color, "design" to it.design()).toString() },
            restore = { value -> JSONObject(value).let { from(it.text("color"), it.optJSONObject("design")) } },
        )
    }
}

@Composable
internal fun AvatarPicker(look: BotLook, creating: Boolean = false, change: (BotLook) -> Unit) {
    val colors = MaterialTheme.colorScheme
    val swatches = LocalWorkbenchNavigation.current.avatarColors
    val names = mapOf("iris" to "紫色", "lilac" to "粉色", "ocean" to "蓝色",
        "jade" to "绿色", "ochre" to "琥珀色", "lagoon" to "青色", "white" to "单色",
        "coral" to "珊瑚红", "tangerine" to "活力橙")
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(9.dp)) {
        Box(Modifier.fillMaxWidth().padding(vertical = 3.dp), contentAlignment = Alignment.Center) {
            BotAvatar(look.color, look.design(), 120.dp, animate = true)
        }
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text("颜色", Modifier.weight(1f), style = MaterialTheme.typography.labelLarge)
            CustomAvatarColor(look, creating, showLabel = true, change = change)
        }
        Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).selectableGroup(),
            horizontalArrangement = Arrangement.spacedBy(4.dp, Alignment.CenterHorizontally)) {
            for ((id, swatch) in swatches) {
                val color = if (id == "white") colors.inverseSurface else swatch
                Box(Modifier.size(36.dp).border(1.dp, if (look.tint == null && look.color == id) colors.onSurface else colors.outlineVariant, CircleShape)
                    .background(color, CircleShape).selectable(look.tint == null && look.color == id, role = Role.RadioButton,
                        onClick = { change(look.copy(color = id, tint = null)) }).semantics { contentDescription = names[id] ?: id },
                    contentAlignment = Alignment.Center) {
                    if (look.tint == null && look.color == id) MobileIcon(R.drawable.kubai_check, 18.dp,
                        tint = if (id == "white") colors.inverseOnSurface else Color(0xFF1B1A2C))
                }
            }
        }
        if (creating && look.reservedGray) Text("灰色用于表示离线，请换一种颜色。", color = colors.error,
            style = MaterialTheme.typography.bodySmall)
        PhoneCard {
            LookField("形状", listOf("orb" to "圆球", "squircle" to "圆角方形", "cloud" to "云朵", "ears" to "立耳",
                "cat" to "猫", "capsule" to "胶囊", "heart" to "爱心", "triangle" to "三角形", "drop" to "水滴", "star" to "星形"), look.shape) {
                change(look.copy(shape = it))
            }
            PanelDivider()
            LookField("材质", listOf("short" to "短绒", "plush" to "长绒", "flat" to "纯色"), look.material) {
                change(look.copy(material = it))
            }
            PanelDivider()
            LookField("配饰", listOf("none" to "无", "headphones" to "石墨耳机", "frost" to "奶白耳机"),
                look.accessory) { change(look.copy(accessory = it)) }
            PanelDivider()
            LookField("眼镜", listOf("none" to "无", "round" to "黑色圆框", "tea" to "茶色方框", "shades" to "墨镜"), look.glasses) {
                change(look.copy(glasses = it))
            }
            PanelDivider()
            LookField("眉毛", listOf("none" to "无", "raised" to "抬眉", "focused" to "专注"), look.brows) {
                change(look.copy(brows = it))
            }
            PanelDivider()
            LookField("随机动作", listOf("off" to "关闭", "rare" to "偶尔", "normal" to "常规", "often" to "频繁"),
                look.trickInterval ?: "normal") { change(look.copy(trickInterval = it)) }
        }
        var expanded by rememberSaveable { mutableStateOf(false) }
        val selected = look.tricks ?: avatarTricks.keys.toList()
        Row(verticalAlignment = Alignment.CenterVertically) {
            TextButton({ expanded = !expanded }, colors = neutralTextColors()) {
                Text("动作库  ${selected.size} / ${avatarTricks.size}  " + if (expanded) "收起" else "展开")
            }
            if (expanded) TextButton({ change(look.copy(tricks = if (selected.isEmpty()) null else emptyList())) }, colors = neutralTextColors()) {
                Text(if (selected.isEmpty()) "全选" else "清空")
            }
        }
        if (expanded) for (line in avatarTricks.entries.chunked(3)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                for ((key, name) in line) FilterChip(selected = key in selected, onClick = {
                    val next = avatarTricks.keys.filter { (it in selected) != (it == key) }
                    change(look.copy(tricks = next.takeUnless { it.size == avatarTricks.size }))
                }, label = { Text(name) })
            }
        }
    }
}

@Composable
private fun LookField(label: String, options: List<Pair<String, String>>, value: String, change: (String) -> Unit) {
    Choice(label, options, value, asRow = true, change = change)
}

@Composable
internal fun BotAppearanceSheet(model: Workbench, bot: Bot, close: () -> Unit) {
    var look by rememberSaveable(bot.id, stateSaver = BotLook.saver) { mutableStateOf(BotLook.from(bot)) }
    var busy by remember { mutableStateOf(false) }
    var issue by remember { mutableStateOf<String?>(null) }
    Sheet("编辑助手形象", { if (!busy) close() }) {
        AvatarPicker(look) { look = it }
        issue?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        Button({
            busy = true
            issue = null
            model.mutate("api/agents/${bot.id}", json("avatarId" to look.color, "avatarDesign" to look.design()),
                method = "PATCH", done = { busy = false }, onError = { issue = it }) {
                model.acceptBot(it)
                close()
            }
        }, enabled = !busy, colors = inverseButtonColors()) { Text("保存形象") }
    }
}

internal fun reasoningLabel(value: String): String = when (value) {
    "minimal" -> "最低"
    "low" -> "低"
    "medium" -> "中"
    "high" -> "高"
    "xhigh" -> "很高"
    else -> value
}

internal fun providerLabel(id: String, name: String? = null): String = when (id) {
    "codex-app-server" -> "Codex"
    "grok-acp" -> "Grok"
    "opencode-acp" -> "OpenCode"
    "antigravity-acp" -> "Antigravity"
    "external-dot-mcp" -> "Dot"
    "simulated" -> "模拟运行时"
    else -> name ?: id
}
