package dev.entra.entra_client

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.rememberTransformableState
import androidx.compose.foundation.gestures.transformable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.Placeholder
import androidx.compose.ui.text.PlaceholderVerticalAlign
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.util.Locale
import kotlinx.coroutines.delay
import org.json.JSONObject

internal sealed class MessageFilePreviewState {
    data object Loading : MessageFilePreviewState()

    class Ready(
        val artifactId: String?,
        val name: String,
        val mimeType: String,
        val bytes: ByteArray,
        val textContent: String?,
        val image: ImageBitmap?,
    ) : MessageFilePreviewState()

    data class Failed(val status: Int?, val reason: String) : MessageFilePreviewState()
}

internal fun decodePreviewText(bytes: ByteArray, mimeType: String): String? {
    val normalized = mimeType.substringBefore(';').trim().lowercase(Locale.ROOT)
    if (normalized.startsWith("image/") || normalized.startsWith("video/") ||
        normalized.startsWith("audio/") || normalized == "application/pdf"
    ) return null
    val explicitText = normalized.startsWith("text/") ||
        normalized == "application/json" ||
        normalized == "application/xml" ||
        normalized == "application/javascript" ||
        normalized.endsWith("+json") ||
        normalized.endsWith("+xml")
    val decoded = runCatching {
        Charsets.UTF_8.newDecoder()
            .onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT)
            .decode(ByteBuffer.wrap(bytes))
            .toString()
    }.getOrNull() ?: return null
    if (!explicitText && decoded.any { ch ->
            val code = ch.code
            code in 0x00..0x08 || code == 0x0B || code == 0x0C || code in 0x0E..0x1F
        }
    ) return null
    return decoded.replace("\r\n", "\n").replace('\r', '\n')
}

internal fun formatMessageFileError(status: Int?, detail: String?): String {
    val suffix = detail?.takeIf(String::isNotBlank)?.let { "（$it）" }.orEmpty()
    return when (status) {
        403 -> "无权读取此文件：可能位于工作区外、隐藏目录或未获授权$suffix"
        404 -> "文件不存在或已被移动$suffix"
        413 -> "文件超过预览大小限制$suffix"
        else -> detail?.takeIf(String::isNotBlank) ?: "无法读取文件"
    }
}

internal fun fileChipInlineContent(dark: Boolean): Map<String, InlineTextContent> =
    allFileChipStyles.associate { style ->
        "file_icon_${style.id}" to InlineTextContent(
            placeholder = Placeholder(
                width = 17.sp,
                height = 14.sp,
                placeholderVerticalAlign = PlaceholderVerticalAlign.TextCenter,
            ),
        ) {
            Box(
                Modifier.fillMaxSize().padding(end = 3.dp),
                contentAlignment = Alignment.Center,
            ) {
                FileChipGlyph(style.iconKind, style.color(dark), Modifier.size(14.dp))
            }
        }
    }

@Composable
internal fun FileChipGlyph(kind: FileChipIconKind, color: Color, modifier: Modifier = Modifier) {
    Canvas(modifier) {
        val w = size.width
        val h = size.height
        val stroke = Stroke(width = 1.35.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round)
        when (kind) {
            FileChipIconKind.IMAGE -> {
                drawRoundRect(
                    color = color,
                    topLeft = Offset(w * 0.12f, h * 0.16f),
                    size = Size(w * 0.76f, h * 0.68f),
                    cornerRadius = CornerRadius(w * 0.14f, w * 0.14f),
                    style = stroke,
                )
                drawCircle(color = color, radius = w * 0.08f, center = Offset(w * 0.34f, h * 0.39f))
                val mountain = Path().apply {
                    moveTo(w * 0.18f, h * 0.76f)
                    lineTo(w * 0.44f, h * 0.52f)
                    lineTo(w * 0.60f, h * 0.66f)
                    lineTo(w * 0.72f, h * 0.54f)
                    lineTo(w * 0.84f, h * 0.72f)
                }
                drawPath(mountain, color = color, style = stroke)
            }
            FileChipIconKind.VIDEO -> {
                drawRoundRect(
                    color = color,
                    topLeft = Offset(w * 0.10f, h * 0.18f),
                    size = Size(w * 0.80f, h * 0.64f),
                    cornerRadius = CornerRadius(w * 0.14f, w * 0.14f),
                    style = stroke,
                )
                val play = Path().apply {
                    moveTo(w * 0.42f, h * 0.34f)
                    lineTo(w * 0.66f, h * 0.50f)
                    lineTo(w * 0.42f, h * 0.66f)
                    close()
                }
                drawPath(play, color = color, style = stroke)
            }
            FileChipIconKind.AUDIO -> {
                val xs = floatArrayOf(0.18f, 0.34f, 0.50f, 0.66f, 0.82f)
                val halfHeights = floatArrayOf(0.12f, 0.28f, 0.18f, 0.32f, 0.14f)
                for (i in xs.indices) {
                    val x = w * xs[i]
                    val hh = h * halfHeights[i]
                    drawLine(
                        color = color,
                        start = Offset(x, h * 0.50f - hh),
                        end = Offset(x, h * 0.50f + hh),
                        strokeWidth = stroke.width,
                        cap = StrokeCap.Round,
                    )
                }
            }
            FileChipIconKind.DATA -> {
                val left = Path().apply {
                    moveTo(w * 0.38f, h * 0.16f)
                    lineTo(w * 0.26f, h * 0.16f)
                    lineTo(w * 0.26f, h * 0.42f)
                    lineTo(w * 0.16f, h * 0.50f)
                    lineTo(w * 0.26f, h * 0.58f)
                    lineTo(w * 0.26f, h * 0.84f)
                    lineTo(w * 0.38f, h * 0.84f)
                }
                val right = Path().apply {
                    moveTo(w * 0.62f, h * 0.16f)
                    lineTo(w * 0.74f, h * 0.16f)
                    lineTo(w * 0.74f, h * 0.42f)
                    lineTo(w * 0.84f, h * 0.50f)
                    lineTo(w * 0.74f, h * 0.58f)
                    lineTo(w * 0.74f, h * 0.84f)
                    lineTo(w * 0.62f, h * 0.84f)
                }
                drawPath(left, color = color, style = stroke)
                drawPath(right, color = color, style = stroke)
            }
            FileChipIconKind.MARKDOWN -> {
                drawDocOutline(w, h, color, stroke)
                drawLine(color, Offset(w * 0.32f, h * 0.48f), Offset(w * 0.68f, h * 0.48f), stroke.width, StrokeCap.Round)
                drawLine(color, Offset(w * 0.32f, h * 0.66f), Offset(w * 0.58f, h * 0.66f), stroke.width, StrokeCap.Round)
            }
            FileChipIconKind.PDF -> {
                drawDocOutline(w, h, color, stroke)
                drawLine(color, Offset(w * 0.32f, h * 0.52f), Offset(w * 0.68f, h * 0.52f), stroke.width, StrokeCap.Round)
                drawLine(color, Offset(w * 0.32f, h * 0.69f), Offset(w * 0.62f, h * 0.69f), stroke.width, StrokeCap.Round)
            }
            FileChipIconKind.CODE -> {
                val left = Path().apply {
                    moveTo(w * 0.34f, h * 0.28f)
                    lineTo(w * 0.12f, h * 0.50f)
                    lineTo(w * 0.34f, h * 0.72f)
                }
                val right = Path().apply {
                    moveTo(w * 0.66f, h * 0.28f)
                    lineTo(w * 0.88f, h * 0.50f)
                    lineTo(w * 0.66f, h * 0.72f)
                }
                drawPath(left, color = color, style = stroke)
                drawPath(right, color = color, style = stroke)
                drawLine(color, Offset(w * 0.56f, h * 0.22f), Offset(w * 0.44f, h * 0.78f), stroke.width, StrokeCap.Round)
            }
            FileChipIconKind.DOCUMENT -> {
                drawDocOutline(w, h, color, stroke)
                drawLine(color, Offset(w * 0.32f, h * 0.62f), Offset(w * 0.64f, h * 0.62f), stroke.width, StrokeCap.Round)
            }
        }
    }
}

private fun androidx.compose.ui.graphics.drawscope.DrawScope.drawDocOutline(
    w: Float,
    h: Float,
    color: Color,
    stroke: Stroke,
) {
    val outline = Path().apply {
        moveTo(w * 0.20f, h * 0.12f)
        lineTo(w * 0.58f, h * 0.12f)
        lineTo(w * 0.80f, h * 0.34f)
        lineTo(w * 0.80f, h * 0.88f)
        lineTo(w * 0.20f, h * 0.88f)
        close()
    }
    drawPath(outline, color = color, style = stroke)
    val fold = Path().apply {
        moveTo(w * 0.56f, h * 0.12f)
        lineTo(w * 0.56f, h * 0.34f)
        lineTo(w * 0.80f, h * 0.34f)
    }
    drawPath(fold, color = color, style = stroke)
}

@Composable
internal fun MessageFilePreviewDialog(
    model: Workbench,
    messageId: String,
    link: ParsedFileLink,
    saveArtifact: (JSONObject) -> Unit,
    onCopied: () -> Unit,
    close: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val dark = LocalDarkAppearance.current
    val mono = LocalEntraMono.current
    @Suppress("DEPRECATION") val clipboard = LocalClipboardManager.current
    var attempt by remember(messageId, link.rawUrl) { mutableIntStateOf(0) }
    var copiedPath by remember { mutableStateOf(false) }
    LaunchedEffect(copiedPath) {
        if (copiedPath) {
            delay(1500)
            copiedPath = false
        }
    }
    val copyPath = {
        clipboard.setText(AnnotatedString(link.path))
        copiedPath = true
        onCopied()
    }
    val state by produceState<MessageFilePreviewState>(
        initialValue = MessageFilePreviewState.Loading,
        model,
        messageId,
        link.rawUrl,
        attempt,
    ) {
        value = MessageFilePreviewState.Loading
        value = model.readMessageFile(messageId, link)
    }
    val displayPath = remember(link) {
        link.lineRange?.let { "${link.path}#${it.label}" } ?: link.path
    }

    Dialog(onDismissRequest = close, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(Modifier.fillMaxSize(), color = colors.surface, contentColor = colors.onSurface) {
            Column(Modifier.safeDrawingPadding().padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    FileChipGlyph(link.chipStyle.iconKind, link.chipStyle.color(dark), Modifier.size(16.dp))
                    Text(
                        link.fileName,
                        Modifier.weight(1f),
                        style = MaterialTheme.typography.titleMedium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    link.lineRange?.let { range ->
                        Surface(
                            shape = RoundedCornerShape(6.dp),
                            color = colors.primaryContainer,
                        ) {
                            Text(
                                range.label,
                                Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                                style = MaterialTheme.typography.labelSmall.copy(
                                    fontFamily = mono,
                                    fontFeatureSettings = "tnum",
                                ),
                                color = colors.onPrimaryContainer,
                            )
                        }
                    }
                    TextButton(close, colors = neutralTextColors()) { Text("关闭") }
                }
                Row(
                    Modifier.fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(colors.surfaceContainerLow)
                        .border(1.dp, colors.outlineVariant, RoundedCornerShape(10.dp))
                        .padding(horizontal = 10.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    SelectionContainer(Modifier.weight(1f)) {
                        Text(
                            displayPath,
                            style = MaterialTheme.typography.labelSmall.copy(fontFamily = mono),
                            color = colors.onSurfaceVariant,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    TextButton(
                        onClick = copyPath,
                        contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                        colors = neutralTextColors(),
                    ) {
                        Text(if (copiedPath) "已复制" else "复制路径", style = MaterialTheme.typography.labelSmall)
                    }
                }

                Box(Modifier.fillMaxWidth().weight(1f), contentAlignment = Alignment.Center) {
                    when (val current = state) {
                        MessageFilePreviewState.Loading -> Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            CircularProgressIndicator(Modifier.size(28.dp), strokeWidth = 2.5.dp)
                            Text("正在读取文件…", style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
                        }
                        is MessageFilePreviewState.Failed -> {
                            Surface(
                                Modifier.fillMaxWidth().padding(horizontal = 4.dp),
                                shape = RoundedCornerShape(14.dp),
                                color = colors.errorContainer,
                                border = BorderStroke(1.dp, colors.error.copy(alpha = 0.45f)),
                            ) {
                                Column(
                                    Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
                                    verticalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Text(
                                        current.reason,
                                        style = MaterialTheme.typography.bodyMedium,
                                        color = colors.onErrorContainer,
                                    )
                                    SelectionContainer {
                                        Text(
                                            displayPath,
                                            style = MaterialTheme.typography.labelSmall.copy(fontFamily = mono),
                                            color = colors.onErrorContainer.copy(alpha = 0.85f),
                                        )
                                    }
                                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                        Button(onClick = copyPath, colors = inverseButtonColors()) {
                                            Text(if (copiedPath) "已复制路径" else "复制路径")
                                        }
                                        OutlinedButton(
                                            onClick = { attempt++ },
                                            colors = neutralOutlineColors(),
                                        ) {
                                            Text("重试")
                                        }
                                    }
                                }
                            }
                        }
                        is MessageFilePreviewState.Ready -> ReadyFilePreviewBody(
                            state = current,
                            lineRange = link.lineRange,
                            dark = dark,
                            mono = mono,
                        )
                    }
                }

                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TextButton(onClick = copyPath, colors = neutralTextColors()) {
                        Text(if (copiedPath) "已复制路径" else "复制路径")
                    }
                    val current = state
                    if (current is MessageFilePreviewState.Ready && current.artifactId != null) {
                        TextButton(
                            onClick = {
                                saveArtifact(
                                    json(
                                        "id" to current.artifactId,
                                        "name" to current.name,
                                        "mimeType" to current.mimeType,
                                    ),
                                )
                            },
                            colors = neutralTextColors(),
                        ) { Text("保存文件") }
                    }
                }
            }
        }
    }
}

@Composable
private fun ReadyFilePreviewBody(
    state: MessageFilePreviewState.Ready,
    lineRange: LineRange?,
    dark: Boolean,
    mono: androidx.compose.ui.text.font.FontFamily,
) {
    val colors = MaterialTheme.colorScheme
    if (state.image != null) {
        var zoom by remember(state.name) { mutableFloatStateOf(1f) }
        var offset by remember(state.name) { mutableStateOf(Offset.Zero) }
        BoxWithConstraints(Modifier.fillMaxSize().clipToBounds(), contentAlignment = Alignment.Center) {
            val width = constraints.maxWidth
            val height = constraints.maxHeight
            val transform = rememberTransformableState { scale, pan, _ ->
                val nextZoom = (zoom * scale).coerceIn(1f, 8f)
                zoom = nextZoom
                val fit = minOf(width.toFloat() / state.image.width, height.toFloat() / state.image.height)
                val dx = (state.image.width * fit * nextZoom - width).coerceAtLeast(0f) / 2
                val dy = (state.image.height * fit * nextZoom - height).coerceAtLeast(0f) / 2
                offset = Offset((offset.x + pan.x).coerceIn(-dx, dx), (offset.y + pan.y).coerceIn(-dy, dy))
            }
            Image(
                bitmap = state.image,
                contentDescription = state.name,
                modifier = Modifier.fillMaxSize()
                    .pointerInput(state.name) {
                        detectTapGestures(onDoubleTap = {
                            if (zoom > 1.05f) {
                                zoom = 1f
                                offset = Offset.Zero
                            } else {
                                zoom = 2.5f
                                offset = Offset.Zero
                            }
                        })
                    }
                    .transformable(transform)
                    .graphicsLayer {
                        scaleX = zoom
                        scaleY = zoom
                        translationX = offset.x
                        translationY = offset.y
                    },
            )
        }
        return
    }

    val text = state.textContent
    if (text == null) {
        Column(
            Modifier.padding(24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(state.name, style = MaterialTheme.typography.titleMedium)
            Text(
                listOf(formatAttachmentSize(state.bytes.size.toLong()), state.mimeType)
                    .filter(String::isNotBlank)
                    .joinToString(" · "),
                style = MaterialTheme.typography.labelSmall.copy(fontFamily = mono),
                color = colors.onSurfaceVariant,
            )
            Text(
                "暂不支持直接预览此文件，可保存后查看或复制路径。",
                style = MaterialTheme.typography.bodySmall,
                color = colors.onSurfaceVariant,
                textAlign = TextAlign.Center,
            )
        }
        return
    }

    val isMarkdown = state.mimeType.substringBefore(';').equals("text/markdown", ignoreCase = true) ||
        state.name.endsWith(".md", ignoreCase = true) ||
        state.name.endsWith(".markdown", ignoreCase = true)
    var showRendered by remember(state.name, lineRange) { mutableStateOf(isMarkdown && lineRange == null) }

    Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (isMarkdown) {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                FilterChip(
                    selected = showRendered,
                    onClick = { showRendered = true },
                    label = { Text("预览") },
                )
                FilterChip(
                    selected = !showRendered,
                    onClick = { showRendered = false },
                    label = { Text("源码") },
                )
            }
        }
        if (showRendered) {
            SelectionContainer(Modifier.fillMaxWidth().weight(1f)) {
                Column(Modifier.verticalScroll(rememberScrollState()).padding(4.dp)) {
                    MessageText(text, onCanvas = true)
                }
            }
        } else {
            val syntax = remember(dark) { syntaxPalette(dark) }
            val language = remember(state.name) { languageForFileName(state.name) }
            val highlightedLines = remember(text, language, dark) {
                highlightCodeLines(text, language, dark)
            }
            val listState = rememberLazyListState()
            val gutterWidth = remember(highlightedLines.size) {
                (highlightedLines.size.toString().length.coerceAtLeast(2) * 9 + 12).dp
            }
            LaunchedEffect(highlightedLines, lineRange) {
                if (lineRange != null) {
                    val target = (lineRange.start - 3).coerceIn(0, (highlightedLines.size - 1).coerceAtLeast(0))
                    listState.scrollToItem(target)
                }
            }
            Surface(
                Modifier.fillMaxWidth().weight(1f),
                shape = RoundedCornerShape(10.dp),
                color = syntax.background,
                border = BorderStroke(1.dp, colors.outlineVariant),
            ) {
                SelectionContainer {
                    LazyColumn(
                        state = listState,
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(vertical = 8.dp),
                    ) {
                        itemsIndexed(highlightedLines) { index, line ->
                            val lineNumber = index + 1
                            val highlighted = lineRange != null && lineNumber in lineRange.start..lineRange.end
                            val rowBg = if (highlighted) {
                                colors.primary.copy(alpha = if (dark) 0.16f else 0.12f)
                            } else {
                                Color.Transparent
                            }
                            Row(
                                Modifier.fillMaxWidth().height(IntrinsicSize.Min).background(rowBg),
                                verticalAlignment = Alignment.Top,
                            ) {
                                Box(
                                    Modifier.width(3.dp).fillMaxHeight()
                                        .background(if (highlighted) colors.primary else Color.Transparent),
                                )
                                Text(
                                    text = lineNumber.toString(),
                                    modifier = Modifier.width(gutterWidth).padding(end = 10.dp, top = 1.dp, bottom = 1.dp),
                                    style = MaterialTheme.typography.bodySmall.copy(
                                        fontFamily = mono,
                                        fontFeatureSettings = "tnum",
                                        fontSize = 11.sp,
                                        lineHeight = 19.sp,
                                    ),
                                    color = if (highlighted) colors.primary else colors.onSurfaceVariant.copy(alpha = 0.65f),
                                    textAlign = TextAlign.End,
                                    maxLines = 1,
                                    softWrap = false,
                                )
                                Text(
                                    text = line,
                                    modifier = Modifier.weight(1f).padding(end = 12.dp, top = 1.dp, bottom = 1.dp),
                                    style = MaterialTheme.typography.bodySmall.copy(
                                        fontFamily = mono,
                                        fontFeatureSettings = "tnum",
                                        fontSize = 12.sp,
                                        lineHeight = 19.sp,
                                    ),
                                    color = syntax.plain,
                                    softWrap = true,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}
