package dev.entra.entra_client

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Check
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

internal data class BotLook(
    val color: String = "white",
    val shape: String = "orb",
    val material: String = "plush",
    val accessory: String = "none",
    val glasses: String = "none",
    val eyes: String = "classic",
    val brows: String = "none",
) {
    fun design() = json("shape" to shape, "material" to material, "accessory" to accessory,
        "glasses" to glasses, "eyes" to eyes, "brows" to brows)

    companion object {
        private fun from(color: String, design: JSONObject?) = BotLook(
            color, when (val shape = design?.text("shape").orEmpty()) {
                "", "round" -> "orb"
                "square" -> "squircle"
                else -> shape
            }, design?.text("material").orEmpty().ifBlank { "plush" },
            when (val accessory = design?.text("accessory").orEmpty()) {
                "", "glasses", "shades" -> "none"
                "antenna" -> "sprout"
                else -> accessory
            },
            design?.string("glasses") ?: when (design?.text("accessory")) {
                "glasses" -> "round"
                "shades" -> "shades"
                else -> "none"
            },
            when (val eyes = design?.text("eyes").orEmpty()) {
                "", "calm" -> "classic"
                "bright" -> "sparkle"
                "focused" -> "toonDot"
                "wink" -> "arc"
                else -> eyes
            }, design?.text("brows").orEmpty().ifBlank { "none" },
        )

        fun from(bot: Bot) = from(avatarTone(bot), bot.design)
        val saver = Saver<BotLook, String>(
            save = { json("color" to it.color, "design" to it.design()).toString() },
            restore = { value -> JSONObject(value).let { from(it.text("color"), it.optJSONObject("design")) } },
        )
    }
}

@Composable
internal fun AvatarPicker(look: BotLook, change: (BotLook) -> Unit) {
    val colors = MaterialTheme.colorScheme
    val swatches = LocalWorkbenchNavigation.current.avatarColors
    val names = mapOf("iris" to "紫色", "lilac" to "粉色", "ocean" to "蓝色",
        "jade" to "绿色", "ochre" to "琥珀色", "lagoon" to "青色", "white" to "纯白",
        "coral" to "珊瑚红", "tangerine" to "活力橙")
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(9.dp)) {
        Box(Modifier.fillMaxWidth().padding(vertical = 3.dp), contentAlignment = Alignment.Center) {
            BotAvatar(look.color, look.design(), 96.dp)
        }
        Text("颜色", style = MaterialTheme.typography.labelLarge)
        Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).selectableGroup(),
            horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            for ((id, color) in swatches) {
                Box(Modifier.size(36.dp).border(1.dp, if (look.color == id) colors.onSurface else colors.outlineVariant, CircleShape)
                    .background(color, CircleShape).selectable(look.color == id, role = Role.RadioButton,
                        onClick = { change(look.copy(color = id)) }).semantics { contentDescription = names[id] ?: id },
                    contentAlignment = Alignment.Center) {
                    if (look.color == id) Icon(Icons.Outlined.Check, null, Modifier.size(18.dp), tint = Color(0xFF1B1A2C))
                }
            }
        }
        LookField("形状", listOf("orb" to "圆球", "squircle" to "圆角方形", "cloud" to "云朵", "ears" to "立耳",
            "cat" to "猫", "capsule" to "胶囊", "heart" to "爱心", "triangle" to "三角形", "drop" to "水滴", "star" to "星形"), look.shape) {
            change(look.copy(shape = it))
        }
        LookField("材质", listOf("plush" to "毛毡", "flat" to "纯色", "toon" to "卡通"), look.material) {
            change(look.copy(material = it))
        }
        LookField("配饰", listOf("none" to "无", "headphones" to "耳机", "beret" to "贝雷帽", "sprout" to "芽苗", "bowtie" to "领结"),
            look.accessory) { change(look.copy(accessory = it)) }
        LookField("眼镜", listOf("none" to "无", "round" to "圆框", "shades" to "墨镜"), look.glasses) {
            change(look.copy(glasses = it))
        }
        LookField("眼睛", listOf("classic" to "经典", "lashes" to "睫毛", "sparkle" to "闪亮", "toonDot" to "圆点",
            "cyber" to "数码", "arc" to "弯弯眼"), look.eyes) { change(look.copy(eyes = it)) }
        LookField("眉毛", listOf("none" to "无", "raised" to "抬眉", "focused" to "专注"), look.brows) {
            change(look.copy(brows = it))
        }
    }
}

@Composable
private fun LookField(label: String, options: List<Pair<String, String>>, value: String, change: (String) -> Unit) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Text(label, Modifier.weight(1f))
        Choice(label, options, value, change)
    }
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
        }, enabled = !busy) { Text("保存形象") }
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
    "simulated" -> "模拟运行时"
    else -> name ?: id
}
