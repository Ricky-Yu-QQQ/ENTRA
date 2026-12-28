package dev.entra.entra_client

import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.*
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.em
import java.io.ByteArrayOutputStream
import java.util.Locale
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.commonmark.ext.gfm.strikethrough.Strikethrough
import org.commonmark.ext.gfm.strikethrough.StrikethroughExtension
import org.commonmark.ext.gfm.tables.*
import org.commonmark.node.*
import org.commonmark.parser.Parser

internal const val INLINE_CODE_TAG = "inline_code"
internal const val FILE_LINK_TAG = "file_link"

internal data class MarkdownPalette(
    val body: Color,
    val strong: Color,
    val codeText: Color,
    val strongCodeText: Color,
    val codeBg: Color,
    val codeBorder: Color,
    val link: Color,
    val fileLink: Color,
    val fileRef: Color,
)

internal fun markdownPalette(dark: Boolean, onCanvas: Boolean = false): MarkdownPalette = if (dark) {
    MarkdownPalette(
        body = Color(0xFFDDDDE1),
        strong = Color(0xFFFFFFFF),
        codeText = Color(0xFFA6B5C9),
        strongCodeText = Color(0xFFFFFFFF),
        codeBg = if (onCanvas) Color(0xFF1D1F24) else Color(0xFF25262B),
        codeBorder = Color.White.copy(alpha = 0.07f),
        link = Color(0xFF92C4FF),
        fileLink = Color(0xFF8AB4F8),
        fileRef = Color(0xFF9DA7B8),
    )
} else {
    MarkdownPalette(
        body = Color(0xFF242428),
        strong = Color(0xFF111112),
        codeText = Color(0xFF3B4C63),
        strongCodeText = Color(0xFF0E1116),
        codeBg = if (onCanvas) Color(0xFFEEF1F6) else Color(0xFFE6EBF2),
        codeBorder = Color.Black.copy(alpha = 0.07f),
        link = Color(0xFF165CAA),
        fileLink = Color(0xFF1A64B8),
        fileRef = Color(0xFF525C6C),
    )
}

internal enum class FileChipIconKind {
    IMAGE, VIDEO, AUDIO, DATA, MARKDOWN, PDF, CODE, DOCUMENT,
}

internal data class FileChipStyle(
    val id: String,
    val iconKind: FileChipIconKind,
    val darkColor: Color,
    val lightColor: Color,
) {
    fun color(dark: Boolean): Color = if (dark) darkColor else lightColor
}

private val imageChipStyle = FileChipStyle("image", FileChipIconKind.IMAGE, Color(0xFFC084FC), Color(0xFF7C3AED))
private val videoChipStyle = FileChipStyle("video", FileChipIconKind.VIDEO, Color(0xFF60A5FA), Color(0xFF2563EB))
private val audioChipStyle = FileChipStyle("audio", FileChipIconKind.AUDIO, Color(0xFF22D3EE), Color(0xFF0891B2))
private val dataChipStyle = FileChipStyle("data", FileChipIconKind.DATA, Color(0xFFFBBF24), Color(0xFFB45309))
private val markdownChipStyle = FileChipStyle("markdown", FileChipIconKind.MARKDOWN, Color(0xFF8AB4F8), Color(0xFF1A64B8))
private val pdfChipStyle = FileChipStyle("pdf", FileChipIconKind.PDF, Color(0xFFF87171), Color(0xFFDC2626))
private val codeTsChipStyle = FileChipStyle("code_ts", FileChipIconKind.CODE, Color(0xFF60A5FA), Color(0xFF2563EB))
private val codeJsChipStyle = FileChipStyle("code_js", FileChipIconKind.CODE, Color(0xFFFACC15), Color(0xFFA16207))
private val codePyChipStyle = FileChipStyle("code_py", FileChipIconKind.CODE, Color(0xFF7DD3C8), Color(0xFF0E7490))
private val codeKtChipStyle = FileChipStyle("code_kt", FileChipIconKind.CODE, Color(0xFFC792EA), Color(0xFF7C3AED))
private val codeRsChipStyle = FileChipStyle("code_rs", FileChipIconKind.CODE, Color(0xFFF0B27A), Color(0xFFC2410C))
private val codeGoChipStyle = FileChipStyle("code_go", FileChipIconKind.CODE, Color(0xFF38BDF8), Color(0xFF0284C7))
private val codeJvmChipStyle = FileChipStyle("code_jvm", FileChipIconKind.CODE, Color(0xFFFB923C), Color(0xFFC2410C))
private val codeSwiftChipStyle = FileChipStyle("code_swift", FileChipIconKind.CODE, Color(0xFFFB7185), Color(0xFFE11D48))
private val codeCChipStyle = FileChipStyle("code_c", FileChipIconKind.CODE, Color(0xFF818CF8), Color(0xFF4F46E5))
private val codeShChipStyle = FileChipStyle("code_sh", FileChipIconKind.CODE, Color(0xFF8FD19E), Color(0xFF15803D))
private val codeStyleChipStyle = FileChipStyle("code_style", FileChipIconKind.CODE, Color(0xFFF472B6), Color(0xFFBE185D))
private val codeSqlChipStyle = FileChipStyle("code_sql", FileChipIconKind.CODE, Color(0xFF34D399), Color(0xFF047857))
private val codeOtherChipStyle = FileChipStyle("code_other", FileChipIconKind.CODE, Color(0xFFA5B4FC), Color(0xFF4338CA))
private val documentChipStyle = FileChipStyle("document", FileChipIconKind.DOCUMENT, Color(0xFF9CA3AF), Color(0xFF6B7280))

internal val allFileChipStyles: List<FileChipStyle> = listOf(
    imageChipStyle,
    videoChipStyle,
    audioChipStyle,
    dataChipStyle,
    markdownChipStyle,
    pdfChipStyle,
    codeTsChipStyle,
    codeJsChipStyle,
    codePyChipStyle,
    codeKtChipStyle,
    codeRsChipStyle,
    codeGoChipStyle,
    codeJvmChipStyle,
    codeSwiftChipStyle,
    codeCChipStyle,
    codeShChipStyle,
    codeStyleChipStyle,
    codeSqlChipStyle,
    codeOtherChipStyle,
    documentChipStyle,
)

internal fun classifyFileChip(fileName: String): FileChipStyle {
    val base = fileName.substringAfterLast('/').substringAfterLast('\\').lowercase(Locale.ROOT)
    when {
        base == "dockerfile" || base.startsWith("dockerfile.") -> return codeShChipStyle
        base == "makefile" || base == "gnumakefile" -> return codeShChipStyle
        base == ".env" || base.startsWith(".env.") -> return dataChipStyle
        base == "build.gradle" || base == "settings.gradle" -> return codeJvmChipStyle
        base == "build.gradle.kts" || base == "settings.gradle.kts" -> return codeKtChipStyle
    }
    val ext = base.substringAfterLast('.', missingDelimiterValue = "")
    return when (ext) {
        "png", "jpg", "jpeg", "gif", "webp", "avif", "svg", "bmp", "ico", "heic", "heif", "tif", "tiff" -> imageChipStyle
        "mp4", "webm", "mov", "ogv", "mkv", "avi", "m4v" -> videoChipStyle
        "mp3", "wav", "m4a", "aac", "ogg", "flac", "opus", "wma" -> audioChipStyle
        "json", "jsonc", "json5", "yaml", "yml", "toml", "csv", "tsv", "xml", "plist", "ini", "env" -> dataChipStyle
        "md", "mdx", "markdown", "txt", "rst", "doc", "docx", "rtf", "org" -> markdownChipStyle
        "pdf" -> pdfChipStyle
        "ts", "tsx", "mts", "cts" -> codeTsChipStyle
        "js", "jsx", "mjs", "cjs" -> codeJsChipStyle
        "py", "pyi", "pyw" -> codePyChipStyle
        "kt", "kts" -> codeKtChipStyle
        "rs" -> codeRsChipStyle
        "go" -> codeGoChipStyle
        "java", "groovy", "gradle" -> codeJvmChipStyle
        "swift" -> codeSwiftChipStyle
        "c", "h", "cpp", "cc", "cxx", "hpp", "hh", "hxx", "cs" -> codeCChipStyle
        "sh", "bash", "zsh", "fish", "ps1" -> codeShChipStyle
        "css", "scss", "sass", "less", "html", "htm" -> codeStyleChipStyle
        "sql", "graphql", "gql" -> codeSqlChipStyle
        "rb", "php", "dart", "lua", "zig", "diff", "patch", "vue", "svelte" -> codeOtherChipStyle
        else -> documentChipStyle
    }
}

internal data class LineRange(val start: Int, val end: Int) {
    val label: String get() = if (start == end) "L$start" else "L$start-L$end"
}

internal data class ParsedFileLink(
    val rawUrl: String,
    val strippedUrl: String,
    val path: String,
    val fileName: String,
    val lineRange: LineRange?,
    val previewable: Boolean,
    val chipStyle: FileChipStyle,
)

private val lineAnchorRegex = Regex("^L([1-9][0-9]*)(?:-L?([1-9][0-9]*))?$")
private val forbiddenEncodedSeparator = Regex("%2f|%5c", RegexOption.IGNORE_CASE)
private val bareHttpUrlRegex = Regex("https?://[^\\s<>\"]+", RegexOption.IGNORE_CASE)
private val trailingUrlPunctuation = setOf('.', ',', ';', ':', '!', '?', '\'', '"', '。', '，', '；', '：', '！', '？', '】', '》', '」', '』')

internal fun safeExternalHttpUrl(raw: String): String? {
    val trimmed = raw.trim()
    if (trimmed.isEmpty() || trimmed.length > 4096) return null
    if (trimmed.any { it.code < 0x20 || it.code == 0x7F || Character.isISOControl(it) }) return null
    val parsed = trimmed.toHttpUrlOrNull() ?: return null
    if (parsed.scheme != "http" && parsed.scheme != "https") return null
    if (parsed.username.isNotEmpty() || parsed.password.isNotEmpty()) return null
    if (parsed.host.isBlank()) return null
    return parsed.toString()
}

internal fun findBareHttpUrls(text: String): List<Pair<IntRange, String>> {
    if (!text.contains("://")) return emptyList()
    val results = mutableListOf<Pair<IntRange, String>>()
    for (match in bareHttpUrlRegex.findAll(text)) {
        var end = match.range.last + 1
        while (end > match.range.first) {
            val ch = text[end - 1]
            val candidate = text.substring(match.range.first, end)
            val unbalancedClose = when (ch) {
                ')' -> candidate.count { it == ')' } > candidate.count { it == '(' }
                ']' -> candidate.count { it == ']' } > candidate.count { it == '[' }
                '}' -> candidate.count { it == '}' } > candidate.count { it == '{' }
                else -> false
            }
            if (ch in trailingUrlPunctuation || unbalancedClose) {
                end--
            } else {
                break
            }
        }
        if (end <= match.range.first) continue
        val rawUrl = text.substring(match.range.first, end)
        val safeUrl = safeExternalHttpUrl(rawUrl) ?: continue
        results.add((match.range.first until end) to safeUrl)
    }
    return results
}

internal fun parseLineAnchor(fragment: String): LineRange? {
    val match = lineAnchorRegex.matchEntire(fragment) ?: return null
    val start = match.groupValues[1].toIntOrNull() ?: return null
    val endRaw = match.groupValues[2]
    val end = if (endRaw.isEmpty()) start else endRaw.toIntOrNull() ?: return null
    if (end < start) return null
    return LineRange(start, end)
}

internal fun percentDecodeUtf8(input: String): String? {
    val out = ByteArrayOutputStream(input.length)
    var i = 0
    while (i < input.length) {
        val c = input[i]
        if (c == '%') {
            if (i + 2 >= input.length) return null
            val hi = hexDigit(input[i + 1])
            val lo = hexDigit(input[i + 2])
            if (hi < 0 || lo < 0) return null
            out.write((hi shl 4) or lo)
            i += 3
        } else {
            val bytes = c.toString().toByteArray(Charsets.UTF_8)
            out.write(bytes)
            i++
        }
    }
    return runCatching {
        Charsets.UTF_8.newDecoder()
            .onMalformedInput(java.nio.charset.CodingErrorAction.REPORT)
            .onUnmappableCharacter(java.nio.charset.CodingErrorAction.REPORT)
            .decode(java.nio.ByteBuffer.wrap(out.toByteArray()))
            .toString()
    }.getOrNull()
}

private fun hexDigit(c: Char): Int = when (c) {
    in '0'..'9' -> c - '0'
    in 'a'..'f' -> c - 'a' + 10
    in 'A'..'F' -> c - 'A' + 10
    else -> -1
}

internal fun parseMessageFileLink(rawDestination: String): ParsedFileLink? {
    if (rawDestination.isEmpty() || rawDestination.length > 4096) return null
    if ('?' in rawDestination || '\\' in rawDestination) return null
    if (forbiddenEncodedSeparator.containsMatchIn(rawDestination)) return null
    if (rawDestination.any { it.code < 0x20 || it.code == 0x7F || Character.isISOControl(it) }) return null

    val hashIndex = rawDestination.indexOf('#')
    val base: String
    val lineRange: LineRange?
    if (hashIndex >= 0) {
        if (rawDestination.indexOf('#', hashIndex + 1) >= 0) return null
        val fragment = rawDestination.substring(hashIndex + 1)
        lineRange = parseLineAnchor(fragment) ?: return null
        base = rawDestination.substring(0, hashIndex)
    } else {
        base = rawDestination
        lineRange = null
    }

    val previewable: Boolean
    val encodedPath: String
    val relative: Boolean
    when {
        base.startsWith("file:///", ignoreCase = true) -> {
            if (base.startsWith("file:////", ignoreCase = true)) return null
            previewable = true
            relative = false
            encodedPath = base.substring(7)
        }
        base.startsWith("/") && !base.startsWith("//") -> {
            previewable = true
            relative = false
            encodedPath = base
        }
        base.startsWith("./") && !base.startsWith(".//") -> {
            previewable = false
            relative = true
            encodedPath = base
        }
        else -> return null
    }

    val decodedPath = percentDecodeUtf8(encodedPath) ?: return null
    if (decodedPath.isEmpty() || '\\' in decodedPath) return null
    if (decodedPath.any { it.code < 0x20 || it.code == 0x7F || Character.isISOControl(it) }) return null

    val segments = decodedPath.split('/')
    for ((idx, segment) in segments.withIndex()) {
        if (segment == "..") return null
        if (segment == "." && !(relative && idx == 0)) return null
    }
    val fileName = segments.lastOrNull().orEmpty()
    if (fileName.isEmpty()) return null

    return ParsedFileLink(
        rawUrl = rawDestination,
        strippedUrl = base,
        path = decodedPath,
        fileName = fileName,
        lineRange = lineRange,
        previewable = previewable,
        chipStyle = classifyFileChip(fileName),
    )
}

internal fun markdownHeadingScale(level: Int): Float = when (level) {
    1 -> 1.26f
    2 -> 1.15f
    3 -> 1.06f
    else -> 1.0f
}

private val chatParser = Parser.builder().extensions(listOf(
    StrikethroughExtension.create(), TablesExtension.create(),
)).build()

internal fun markdownBlocks(text: String, literal: Boolean = false): List<Node> =
    if (literal) listOf(Text(text)) else generateSequence(chatParser.parse(text).firstChild) { it.next }.toList()

internal data class MarkdownTableData(
    val headers: List<TableCell>,
    val rows: List<List<TableCell>>,
    val alignments: List<TableCell.Alignment?>,
)

internal fun extractMarkdownTable(block: TableBlock): MarkdownTableData {
    val headers = mutableListOf<TableCell>()
    val rows = mutableListOf<List<TableCell>>()
    val alignments = mutableListOf<TableCell.Alignment?>()
    for (section in generateSequence(block.firstChild) { it.next }) {
        for (row in generateSequence(section.firstChild) { it.next }) {
            if (row !is TableRow) continue
            val cells = generateSequence(row.firstChild) { it.next }.filterIsInstance<TableCell>().toList()
            if (section is TableHead && headers.isEmpty()) {
                headers.addAll(cells)
                cells.forEach { alignments.add(it.alignment) }
            } else {
                rows.add(cells)
            }
        }
    }
    return MarkdownTableData(headers, rows, alignments)
}

internal fun markdownText(
    block: Node,
    mono: FontFamily,
    codeBackground: Color = Color.Unspecified,
    linkColor: Color = Color.Unspecified,
    names: Regex? = null,
    memberColors: Map<String, Color> = emptyMap(),
    dark: Boolean = true,
    scaleHeading: Boolean = true,
    palette: MarkdownPalette = markdownPalette(dark = dark, onCanvas = false),
    highlightMentionsDark: Boolean = dark,
    onFileLink: ((ParsedFileLink) -> Unit)? = null,
    onWebLink: ((String) -> Unit)? = null,
): AnnotatedString = buildAnnotatedString {
    val effectiveLinkColor = if (linkColor != Color.Unspecified) linkColor else palette.link
    val webLinkStyles = TextLinkStyles(SpanStyle(color = effectiveLinkColor, textDecoration = TextDecoration.Underline))
    fun addMentionStyles(segment: String, offset: Int) {
        for (match in names?.findAll(segment).orEmpty()) {
            val start = offset + match.range.first
            val end = start + match.value.length
            val accent = memberColors.getValue(match.value)
            addStyle(SpanStyle(fontWeight = FontWeight.Medium, color = if (highlightMentionsDark) accent else Color.Unspecified), start, end)
            if (!highlightMentionsDark) addStringAnnotation("member", match.value, start, end)
        }
    }
    fun prose(value: String, inLink: Boolean) {
        val bareUrls = if (inLink) emptyList() else findBareHttpUrls(value)
        if (bareUrls.isEmpty()) {
            val offset = length
            append(value)
            addMentionStyles(value, offset)
            return
        }
        var cursor = 0
        for ((range, safeUrl) in bareUrls) {
            if (range.first > cursor) {
                val plain = value.substring(cursor, range.first)
                val offset = length
                append(plain)
                addMentionStyles(plain, offset)
            }
            val display = value.substring(range.first, range.last + 1)
            val listener = onWebLink?.let { cb -> LinkInteractionListener { cb(safeUrl) } }
            withLink(LinkAnnotation.Url(safeUrl, webLinkStyles, listener)) {
                append(display)
            }
            cursor = range.last + 1
        }
        if (cursor < value.length) {
            val tail = value.substring(cursor)
            val offset = length
            append(tail)
            addMentionStyles(tail, offset)
        }
    }

    fun render(node: Node, depth: Int, inStrong: Boolean, listDepth: Int, inLink: Boolean) {
        if (depth > 64) { append("…"); return }
        fun children(childStrong: Boolean = inStrong, childListDepth: Int = listDepth, childInLink: Boolean = inLink) {
            for (child in generateSequence(node.firstChild) { it.next }) {
                if (child.previous != null && (child is Block || child is TableRow || child is TableBody) && child !is TableCell) append("\n")
                render(child, depth + 1, childStrong, childListDepth, childInLink)
            }
        }
        fun emitFileChip(fileLink: ParsedFileLink, fallbackText: String? = null) {
            val chipColor = if (fileLink.previewable) palette.fileLink else palette.fileRef
            val listener = onFileLink?.let { cb -> LinkInteractionListener { cb(fileLink) } }
            withLink(
                LinkAnnotation.Clickable(
                    tag = FILE_LINK_TAG,
                    styles = TextLinkStyles(SpanStyle(color = chipColor, fontWeight = FontWeight.Medium)),
                    linkInteractionListener = listener,
                ),
            ) {
                val start = length
                appendInlineContent("file_icon_${fileLink.chipStyle.id}", "\u200B")
                if (node.firstChild != null) children(childInLink = true) else append(fallbackText ?: fileLink.fileName)
                addStringAnnotation(FILE_LINK_TAG, fileLink.rawUrl, start, length)
            }
        }

        when (node) {
            is Text -> prose(node.literal, inLink)
            is SoftLineBreak, is HardLineBreak -> append("\n")
            is StrongEmphasis, is TableHead -> withStyle(SpanStyle(fontWeight = FontWeight.SemiBold, color = palette.strong)) {
                children(childStrong = true)
            }
            is Heading -> {
                val style = if (scaleHeading) {
                    SpanStyle(
                        fontWeight = FontWeight.SemiBold,
                        color = palette.strong,
                        fontSize = markdownHeadingScale(node.level).em,
                    )
                } else {
                    SpanStyle(fontWeight = FontWeight.SemiBold, color = palette.strong)
                }
                withStyle(style) { children(childStrong = true) }
            }
            is Emphasis -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) { children() }
            is Strikethrough -> withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) { children() }
            is Code -> {
                val start = length
                val style = SpanStyle(
                    fontFamily = mono,
                    fontSize = 0.88.em,
                    fontFeatureSettings = "tnum",
                    fontWeight = if (inStrong) FontWeight.SemiBold else FontWeight.Normal,
                    color = if (inStrong) palette.strongCodeText else palette.codeText,
                )
                withStyle(style) { append(node.literal) }
                addStringAnnotation(INLINE_CODE_TAG, if (inStrong) "strong" else "normal", start, length)
            }
            is FencedCodeBlock -> withStyle(SpanStyle(fontFamily = mono, background = codeBackground)) {
                append(node.literal.trimEnd('\n'))
            }
            is IndentedCodeBlock -> withStyle(SpanStyle(fontFamily = mono, background = codeBackground)) {
                append(node.literal.trimEnd('\n'))
            }
            is HtmlInline -> append(node.literal)
            is HtmlBlock -> append(node.literal)
            is ThematicBreak -> append("────────")
            is BlockQuote -> { append("▎ "); withStyle(SpanStyle(fontStyle = FontStyle.Italic)) { children() } }
            is OrderedList -> {
                var number = node.markerStartNumber ?: 1
                for (item in generateSequence(node.firstChild) { it.next }) {
                    if (item.previous != null) append("\n")
                    append("${number++}. ")
                    render(item, depth + 1, inStrong, listDepth + 1, inLink)
                }
            }
            is BulletList -> children(childListDepth = listDepth + 1)
            is ListItem -> {
                if (node.parent is BulletList) {
                    val marker = if (listDepth <= 1) "•  " else "◦  "
                    append(marker)
                }
                children()
            }
            is TableCell -> { if (node.previous != null) append("   │   "); children() }
            is Link -> {
                val fileLink = parseMessageFileLink(node.destination)
                if (fileLink != null) {
                    emitFileChip(fileLink)
                } else {
                    val safeUrl = safeExternalHttpUrl(node.destination)
                    if (safeUrl == null) children(childInLink = true)
                    else {
                        val listener = onWebLink?.let { cb -> LinkInteractionListener { cb(safeUrl) } }
                        withLink(LinkAnnotation.Url(safeUrl, webLinkStyles, listener)) {
                            children(childInLink = true)
                        }
                    }
                }
            }
            is Image -> {
                val fileLink = parseMessageFileLink(node.destination)
                if (fileLink != null && fileLink.previewable) {
                    emitFileChip(fileLink)
                } else {
                    children(childInLink = true)
                }
            }
            else -> children()
        }
    }
    render(block, 0, inStrong = false, listDepth = 0, inLink = false)
}

