package dev.entra.entra_client

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.*
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.em
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.commonmark.ext.gfm.strikethrough.Strikethrough
import org.commonmark.ext.gfm.strikethrough.StrikethroughExtension
import org.commonmark.ext.gfm.tables.*
import org.commonmark.node.*
import org.commonmark.parser.Parser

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
    block: Node, mono: FontFamily, codeBackground: Color, linkColor: Color,
    names: Regex? = null, memberColors: Map<String, Color> = emptyMap(), dark: Boolean = true,
    scaleHeading: Boolean = true,
): AnnotatedString = buildAnnotatedString {
    fun prose(value: String) {
        val offset = length
        append(value)
        for (match in names?.findAll(value).orEmpty()) {
            val start = offset + match.range.first
            val end = start + match.value.length
            val accent = memberColors.getValue(match.value)
            addStyle(SpanStyle(fontWeight = FontWeight.Medium, color = if (dark) accent else Color.Unspecified), start, end)
            if (!dark) addStringAnnotation("member", match.value, start, end)
        }
    }
    val code = SpanStyle(fontFamily = mono, background = codeBackground)
    fun render(node: Node, depth: Int) {
        if (depth > 64) { append("…"); return }
        fun children() {
            for (child in generateSequence(node.firstChild) { it.next }) {
                if (child.previous != null && (child is Block || child is TableRow || child is TableBody) && child !is TableCell) append("\n")
                render(child, depth + 1)
            }
        }
        when (node) {
            is Text -> prose(node.literal)
            is SoftLineBreak, is HardLineBreak -> append("\n")
            is StrongEmphasis, is TableHead -> withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { children() }
            is Heading -> {
                val style = if (scaleHeading) SpanStyle(fontWeight = FontWeight.Bold, fontSize = (1.5f - node.level * .08f).em)
                else SpanStyle(fontWeight = FontWeight.SemiBold)
                withStyle(style) { children() }
            }
            is Emphasis -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) { children() }
            is Strikethrough -> withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) { children() }
            is Code -> withStyle(code) { append(node.literal) }
            is FencedCodeBlock -> withStyle(code) { append(node.literal.trimEnd('\n')) }
            is IndentedCodeBlock -> withStyle(code) { append(node.literal.trimEnd('\n')) }
            is HtmlInline -> append(node.literal)
            is HtmlBlock -> append(node.literal)
            is ThematicBreak -> append("────────")
            is BlockQuote -> { append("▎ "); withStyle(SpanStyle(fontStyle = FontStyle.Italic)) { children() } }
            is OrderedList -> {
                var number = node.markerStartNumber ?: 1
                for (item in generateSequence(node.firstChild) { it.next }) {
                    if (item.previous != null) append("\n")
                    append("${number++}. ")
                    render(item, depth + 1)
                }
            }
            is ListItem -> { if (node.parent is BulletList) append("•  "); children() }
            is TableCell -> { if (node.previous != null) append("   │   "); children() }
            is Link -> {
                val url = node.destination.toHttpUrlOrNull()
                if (url == null || url.username.isNotEmpty() || url.password.isNotEmpty()) children()
                else withLink(LinkAnnotation.Url(url.toString(), TextLinkStyles(SpanStyle(
                    color = linkColor, textDecoration = TextDecoration.Underline,
                )))) { children() }
            }
            else -> children()
        }
    }
    render(block, 0)
}
