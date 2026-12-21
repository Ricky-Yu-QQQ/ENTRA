package dev.entra.entra_client

import androidx.core.graphics.toColorInt
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.runtime.remember
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.graphics.ColorMatrix
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.toArgb
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.requiredSize
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.drawscope.Fill
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin
import org.json.JSONObject

internal val LocalOfflineBots = compositionLocalOf<Set<Bot>> { emptySet() }
private val grayscale = ColorFilter.colorMatrix(ColorMatrix().apply { setToSaturation(0f) })

@Composable
internal fun BotAvatar(bot: Bot?, size: Dp = 44.dp, state: String = "idle", animate: Boolean = false) {
    val offline = bot != null && bot in LocalOfflineBots.current
    BotAvatar(avatarTone(bot), bot?.design, size, if (offline) "sleep" else state, animate && !offline, bot?.id, offline)
}

@Composable
internal fun BotAvatar(tone: String, design: JSONObject?, size: Dp, state: String = "idle", animate: Boolean = false,
                       botId: String? = null, offline: Boolean = false) {
    val palette = LocalWorkbenchNavigation.current.avatarColors
    val dark = LocalDarkAppearance.current
    val monochrome = tone == "white"
    val look = remember(tone, design, offline) { BotLook.from(tone, design).forDisplay(offline) }
    val base = look.tint?.let { Color(it.toColorInt()) }
        ?: if (monochrome && !dark) Color(0xFF111112) else palette[tone] ?: palette.getValue("iris")
    val hex = remember(base) { "#" + (base.toArgb() and 0xffffff).toString(16).padStart(6, '0') }
    val pixels = when {
        size >= 80.dp -> 256
        size >= 36.dp -> 128
        else -> 80
    }
    val active = state != "idle" && state != "sleep"
    val lightEyes = !dark && base.luminance() < .86f
    val frame = portraitFrame(look, hex, pixels, state, animate || active, botId, lightEyes)
    if (frame != null) {
        // Compose centers the oversized frame inside the original layout slot.
        val frameSize = size * (frame.width.toFloat() / pixels)
        Image(frame, contentDescription = null, modifier = Modifier.size(size).requiredSize(frameSize),
            colorFilter = if (offline) grayscale else null)
        return
    }
    val eyeColor = if (lightEyes || base.luminance() < .1f) Color.White else Color(0xFF111112)
    val glance = state == "idle"
    Canvas(Modifier.size(size)) {
        withTransform({
            scale(this.size.width / 64, this.size.height / 64, pivot = Offset.Zero)
            if (glance && look.glasses != "none") rotate(-16f, Offset(32f, 32f))
        }) {
            val contour = Path().apply {
                when (design?.text("shape")) {
                    "squircle", "square" -> addRoundRect(RoundRect(Rect(5f, 5f, 59f, 59f), CornerRadius(15f)))
                    "capsule" -> addRoundRect(RoundRect(Rect(4f, 12f, 60f, 52f), CornerRadius(21f)))
                    "triangle" -> {
                        moveTo(26f, 9f); quadraticTo(32f, 0f, 39f, 10f)
                        lineTo(60f, 48f); quadraticTo(64f, 59f, 52f, 59f)
                        lineTo(12f, 59f); quadraticTo(1f, 59f, 5f, 49f); close()
                    }
                    "cat", "ears" -> {
                        moveTo(8f, 30f); lineTo(9f, 9f); quadraticTo(9f, 3f, 15f, 7f)
                        lineTo(25f, 16f); quadraticTo(33f, 13f, 40f, 16f)
                        lineTo(51f, 7f); quadraticTo(57f, 4f, 57f, 12f)
                        lineTo(58f, 32f); cubicTo(67f, 69f, -3f, 69f, 8f, 30f); close()
                    }
                    "heart" -> {
                        moveTo(32f, 59f); cubicTo(22f, 50f, 2f, 40f, 2f, 25f)
                        cubicTo(2f, 6f, 22f, 4f, 32f, 17f)
                        cubicTo(43f, 4f, 62f, 6f, 62f, 25f)
                        cubicTo(62f, 40f, 42f, 50f, 32f, 59f); close()
                    }
                    "drop" -> {
                        moveTo(33f, 3f); cubicTo(36f, 7f, 60f, 28f, 60f, 40f)
                        cubicTo(60f, 67f, 4f, 67f, 4f, 40f)
                        cubicTo(4f, 28f, 29f, 7f, 33f, 3f); close()
                    }
                    "star" -> {
                        for (point in 0..9) {
                            val radius = if (point % 2 == 0) 30 else 23
                            val angle = PI * point / 5 - PI / 2
                            val x = 32f + (radius * cos(angle)).toFloat()
                            val y = 32f + (radius * sin(angle)).toFloat()
                            if (point == 0) moveTo(x, y) else lineTo(x, y)
                        }
                        close()
                    }
                    "cloud" -> {
                        moveTo(10f, 52f); cubicTo(-2f, 46f, 0f, 28f, 12f, 25f)
                        cubicTo(10f, 9f, 37f, 2f, 44f, 19f)
                        cubicTo(67f, 15f, 69f, 53f, 51f, 54f)
                        quadraticTo(28f, 63f, 10f, 52f); close()
                    }
                    else -> addOval(Rect(0f, 0f, 64f, 64f))
                }
            }
            val material = look.material
            val flat = material == "flat"
            clipPath(contour) {
                drawRect(base, size = Size(64f, 64f))
                if (!flat) {
                    drawRect(Brush.radialGradient(listOf(Color.White.copy(alpha = .21f), Color.Transparent),
                        Offset(19f, 12f), 48f), size = Size(64f, 64f))
                    drawRect(Brush.verticalGradient(listOf(Color.Transparent, Color.Black.copy(alpha = .09f)), 24f, 65f),
                        size = Size(64f, 64f))
                }
                if (material == "plush" || material == "short") {
                    for (dot in 0..420) {
                        val x = ((dot * 181 + (dot * dot) % 197) % 641) / 10f
                        val y = ((dot * 257 + (dot * dot) % 307) % 641) / 10f
                        drawCircle(if (dot % 2 == 0) Color.White.copy(alpha = .08f) else eyeColor.copy(alpha = .055f),
                            .35f, Offset(x, y))
                    }
                }
                if (glance && look.glasses == "none") {
                    val turn = if (look.shape == "orb" && look.accessory == "none") 1f else .68f
                    drawContext.transform.translate(9f * turn, -11f * turn)
                    drawContext.transform.rotate(-28f * turn, Offset(32f, 32f))
                }
                val framed = look.glasses != "none"
                for (x in if (framed) listOf(19f, 45f) else listOf(24f, 40f)) {
                    val radius = if (framed) 2.7f else 3.6f
                    when (state) {
                        "success" -> drawArc(eyeColor, 190f, 160f, false, Offset(x - 4f, 29f), Size(8f, 10f),
                            style = Stroke(3.6f, cap = StrokeCap.Round))
                        "sleep" -> drawArc(eyeColor, 10f, 160f, false, Offset(x - 4f, 30f), Size(8f, 4f),
                            style = Stroke(2f, cap = StrokeCap.Round))
                        "error" -> for (dy in listOf(-3f, 3f)) {
                            drawLine(eyeColor, Offset(x - 3f, 32f - dy), Offset(x + 3f, 32f + dy), 2.4f, StrokeCap.Round)
                        }
                        else -> drawRoundRect(eyeColor, Offset(x - radius, 32f - radius * 2.15f),
                            Size(2 * radius, 4.3f * radius), CornerRadius(radius))
                    }
                    when (design?.text("brows")) {
                        "raised" -> drawArc(eyeColor, 195f, 150f, false, Offset(x - 3.5f, 23f), Size(7f, 3.5f), style = Stroke(1.3f))
                        "focused" -> drawLine(eyeColor, Offset(x - 3f, if (x < 32f) 24f else 26f),
                            Offset(x + 3f, if (x < 32f) 26f else 24f), 1.3f)
                    }
                }
            }
            val accessory = look.accessory
            if (look.glasses != "none") {
                val frameColor = when {
                    offline -> Color(0xFF303030)
                    !flat -> if (look.glasses == "tea") Color(0xFF793413) else Color(0xFF171821)
                    look.glasses == "tea" -> if (eyeColor == Color.White) Color(0xFFFFB446) else Color(0xFF89330E)
                    look.glasses == "shades" && eyeColor == Color.White -> Color(0xFF7381AD)
                    else -> eyeColor
                }
                drawLine(frameColor, Offset(28f, 30f), Offset(36f, 30f), 2f)
                for (x in listOf(19f, 45f)) {
                    if (look.glasses == "round") drawCircle(frameColor, 9f, Offset(x, 32f), style = Stroke(2.3f))
                    else drawRoundRect(frameColor, Offset(x - 9f, 24f), Size(18f, 16f), CornerRadius(5f),
                        style = if (look.glasses == "shades") Fill else Stroke(2.5f))
                    if (!flat) drawLine(Color.White.copy(alpha = .48f), Offset(x - 5f, 30f),
                        Offset(x - 3f, 27.5f), 1.4f, StrokeCap.Round)
                }
            }
            when (accessory) {
                "headphones", "frost" -> {
                    val pale = accessory == "frost"
                    val shell = if (offline) if (pale) Color.White else Color.DarkGray
                        else if (pale) Color(0xFFFFF4D9) else Color(0xFF414665)
                    val pad = if (offline) if (pale) Color.LightGray else Color.Black
                        else if (pale) Color(0xFFA6ADD2) else Color(0xFF17182B)
                    drawArc(if (pale) pad else shell, 180f, 180f, false,
                        Offset(6f, 4f), Size(52f, 52f), style = Stroke(3.5f))
                    for (side in listOf(-1, 1)) {
                        drawRoundRect(pad, Offset(28f + side * 24, 22f), Size(8f, 20f), CornerRadius(4f))
                        drawRoundRect(shell, Offset(29f + side * 28, 24f), Size(6f, 16f), CornerRadius(3f))
                    }
                }
            }
        }
    }
}

private val legacyAvatarTones = listOf("iris", "lilac", "ocean", "jade", "ochre", "lagoon")
private val avatarTones = legacyAvatarTones + listOf("white", "coral", "tangerine")

internal fun avatarTone(bot: Bot?): String {
    if (bot == null) return "white"
    if (bot.color in avatarTones) return bot.color
    val key = bot.id.lowercase()
    return when {
        "writer" in key -> "ochre"
        "scout" in key -> "lagoon"
        listOf("ops", "server", "grok").any { it in key } -> "jade"
        "build" in key || "codex" in key -> "ocean"
        listOf("research", "antigravity", "acp").any { it in key } -> "lilac"
        key.isBlank() || listOf("laoda", "entra", "claude").any { it in key } -> "iris"
        else -> legacyAvatarTones[key.fold(0) { hash, char -> (hash * 31 + char.code) % legacyAvatarTones.size }]
    }
}

internal fun userBubbleColor(bot: Bot?, isGroup: Boolean, dark: Boolean, palette: Map<String, Color>): Color {
    val neutral = if (dark) Color(0xFF232327) else Color(0xFF1C1C1E)
    if (isGroup || bot == null) return neutral
    val tone = avatarTone(bot)
    val customTint = bot.design?.string("tint")?.takeIf { it.isNotBlank() }?.let {
        runCatching { Color(it.toColorInt()) }.getOrNull()
    }
    if (customTint == null) {
        return when (tone) {
            "white" -> neutral
            "ocean" -> Color(0xFF116DD2)
            "iris" -> Color(0xFF7845D7)
            else -> palette[tone]?.let { lerp(Color(0xFF111112), it, 0.58f) } ?: neutral
        }
    }
    val hex = "#" + (customTint.toArgb() and 0xFFFFFF).toString(16).padStart(6, '0')
    if (hex.equals("#ffffff", ignoreCase = true) || hex.equals("#111112", ignoreCase = true)) return neutral
    return lerp(Color(0xFF111112), customTint, 0.58f)
}
