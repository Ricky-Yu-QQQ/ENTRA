package dev.entra.entra_client

import android.graphics.BitmapFactory
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin
import org.json.JSONObject

@Composable
internal fun BotAvatar(bot: Bot?, size: Dp = 44.dp) {
    BotAvatar(avatarTone(bot), bot?.design, size)
}

@Composable
internal fun BotAvatar(tone: String, design: JSONObject?, size: Dp) {
    if (design == null) {
        val assets = LocalContext.current.assets
        val image = remember(assets, tone) {
            assets.open("avatars/felt-$tone.webp").use(BitmapFactory::decodeStream).asImageBitmap()
        }
        Image(image, contentDescription = null, modifier = Modifier.size(size))
        return
    }
    val palette = LocalWorkbenchNavigation.current.avatarColors
    val base = palette[tone] ?: palette.getValue("iris")
    Canvas(Modifier.size(size)) {
        scale(this.size.width / 64, this.size.height / 64, pivot = Offset.Zero) {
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
                    else -> addOval(Rect(4f, 4f, 60f, 60f))
                }
            }
            val material = design?.text("material").orEmpty().ifBlank { "plush" }
            val eyeColor = Color(0xFF1B1A2C)
            clipPath(contour) {
                drawRect(base, size = Size(64f, 64f))
                if (material != "flat") {
                    drawRect(Brush.radialGradient(listOf(Color.White.copy(alpha = .46f), Color.Transparent),
                        Offset(19f, 12f), 48f), size = Size(64f, 64f))
                    drawRect(Brush.verticalGradient(listOf(Color.Transparent, Color.Black.copy(alpha = .22f)), 24f, 65f),
                        size = Size(64f, 64f))
                }
                if (material == "plush") {
                    for (dot in 0..420) {
                        val x = ((dot * 181 + (dot * dot) % 197) % 641) / 10f
                        val y = ((dot * 257 + (dot * dot) % 307) % 641) / 10f
                        drawCircle(if (dot % 2 == 0) Color.White.copy(alpha = .15f) else eyeColor.copy(alpha = .12f),
                            .35f, Offset(x, y))
                    }
                }
                for (x in listOf(24f, 40f)) {
                    val arc = design?.text("eyes") == "arc" || (design?.text("eyes") == "wink" && x == 40f)
                    when (design?.text("eyes")) {
                        "toonDot", "focused" -> drawCircle(eyeColor, 3.1f, Offset(x, 33f))
                        "cyber" -> drawLine(eyeColor, Offset(x - 3f, 32f), Offset(x + 3f, 33f), 2.3f)
                        else -> drawRoundRect(eyeColor, Offset(x - 2.6f, if (arc) 32f else 29f),
                            Size(5.2f, if (arc) 2.4f else 8f), CornerRadius(4f))
                    }
                    if (design?.text("eyes") in setOf("sparkle", "bright")) {
                        drawCircle(Color.White, 1.1f, Offset(x + .4f, 31f))
                    }
                    if (design?.text("eyes") == "lashes") {
                        val direction = if (x < 32f) -1f else 1f
                        drawLine(eyeColor, Offset(x + direction * 2f, 30f), Offset(x + direction * 5f, 28f), 1.2f)
                    }
                    when (design?.text("brows")) {
                        "raised" -> drawArc(eyeColor, 195f, 150f, false, Offset(x - 3.5f, 23f), Size(7f, 3.5f), style = Stroke(1.3f))
                        "focused" -> drawLine(eyeColor, Offset(x - 3f, if (x < 32f) 24f else 26f),
                            Offset(x + 3f, if (x < 32f) 26f else 24f), 1.3f)
                    }
                }
            }
            val accessory = design?.text("accessory")
            when {
                accessory == "shades" || design?.text("glasses") == "shades" -> {
                    for (x in listOf(17f, 33f)) drawRoundRect(eyeColor, Offset(x, 27f), Size(14f, 10f), CornerRadius(3f))
                    drawLine(eyeColor, Offset(29f, 30f), Offset(35f, 30f), 2f)
                }
                accessory == "glasses" || design?.text("glasses") == "round" -> {
                    for (x in listOf(24f, 40f)) drawCircle(eyeColor, 7f, Offset(x, 33f), style = Stroke(1.8f))
                    drawLine(eyeColor, Offset(31f, 32f), Offset(33f, 32f), 1.8f)
                }
                accessory == "headphones" -> {
                    drawArc(eyeColor, 180f, 180f, false, Offset(7f, 5f), Size(50f, 50f), style = Stroke(3.5f))
                    for (x in listOf(4f, 53f)) drawRoundRect(eyeColor, Offset(x, 29f), Size(7f, 15f), CornerRadius(4f))
                }
                accessory == "beret" -> drawOval(Color(0xFF4C3B6D), Offset(13f, 3f), Size(37f, 12f))
                accessory == "sprout" -> {
                    drawLine(Color(0xFF207655), Offset(32f, 11f), Offset(33f, 1f), 2f)
                    drawOval(Color(0xFF45996B), Offset(33f, 1f), Size(10f, 5f))
                }
                accessory == "antenna" -> {
                    drawLine(eyeColor, Offset(32f, 13f), Offset(32f, 4f), 2f)
                    drawCircle(base, 4f, Offset(32f, 4f))
                }
                accessory == "bowtie" -> drawPath(Path().apply {
                    moveTo(22f, 48f); lineTo(42f, 57f); lineTo(42f, 48f); lineTo(22f, 57f); close()
                }, eyeColor)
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
