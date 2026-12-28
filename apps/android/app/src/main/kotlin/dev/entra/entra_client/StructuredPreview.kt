package dev.entra.entra_client

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.util.Locale
import kotlinx.coroutines.delay
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener

internal enum class PreviewKind {
    IMAGE, SVG, AUDIO, VIDEO, MARKDOWN, DIFF, JSON, CSV, TSV, CODE, TEXT, BINARY,
}

private val videoExtensions = setOf("mp4", "m4v", "webm", "mov", "ogv", "mkv", "avi")
private val audioExtensions = setOf("mp3", "wav", "m4a", "aac", "ogg", "oga", "opus", "flac", "weba", "wma")
private val textExtensions = setOf("txt", "log", "out", "err", "rst", "org", "rtf")

internal fun classifyPreviewKind(fileName: String, mimeType: String?): PreviewKind {
    val mime = mimeType?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT).orEmpty()
    val base = fileName.substringAfterLast('/').substringAfterLast('\\').lowercase(Locale.ROOT)
    val ext = base.substringAfterLast('.', missingDelimiterValue = "")

    if (mime == "image/svg+xml" || ext == "svg") return PreviewKind.SVG
    if (mime in previewImageMimes || ext in setOf("png", "jpg", "jpeg", "webp", "gif", "avif", "bmp")) return PreviewKind.IMAGE
    if (mime.startsWith("video/") || ext in videoExtensions) return PreviewKind.VIDEO
    if (mime.startsWith("audio/") || ext in audioExtensions) return PreviewKind.AUDIO
    if (mime == "text/markdown" || ext in setOf("md", "mdx", "markdown")) return PreviewKind.MARKDOWN
    if (mime == "text/x-diff" || mime == "text/x-patch" || ext in setOf("diff", "patch")) return PreviewKind.DIFF
    if (mime == "application/json" || mime == "application/x-ndjson" || mime.endsWith("+json") ||
        ext in setOf("json", "jsonc", "json5", "jsonl", "ndjson")
    ) return PreviewKind.JSON
    if (mime == "text/csv" || ext == "csv") return PreviewKind.CSV
    if (mime == "text/tab-separated-values" || ext == "tsv") return PreviewKind.TSV
    if (mime == "application/pdf" || ext == "pdf") return PreviewKind.BINARY
    if (languageForFileName(base) != null) return PreviewKind.CODE
    if (mime.startsWith("text/") || mime == "application/xml" || mime == "application/javascript" ||
        mime.endsWith("+xml") || ext in textExtensions
    ) return PreviewKind.TEXT
    return PreviewKind.BINARY
}

internal data class JsonPreviewResult(
    val formatted: String?,
    val summary: String?,
    val fallbackNote: String? = null,
)

internal fun formatJsonPreview(raw: String, maxInputChars: Int = 200_000): JsonPreviewResult {
    if (raw.isBlank()) return JsonPreviewResult(null, null, "JSON 内容为空")
    if (raw.length > maxInputChars) {
        return JsonPreviewResult(null, null, "文件较大，已跳过格式化，可直接查看源码。")
    }
    val trimmed = raw.trim()
    val single = runCatching {
        val tokener = JSONTokener(trimmed)
        val value = tokener.nextValue()
        // Reject trailing content (e.g. NDJSON lines) so multi-document streams fall through to NDJSON formatting.
        if (tokener.nextClean() != '\u0000') return@runCatching null
        when (value) {
            is JSONObject -> JsonPreviewResult(value.toString(2), "对象 · ${value.length()} 个键")
            is JSONArray -> JsonPreviewResult(value.toString(2), "数组 · ${value.length()} 项")
            else -> null
        }
    }.getOrNull()
    if (single != null) return single

    val nonBlankLines = trimmed.lines().filter(String::isNotBlank)
    if (nonBlankLines.size >= 2) {
        val formattedLines = ArrayList<String>(nonBlankLines.size)
        var ok = true
        for (line in nonBlankLines) {
            val parsed = runCatching {
                val tokener = JSONTokener(line.trim())
                val value = tokener.nextValue()
                if (tokener.nextClean() != '\u0000') return@runCatching null
                when (value) {
                    is JSONObject -> value.toString(2)
                    is JSONArray -> value.toString(2)
                    else -> null
                }
            }.getOrNull()
            if (parsed == null) {
                ok = false
                break
            }
            formattedLines.add(parsed)
        }
        if (ok) {
            return JsonPreviewResult(
                formatted = formattedLines.joinToString("\n\n"),
                summary = "NDJSON · ${nonBlankLines.size} 行",
            )
        }
    }
    return JsonPreviewResult(null, null, "无法按标准 JSON 格式化，已切换为源码视图。")
}

internal data class DelimitedTableResult(
    val rows: List<List<String>>,
    val totalRows: Int,
    val totalCols: Int,
    val truncatedRows: Boolean,
    val truncatedCols: Boolean,
)

internal fun parseDelimitedTable(
    raw: String,
    delimiter: Char,
    maxRows: Int = 500,
    maxCols: Int = 50,
): DelimitedTableResult {
    val normalized = raw.replace("\r\n", "\n").replace('\r', '\n')
    if (normalized.isEmpty()) return DelimitedTableResult(emptyList(), 0, 0, false, false)

    val rows = mutableListOf<List<String>>()
    var totalRows = 0
    var totalCols = 0
    var truncatedRows = false
    var truncatedCols = false

    val currentRow = mutableListOf<String>()
    val cell = StringBuilder()
    var inQuotes = false
    var rowColCount = 0
    var i = 0
    val len = normalized.length

    fun finishCell() {
        rowColCount++
        if (rows.size < maxRows && currentRow.size < maxCols) {
            currentRow.add(cell.toString())
        } else if (rowColCount > maxCols) {
            truncatedCols = true
        }
        cell.setLength(0)
    }

    fun finishRow() {
        val isTrailingEmpty = rowColCount == 1 && currentRow.firstOrNull().isNullOrEmpty() && i >= len
        if (isTrailingEmpty) {
            currentRow.clear()
            rowColCount = 0
            return
        }
        totalRows++
        if (rowColCount > totalCols) totalCols = rowColCount
        if (rowColCount > maxCols) truncatedCols = true
        if (rows.size < maxRows) {
            rows.add(currentRow.toList())
        } else {
            truncatedRows = true
        }
        currentRow.clear()
        rowColCount = 0
    }

    while (i < len) {
        val ch = normalized[i]
        if (inQuotes) {
            if (ch == '"') {
                if (i + 1 < len && normalized[i + 1] == '"') {
                    cell.append('"')
                    i += 2
                } else {
                    inQuotes = false
                    i++
                }
            } else {
                cell.append(ch)
                i++
            }
        } else {
            when (ch) {
                '"' -> {
                    if (cell.isEmpty()) inQuotes = true else cell.append(ch)
                    i++
                }
                delimiter -> {
                    finishCell()
                    i++
                }
                '\n' -> {
                    finishCell()
                    finishRow()
                    i++
                }
                else -> {
                    cell.append(ch)
                    i++
                }
            }
        }
    }
    if (cell.isNotEmpty() || currentRow.isNotEmpty() || rowColCount > 0) {
        finishCell()
        finishRow()
    }

    return DelimitedTableResult(rows, totalRows, totalCols, truncatedRows, truncatedCols)
}

internal enum class DiffLineKind { ADD, DELETE, HUNK, HEADER, CONTEXT }

internal fun classifyDiffLine(line: String): DiffLineKind = when {
    line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git") ||
        line.startsWith("index ") || line.startsWith("new file mode") || line.startsWith("deleted file mode") -> DiffLineKind.HEADER
    line.startsWith("@@") -> DiffLineKind.HUNK
    line.startsWith("+") -> DiffLineKind.ADD
    line.startsWith("-") -> DiffLineKind.DELETE
    else -> DiffLineKind.CONTEXT
}

@Composable
internal fun StructuredTextPreviewBody(
    name: String,
    mimeType: String,
    text: String,
    lineRange: LineRange?,
    dark: Boolean,
    mono: FontFamily,
    onFileLink: ((ParsedFileLink) -> Unit)? = null,
    onWebLink: ((String) -> Unit)? = null,
    onCopied: () -> Unit = {},
) {
    val colors = MaterialTheme.colorScheme
    val kind = remember(name, mimeType) { classifyPreviewKind(name, mimeType) }
    val jsonResult = remember(text, kind) {
        if (kind == PreviewKind.JSON) formatJsonPreview(text) else null
    }
    val initialMode = remember(name, kind, lineRange, jsonResult) {
        when (kind) {
            PreviewKind.MARKDOWN -> if (lineRange == null) "rendered" else "source"
            PreviewKind.JSON -> if (lineRange == null && jsonResult?.formatted != null) "formatted" else "source"
            PreviewKind.CSV, PreviewKind.TSV -> if (lineRange == null) "table" else "source"
            PreviewKind.SVG -> if (lineRange == null) "svg" else "source"
            else -> "source"
        }
    }
    var mode by remember(name, kind, lineRange) { mutableStateOf(initialMode) }
    var softWrap by remember(name) { mutableStateOf(true) }
    var copied by remember { mutableStateOf(false) }
    @Suppress("DEPRECATION") val clipboard = LocalClipboardManager.current
    LaunchedEffect(copied) {
        if (copied) {
            delay(1500)
            copied = false
        }
    }
    val copySourceText = if (kind == PreviewKind.JSON && mode == "formatted" && jsonResult?.formatted != null) {
        jsonResult.formatted
    } else text

    Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            when (kind) {
                PreviewKind.MARKDOWN -> {
                    FilterChip(selected = mode == "rendered", onClick = { mode = "rendered" }, label = { Text("渲染") })
                    FilterChip(selected = mode == "source", onClick = { mode = "source" }, label = { Text("源码") })
                }
                PreviewKind.JSON -> {
                    FilterChip(
                        selected = mode == "formatted",
                        onClick = { mode = "formatted" },
                        enabled = jsonResult?.formatted != null,
                        label = { Text("格式化") },
                    )
                    FilterChip(selected = mode == "source", onClick = { mode = "source" }, label = { Text("源码") })
                }
                PreviewKind.CSV, PreviewKind.TSV -> {
                    FilterChip(selected = mode == "table", onClick = { mode = "table" }, label = { Text("表格") })
                    FilterChip(selected = mode == "source", onClick = { mode = "source" }, label = { Text("源码") })
                }
                PreviewKind.SVG -> {
                    FilterChip(selected = mode == "svg", onClick = { mode = "svg" }, label = { Text("安全预览") })
                    FilterChip(selected = mode == "source", onClick = { mode = "source" }, label = { Text("源码") })
                }
                else -> {
                    val label = if (kind == PreviewKind.DIFF) "Diff" else languageForFileName(name)?.uppercase(Locale.ROOT) ?: "文本"
                    Text(
                        label,
                        style = MaterialTheme.typography.labelSmall.copy(fontFamily = mono),
                        color = colors.onSurfaceVariant,
                    )
                }
            }
            Spacer(Modifier.weight(1f))
            if (mode == "source" || mode == "formatted") {
                TextButton(
                    onClick = { softWrap = !softWrap },
                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                    colors = neutralTextColors(),
                ) {
                    Text(if (softWrap) "横向滚动" else "自动换行", style = MaterialTheme.typography.labelSmall)
                }
            }
            TextButton(
                onClick = {
                    clipboard.setText(AnnotatedString(copySourceText))
                    copied = true
                    onCopied()
                },
                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                colors = neutralTextColors(),
            ) {
                Text(if (copied) "已复制" else "复制", style = MaterialTheme.typography.labelSmall)
            }
        }

        if (kind == PreviewKind.JSON) {
            val info = jsonResult?.summary ?: jsonResult?.fallbackNote
            if (info != null) {
                Text(
                    info,
                    style = MaterialTheme.typography.labelSmall.copy(fontFamily = mono),
                    color = colors.onSurfaceVariant,
                )
            }
        }

        Box(Modifier.fillMaxWidth().weight(1f)) {
            when {
                kind == PreviewKind.MARKDOWN && mode == "rendered" -> {
                    SelectionContainer(Modifier.fillMaxSize()) {
                        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(4.dp)) {
                            MessageText(text, onCanvas = true, onFileLink = onFileLink, onWebLink = onWebLink)
                        }
                    }
                }
                kind == PreviewKind.SVG && mode == "svg" -> {
                    SafeSvgPreviewBody(svgSource = text, dark = dark, zoomKey = name, modifier = Modifier.fillMaxSize())
                }
                (kind == PreviewKind.CSV || kind == PreviewKind.TSV) && mode == "table" -> {
                    val delimiter = if (kind == PreviewKind.TSV) '\t' else ','
                    DelimitedTablePreview(raw = text, delimiter = delimiter, dark = dark, mono = mono)
                }
                kind == PreviewKind.DIFF -> {
                    DiffLinesPreview(text = text, lineRange = lineRange, dark = dark, mono = mono, softWrap = softWrap)
                }
                else -> {
                    val displayText = if (kind == PreviewKind.JSON && mode == "formatted" && jsonResult?.formatted != null) {
                        jsonResult.formatted
                    } else text
                    val language = when (kind) {
                        PreviewKind.SVG -> "xml"
                        PreviewKind.JSON -> "json"
                        PreviewKind.MARKDOWN -> "markdown"
                        else -> languageForFileName(name)
                    }
                    CodeLinesPreview(
                        text = displayText,
                        language = language,
                        lineRange = if (kind == PreviewKind.JSON && mode == "formatted") null else lineRange,
                        dark = dark,
                        mono = mono,
                        softWrap = softWrap,
                    )
                }
            }
        }
    }
}

@Composable
private fun CodeLinesPreview(
    text: String,
    language: String?,
    lineRange: LineRange?,
    dark: Boolean,
    mono: FontFamily,
    softWrap: Boolean,
) {
    val colors = MaterialTheme.colorScheme
    val syntax = remember(dark) { syntaxPalette(dark) }
    val highlightedLines = remember(text, language, dark) { highlightCodeLines(text, language, dark) }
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
    val hScroll = rememberScrollState()
    Surface(
        Modifier.fillMaxSize(),
        shape = RoundedCornerShape(10.dp),
        color = syntax.background,
        border = BorderStroke(1.dp, colors.outlineVariant),
    ) {
        SelectionContainer {
            val listModifier = if (softWrap) Modifier.fillMaxSize() else Modifier.fillMaxSize().horizontalScroll(hScroll)
            LazyColumn(
                state = listState,
                modifier = listModifier,
                contentPadding = PaddingValues(vertical = 8.dp),
            ) {
                itemsIndexed(highlightedLines) { index, line ->
                    val lineNumber = index + 1
                    val highlighted = lineRange != null && lineNumber in lineRange.start..lineRange.end
                    val rowBg = if (highlighted) {
                        colors.primary.copy(alpha = if (dark) 0.16f else 0.12f)
                    } else Color.Transparent
                    Row(
                        Modifier.then(if (softWrap) Modifier.fillMaxWidth() else Modifier.widthIn(min = 360.dp))
                            .height(IntrinsicSize.Min)
                            .background(rowBg),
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
                            modifier = (if (softWrap) Modifier.weight(1f) else Modifier)
                                .padding(end = 12.dp, top = 1.dp, bottom = 1.dp),
                            style = MaterialTheme.typography.bodySmall.copy(
                                fontFamily = mono,
                                fontFeatureSettings = "tnum",
                                fontSize = 12.sp,
                                lineHeight = 19.sp,
                            ),
                            color = syntax.plain,
                            softWrap = softWrap,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun DiffLinesPreview(
    text: String,
    lineRange: LineRange?,
    dark: Boolean,
    mono: FontFamily,
    softWrap: Boolean,
) {
    val colors = MaterialTheme.colorScheme
    val syntax = remember(dark) { syntaxPalette(dark) }
    val lines = remember(text) { text.split('\n') }
    val listState = rememberLazyListState()
    val gutterWidth = remember(lines.size) {
        (lines.size.toString().length.coerceAtLeast(2) * 9 + 12).dp
    }
    LaunchedEffect(lines, lineRange) {
        if (lineRange != null) {
            val target = (lineRange.start - 3).coerceIn(0, (lines.size - 1).coerceAtLeast(0))
            listState.scrollToItem(target)
        }
    }
    val hScroll = rememberScrollState()
    Surface(
        Modifier.fillMaxSize(),
        shape = RoundedCornerShape(10.dp),
        color = syntax.background,
        border = BorderStroke(1.dp, colors.outlineVariant),
    ) {
        SelectionContainer {
            val listModifier = if (softWrap) Modifier.fillMaxSize() else Modifier.fillMaxSize().horizontalScroll(hScroll)
            LazyColumn(
                state = listState,
                modifier = listModifier,
                contentPadding = PaddingValues(vertical = 8.dp),
            ) {
                itemsIndexed(lines) { index, line ->
                    val lineNumber = index + 1
                    val kind = classifyDiffLine(line)
                    val anchored = lineRange != null && lineNumber in lineRange.start..lineRange.end
                    val bg = when {
                        anchored -> colors.primary.copy(alpha = if (dark) 0.22f else 0.16f)
                        kind == DiffLineKind.ADD -> syntax.addition.copy(alpha = if (dark) 0.13f else 0.10f)
                        kind == DiffLineKind.DELETE -> syntax.deletion.copy(alpha = if (dark) 0.13f else 0.10f)
                        kind == DiffLineKind.HUNK -> colors.primary.copy(alpha = if (dark) 0.12f else 0.08f)
                        else -> Color.Transparent
                    }
                    val fg = when (kind) {
                        DiffLineKind.ADD -> syntax.addition
                        DiffLineKind.DELETE -> syntax.deletion
                        DiffLineKind.HUNK -> syntax.function
                        DiffLineKind.HEADER -> colors.onSurfaceVariant
                        DiffLineKind.CONTEXT -> syntax.plain
                    }
                    val markerColor = when {
                        anchored -> colors.primary
                        kind == DiffLineKind.ADD -> syntax.addition
                        kind == DiffLineKind.DELETE -> syntax.deletion
                        else -> Color.Transparent
                    }
                    Row(
                        Modifier.then(if (softWrap) Modifier.fillMaxWidth() else Modifier.widthIn(min = 360.dp))
                            .height(IntrinsicSize.Min)
                            .background(bg),
                        verticalAlignment = Alignment.Top,
                    ) {
                        Box(Modifier.width(3.dp).fillMaxHeight().background(markerColor))
                        Text(
                            text = lineNumber.toString(),
                            modifier = Modifier.width(gutterWidth).padding(end = 10.dp, top = 1.dp, bottom = 1.dp),
                            style = MaterialTheme.typography.bodySmall.copy(
                                fontFamily = mono,
                                fontFeatureSettings = "tnum",
                                fontSize = 11.sp,
                                lineHeight = 19.sp,
                            ),
                            color = if (anchored) colors.primary else colors.onSurfaceVariant.copy(alpha = 0.65f),
                            textAlign = TextAlign.End,
                            maxLines = 1,
                            softWrap = false,
                        )
                        Text(
                            text = line,
                            modifier = (if (softWrap) Modifier.weight(1f) else Modifier)
                                .padding(end = 12.dp, top = 1.dp, bottom = 1.dp),
                            style = MaterialTheme.typography.bodySmall.copy(
                                fontFamily = mono,
                                fontFeatureSettings = "tnum",
                                fontSize = 12.sp,
                                lineHeight = 19.sp,
                                fontWeight = if (kind == DiffLineKind.HEADER || kind == DiffLineKind.HUNK) FontWeight.Medium else FontWeight.Normal,
                            ),
                            color = fg,
                            softWrap = softWrap,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun DelimitedTablePreview(
    raw: String,
    delimiter: Char,
    dark: Boolean,
    mono: FontFamily,
) {
    val colors = MaterialTheme.colorScheme
    val table = remember(raw, delimiter) { parseDelimitedTable(raw, delimiter) }
    if (table.rows.isEmpty()) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            Text("表格内容为空", style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
        }
        return
    }
    val header = table.rows.first()
    val dataRows = table.rows.drop(1)
    val colCount = table.rows.maxOf { it.size }.coerceAtLeast(1)
    val hScroll = rememberScrollState()

    Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (table.truncatedRows || table.truncatedCols) {
            Surface(
                Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(10.dp),
                color = if (dark) Color(0xFF33260F) else Color(0xFFFFF5E0),
                border = BorderStroke(1.dp, colors.tertiary.copy(alpha = 0.45f)),
            ) {
                Text(
                    "表格已截断显示（共 ${table.totalRows} 行 × ${table.totalCols} 列，最多展示 500 行 × 50 列）。",
                    Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.tertiary,
                )
            }
        }
        Surface(
            Modifier.fillMaxWidth().weight(1f),
            shape = RoundedCornerShape(10.dp),
            color = colors.surfaceContainerLow,
            border = BorderStroke(1.dp, colors.outlineVariant),
        ) {
            SelectionContainer {
                Column(Modifier.fillMaxSize().horizontalScroll(hScroll)) {
                    Row(Modifier.background(colors.surfaceContainerHigh)) {
                        Text(
                            "#",
                            Modifier.width(44.dp).padding(horizontal = 8.dp, vertical = 8.dp),
                            style = MaterialTheme.typography.labelSmall.copy(fontFamily = mono, fontFeatureSettings = "tnum"),
                            color = colors.onSurfaceVariant,
                            textAlign = TextAlign.End,
                        )
                        for (col in 0 until colCount) {
                            Text(
                                header.getOrElse(col) { "" },
                                Modifier.widthIn(min = 100.dp, max = 220.dp).padding(horizontal = 10.dp, vertical = 8.dp),
                                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                color = colors.onSurface,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                    HorizontalDivider(color = colors.outlineVariant)
                    LazyColumn(Modifier.fillMaxHeight()) {
                        itemsIndexed(dataRows) { idx, row ->
                            if (idx > 0) HorizontalDivider(color = colors.outlineVariant.copy(alpha = 0.6f))
                            Row(
                                Modifier.background(
                                    if (idx % 2 == 1) colors.surfaceContainer.copy(alpha = 0.45f) else Color.Transparent,
                                ),
                            ) {
                                Text(
                                    (idx + 1).toString(),
                                    Modifier.width(44.dp).padding(horizontal = 8.dp, vertical = 7.dp),
                                    style = MaterialTheme.typography.labelSmall.copy(fontFamily = mono, fontFeatureSettings = "tnum"),
                                    color = colors.onSurfaceVariant.copy(alpha = 0.7f),
                                    textAlign = TextAlign.End,
                                )
                                for (col in 0 until colCount) {
                                    Text(
                                        row.getOrElse(col) { "" },
                                        Modifier.widthIn(min = 100.dp, max = 220.dp).padding(horizontal = 10.dp, vertical = 7.dp),
                                        style = MaterialTheme.typography.bodySmall.copy(
                                            fontFamily = mono,
                                            fontFeatureSettings = "tnum",
                                        ),
                                        color = colors.onSurface,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
