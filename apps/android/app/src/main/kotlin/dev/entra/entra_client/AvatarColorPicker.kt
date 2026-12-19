package dev.entra.entra_client

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.core.graphics.toColorInt

private val hueStops = listOf(Color.Red, Color.Yellow, Color.Green, Color.Cyan, Color.Blue, Color.Magenta, Color.Red)

private fun Color.hex() = (toArgb() and 0xffffff).toString(16).padStart(6, '0').uppercase()

private fun Color.hsvComponents() = FloatArray(3).also { android.graphics.Color.colorToHSV(toArgb(), it) }

@Composable
internal fun CustomAvatarColor(look: BotLook, creating: Boolean, enabled: Boolean = true, showLabel: Boolean = false, change: (BotLook) -> Unit) {
    val colors = MaterialTheme.colorScheme
    val preset = if (look.color == "white") colors.inverseSurface else LocalWorkbenchNavigation.current.avatarColors[look.color]
    val tint = look.tint?.let { Color(it.toColorInt()) }
    var open by rememberSaveable { mutableStateOf(false) }
    Row(Modifier.clip(CircleShape).clickable(enabled = enabled, role = Role.Button) { open = true }
        .semantics { if (!showLabel) contentDescription = "自定义颜色"; selected = tint != null },
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        if (showLabel) Text("自定义颜色", style = MaterialTheme.typography.labelMedium, color = colors.onSurfaceVariant)
        Box(Modifier.size(32.dp)
            .border(1.dp, if (tint != null) colors.onSurface else Color.Transparent, CircleShape)
            .padding(4.dp).background(Brush.sweepGradient(hueStops), CircleShape)
            .padding(3.dp).background(tint ?: colors.surface, CircleShape).border(1.dp, colors.surface, CircleShape))
    }
    if (open) AvatarColorDialog(tint ?: preset ?: colors.primary, creating, { open = false }) { hex ->
        change(look.copy(tint = hex))
        open = false
    }
}

@Composable
private fun AvatarColorDialog(initial: Color, creating: Boolean, close: () -> Unit, apply: (String) -> Unit) {
    val start = remember { initial.hsvComponents() }
    var hue by rememberSaveable { mutableFloatStateOf(start[0]) }
    var saturation by rememberSaveable { mutableFloatStateOf(start[1]) }
    var brightness by rememberSaveable { mutableFloatStateOf(start[2]) }
    var field by rememberSaveable(stateSaver = TextFieldValue.Saver) {
        mutableStateOf(TextFieldValue(initial.hex()))
    }
    var editing by remember { mutableStateOf(false) }
    LaunchedEffect(editing) {
        if (editing) field = field.copy(selection = TextRange(0, field.text.length))
    }
    val current = Color.hsv(hue, saturation, brightness)
    val complete = field.text.length == 6
    val reserved = creating && complete && BotLook(tint = "#${field.text}").reservedGray
    fun confirm() {
        if (complete && !reserved) apply("#" + field.text.lowercase())
    }
    fun pick(h: Float, s: Float, v: Float) {
        hue = h
        saturation = s
        brightness = v
        field = TextFieldValue(Color.hsv(h, s, v).hex(), if (editing) TextRange(0, 6) else TextRange.Zero)
    }

    val colors = MaterialTheme.colorScheme
    Dialog(onDismissRequest = close) {
        Surface(shape = RoundedCornerShape(24.dp), color = colors.surfaceContainer) {
            Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(20.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp)) {
                Text("自定义颜色", style = MaterialTheme.typography.titleMedium)
                Canvas(Modifier.fillMaxWidth().heightIn(min = 96.dp, max = 184.dp).aspectRatio(1.6f)
                    .semantics {
                        contentDescription = "饱和度与明度"
                        stateDescription = "饱和度 ${(saturation * 100).toInt()}%，明度 ${(brightness * 100).toInt()}%"
                    }.pickColor { x, y -> pick(hue, x, 1f - y) }) {
                    val radius = CornerRadius(12.dp.toPx())
                    drawRoundRect(Color.hsv(hue, 1f, 1f), cornerRadius = radius)
                    drawRoundRect(Brush.horizontalGradient(listOf(Color.White, Color.Transparent)), cornerRadius = radius)
                    drawRoundRect(Brush.verticalGradient(listOf(Color.Transparent, Color.Black)), cornerRadius = radius)
                    val point = Offset(saturation * size.width, (1f - brightness) * size.height)
                    drawCircle(Color.Black.copy(alpha = .32f), 10.dp.toPx(), point, style = Stroke(2.dp.toPx()))
                    drawCircle(Color.White, 8.dp.toPx(), point, style = Stroke(2.dp.toPx()))
                }
                Canvas(Modifier.fillMaxWidth().height(32.dp).semantics {
                    contentDescription = "色相"
                    progressBarRangeInfo = ProgressBarRangeInfo(hue, 0f..360f)
                    setProgress { pick(it.coerceIn(0f, 360f), saturation, brightness); true }
                }.pickColor { x, _ -> pick(x * 360f, saturation, brightness) }) {
                    val half = 7.dp.toPx()
                    drawRoundRect(Brush.horizontalGradient(hueStops), Offset(0f, center.y - half),
                        Size(size.width, half * 2), CornerRadius(half))
                    val point = Offset(size.width * hue / 360f, center.y)
                    drawCircle(Color.Black.copy(alpha = .32f), 11.dp.toPx(), point)
                    drawCircle(Color.hsv(hue, 1f, 1f), 9.dp.toPx(), point)
                    drawCircle(Color.White, 9.dp.toPx(), point, style = Stroke(3.dp.toPx()))
                }
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                    Box(Modifier.size(40.dp).background(current, CircleShape).border(1.dp, colors.outlineVariant, CircleShape))
                    OutlinedTextField(field, { next ->
                        val text = next.text.removePrefix("#")
                        if (text.length <= 6 && text.all { it in "0123456789abcdefABCDEF" }) {
                            field = if (text == next.text) next else TextFieldValue(text, TextRange(text.length))
                            if (text.length == 6) {
                                val hsv = Color("#$text".toColorInt()).hsvComponents()
                                if (hsv[1] > 0) hue = hsv[0]
                                saturation = hsv[1]
                                brightness = hsv[2]
                            }
                        }
                    }, Modifier.weight(1f).onFocusChanged { editing = it.isFocused }, singleLine = true,
                        label = { Text("六位色值") }, prefix = { Text("#") },
                        trailingIcon = {
                            if (editing && field.text.isNotEmpty()) IconButton({ field = TextFieldValue() }) {
                                MobileIcon(R.drawable.kubai_x, 16.dp, contentDescription = "清空色值")
                            }
                        },
                        shape = RoundedCornerShape(12.dp), isError = reserved,
                        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Characters, autoCorrectEnabled = false,
                            keyboardType = KeyboardType.Ascii, imeAction = ImeAction.Done),
                        keyboardActions = KeyboardActions(onDone = { confirm() }))
                }
                if (reserved) Text("灰色用于表示离线，请换一种颜色。", style = MaterialTheme.typography.bodySmall, color = colors.error)
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
                    verticalAlignment = Alignment.CenterVertically) {
                    TextButton(close, colors = neutralTextColors()) { Text("取消") }
                    PhoneAction("确定", ::confirm, enabled = complete && !reserved)
                }
            }
        }
    }
}

@Composable
private fun Modifier.pickColor(pick: (Float, Float) -> Unit): Modifier {
    val onPick by rememberUpdatedState(pick)
    return pointerInput(Unit) {
        awaitEachGesture {
            val down = awaitFirstDown()
            var point = down
            do {
                point.consume()
                onPick((point.position.x / size.width).coerceIn(0f, 1f), (point.position.y / size.height).coerceIn(0f, 1f))
                point = awaitPointerEvent().changes.firstOrNull { it.id == down.id } ?: break
            } while (point.pressed)
        }
    }
}
