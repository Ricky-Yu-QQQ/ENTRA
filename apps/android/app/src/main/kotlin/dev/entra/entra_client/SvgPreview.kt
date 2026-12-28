package dev.entra.entra_client

import android.graphics.Paint
import android.graphics.Typeface
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Matrix
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Fill
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import java.util.Locale
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin

internal const val MAX_SVG_DEPTH = 64
internal const val MAX_SVG_NODES = 2_000
internal const val MAX_SVG_USE_DEPTH = 4

private val svgBlockedTags = setOf(
    "script", "foreignobject", "iframe", "object", "embed", "applet", "style",
    "animate", "animatemotion", "animatetransform", "set", "handler", "listener",
    "audio", "video", "source",
)

private val svgUrlAttrs = setOf("href", "xlink:href", "src", "action", "formaction")

private val svgDangerousStyleRegex = Regex(
    "(?:url\\s*\\(|expression\\s*\\(|javascript\\s*:|vbscript\\s*:|@import)",
    RegexOption.IGNORE_CASE,
)

private val svgTransformRegex = Regex("([a-zA-Z]+)\\s*\\(([^)]*)\\)")
private val svgNumberRegex = Regex("[-+]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][-+]?\\d+)?")
private val svgColorFuncRegex = Regex("rgba?\\(([^)]+)\\)", RegexOption.IGNORE_CASE)

private val svgNamedColors = mapOf(
    "black" to Color(0xFF000000),
    "white" to Color(0xFFFFFFFF),
    "red" to Color(0xFFFF0000),
    "green" to Color(0xFF008000),
    "blue" to Color(0xFF0000FF),
    "yellow" to Color(0xFFFFFF00),
    "cyan" to Color(0xFF00FFFF),
    "aqua" to Color(0xFF00FFFF),
    "magenta" to Color(0xFFFF00FF),
    "fuchsia" to Color(0xFFFF00FF),
    "gray" to Color(0xFF808080),
    "grey" to Color(0xFF808080),
    "lightgray" to Color(0xFFD3D3D3),
    "lightgrey" to Color(0xFFD3D3D3),
    "darkgray" to Color(0xFFA9A9A9),
    "darkgrey" to Color(0xFFA9A9A9),
    "silver" to Color(0xFFC0C0C0),
    "orange" to Color(0xFFFFA500),
    "purple" to Color(0xFF800080),
    "pink" to Color(0xFFFFC0CB),
    "brown" to Color(0xFFA52A2A),
    "navy" to Color(0xFF000080),
    "teal" to Color(0xFF008080),
    "lime" to Color(0xFF00FF00),
    "olive" to Color(0xFF808000),
    "maroon" to Color(0xFF800000),
    "indigo" to Color(0xFF4B0082),
    "violet" to Color(0xFFEE82EE),
    "gold" to Color(0xFFFFD700),
    "coral" to Color(0xFFFF7F50),
    "salmon" to Color(0xFFFA8072),
    "crimson" to Color(0xFFDC143C),
    "skyblue" to Color(0xFF87CEEB),
    "steelblue" to Color(0xFF4682B4),
    "slategray" to Color(0xFF708090),
    "slategrey" to Color(0xFF708090),
    "transparent" to Color.Transparent,
)

internal data class SvgTransform(
    val a: Float = 1f,
    val b: Float = 0f,
    val c: Float = 0f,
    val d: Float = 1f,
    val e: Float = 0f,
    val f: Float = 0f,
) {
    fun concat(next: SvgTransform): SvgTransform = SvgTransform(
        a = a * next.a + c * next.b,
        b = b * next.a + d * next.b,
        c = a * next.c + c * next.d,
        d = b * next.c + d * next.d,
        e = a * next.e + c * next.f + e,
        f = b * next.e + d * next.f + f,
    )

    fun isIdentity(): Boolean = a == 1f && b == 0f && c == 0f && d == 1f && e == 0f && f == 0f

    fun toComposeMatrix(): Matrix = Matrix(
        floatArrayOf(
            a, b, 0f, 0f,
            c, d, 0f, 0f,
            0f, 0f, 1f, 0f,
            e, f, 0f, 1f,
        ),
    )

    companion object {
        val Identity = SvgTransform()
    }
}

internal data class SvgGradientStop(val offset: Float, val color: Color)

internal data class SvgLinearGradient(
    val id: String,
    val x1: Float,
    val y1: Float,
    val x2: Float,
    val y2: Float,
    val stops: List<SvgGradientStop>,
)

internal data class SvgPaintStyle(
    val fillColor: Color? = Color.Black,
    val fillGradientId: String? = null,
    val strokeColor: Color? = null,
    val strokeWidth: Float = 1f,
    val strokeCap: StrokeCap = StrokeCap.Butt,
    val strokeJoin: StrokeJoin = StrokeJoin.Miter,
    val opacity: Float = 1f,
    val fillOpacity: Float = 1f,
    val strokeOpacity: Float = 1f,
    val fontSize: Float = 14f,
)

internal sealed interface SvgNode {
    val transform: SvgTransform?
    val style: SvgPaintStyle

    data class Group(
        override val transform: SvgTransform?,
        override val style: SvgPaintStyle,
        val children: List<SvgNode>,
    ) : SvgNode

    data class Rect(
        val x: Float,
        val y: Float,
        val width: Float,
        val height: Float,
        val rx: Float,
        val ry: Float,
        override val transform: SvgTransform?,
        override val style: SvgPaintStyle,
    ) : SvgNode

    data class Circle(
        val cx: Float,
        val cy: Float,
        val r: Float,
        override val transform: SvgTransform?,
        override val style: SvgPaintStyle,
    ) : SvgNode

    data class Ellipse(
        val cx: Float,
        val cy: Float,
        val rx: Float,
        val ry: Float,
        override val transform: SvgTransform?,
        override val style: SvgPaintStyle,
    ) : SvgNode

    data class Line(
        val x1: Float,
        val y1: Float,
        val x2: Float,
        val y2: Float,
        override val transform: SvgTransform?,
        override val style: SvgPaintStyle,
    ) : SvgNode

    data class Poly(
        val points: List<Offset>,
        val closed: Boolean,
        override val transform: SvgTransform?,
        override val style: SvgPaintStyle,
    ) : SvgNode

    data class PathData(
        val data: String,
        override val transform: SvgTransform?,
        override val style: SvgPaintStyle,
    ) : SvgNode

    data class TextNode(
        val x: Float,
        val y: Float,
        val text: String,
        val textAnchor: String,
        override val transform: SvgTransform?,
        override val style: SvgPaintStyle,
    ) : SvgNode
}

internal data class SafeSvgDocument(
    val viewBoxMinX: Float,
    val viewBoxMinY: Float,
    val viewBoxWidth: Float,
    val viewBoxHeight: Float,
    val nodes: List<SvgNode>,
    val gradients: Map<String, SvgLinearGradient>,
    val blockedElements: List<String>,
    val blockedAttributes: List<String>,
    val error: String? = null,
) {
    val hasSecurityStrips: Boolean
        get() = blockedElements.isNotEmpty() || blockedAttributes.isNotEmpty()
}

private data class RawXmlElement(
    val tag: String,
    val attrs: Map<String, String>,
    val children: MutableList<RawXmlElement> = mutableListOf(),
    val textBuilder: StringBuilder = StringBuilder(),
)

private fun decodeXmlEntities(raw: String): String {
    if ('&' !in raw) return raw
    val out = StringBuilder(raw.length)
    var i = 0
    while (i < raw.length) {
        if (raw[i] == '&') {
            val semi = raw.indexOf(';', i + 1)
            if (semi in (i + 2)..(i + 12)) {
                val entity = raw.substring(i + 1, semi)
                val replacement = when {
                    entity == "amp" -> "&"
                    entity == "lt" -> "<"
                    entity == "gt" -> ">"
                    entity == "quot" -> "\""
                    entity == "apos" -> "'"
                    entity.startsWith("#x") || entity.startsWith("#X") ->
                        entity.substring(2).toIntOrNull(16)?.takeIf { it in 1..0x10FFFF }?.let { String(Character.toChars(it)) }
                    entity.startsWith("#") ->
                        entity.substring(1).toIntOrNull(10)?.takeIf { it in 1..0x10FFFF }?.let { String(Character.toChars(it)) }
                    else -> null
                }
                if (replacement != null) {
                    out.append(replacement)
                    i = semi + 1
                    continue
                }
            }
        }
        out.append(raw[i])
        i++
    }
    return out.toString()
}

private fun parseSvgFloat(raw: String?, default: Float = 0f): Float {
    val cleaned = raw?.trim()?.lowercase(Locale.ROOT) ?: return default
    if (cleaned.isEmpty()) return default
    val match = svgNumberRegex.find(cleaned) ?: return default
    return match.value.toFloatOrNull()?.takeIf { it.isFinite() } ?: default
}

private fun parseSvgFraction(raw: String?, default: Float = 0f): Float {
    val cleaned = raw?.trim() ?: return default
    if (cleaned.endsWith('%')) {
        return (parseSvgFloat(cleaned.dropLast(1), default * 100f) / 100f).coerceIn(0f, 1f)
    }
    return parseSvgFloat(cleaned, default)
}

private fun parseSvgColor(raw: String?): Pair<Boolean, Color?> {
    val value = raw?.trim()?.lowercase(Locale.ROOT) ?: return false to null
    if (value.isEmpty() || value == "inherit") return false to null
    if (value == "none" || value == "transparent") return true to null
    svgNamedColors[value]?.let { return true to it }
    if (value.startsWith("#")) {
        val hex = value.substring(1)
        val argb = when (hex.length) {
            3 -> {
                val r = hex[0].digitToIntOrNull(16) ?: return false to null
                val g = hex[1].digitToIntOrNull(16) ?: return false to null
                val b = hex[2].digitToIntOrNull(16) ?: return false to null
                (0xFF shl 24) or ((r * 17) shl 16) or ((g * 17) shl 8) or (b * 17)
            }
            4 -> {
                val r = hex[0].digitToIntOrNull(16) ?: return false to null
                val g = hex[1].digitToIntOrNull(16) ?: return false to null
                val b = hex[2].digitToIntOrNull(16) ?: return false to null
                val a = hex[3].digitToIntOrNull(16) ?: return false to null
                ((a * 17) shl 24) or ((r * 17) shl 16) or ((g * 17) shl 8) or (b * 17)
            }
            6 -> hex.toLongOrNull(16)?.let { (0xFF000000L or it).toInt() } ?: return false to null
            8 -> hex.toLongOrNull(16)?.let { rrggbbaa ->
                val rgb = (rrggbbaa ushr 8) and 0xFFFFFFL
                val a = rrggbbaa and 0xFFL
                ((a shl 24) or rgb).toInt()
            } ?: return false to null
            else -> return false to null
        }
        return true to Color(argb)
    }
    svgColorFuncRegex.matchEntire(value)?.let { match ->
        val parts = match.groupValues[1].split(',', ' ').map(String::trim).filter(String::isNotEmpty)
        if (parts.size < 3) return false to null
        fun channel(part: String): Int = if (part.endsWith('%')) {
            (parseSvgFloat(part.dropLast(1)) * 2.55f).toInt().coerceIn(0, 255)
        } else {
            parseSvgFloat(part).toInt().coerceIn(0, 255)
        }
        val r = channel(parts[0])
        val g = channel(parts[1])
        val b = channel(parts[2])
        val a = if (parts.size >= 4) parseSvgFraction(parts[3], 1f).coerceIn(0f, 1f) else 1f
        return true to Color(r / 255f, g / 255f, b / 255f, a)
    }
    return false to null
}

private fun parseSvgTransform(raw: String?): SvgTransform? {
    if (raw.isNullOrBlank()) return null
    var result = SvgTransform.Identity
    var matched = false
    for (match in svgTransformRegex.findAll(raw)) {
        val op = match.groupValues[1].lowercase(Locale.ROOT)
        val nums = svgNumberRegex.findAll(match.groupValues[2]).mapNotNull { it.value.toFloatOrNull() }.toList()
        val next = when (op) {
            "translate" -> if (nums.isNotEmpty()) {
                SvgTransform(e = nums[0], f = nums.getOrElse(1) { 0f })
            } else null
            "scale" -> if (nums.isNotEmpty()) {
                val sx = nums[0]
                SvgTransform(a = sx, d = nums.getOrElse(1) { sx })
            } else null
            "rotate" -> if (nums.isNotEmpty()) {
                val rad = nums[0] * PI.toFloat() / 180f
                val cosA = cos(rad)
                val sinA = sin(rad)
                val rot = SvgTransform(a = cosA, b = sinA, c = -sinA, d = cosA)
                if (nums.size >= 3) {
                    val cx = nums[1]
                    val cy = nums[2]
                    SvgTransform(e = cx, f = cy).concat(rot).concat(SvgTransform(e = -cx, f = -cy))
                } else rot
            } else null
            "matrix" -> if (nums.size >= 6) {
                SvgTransform(nums[0], nums[1], nums[2], nums[3], nums[4], nums[5])
            } else null
            else -> null
        }
        if (next != null) {
            result = result.concat(next)
            matched = true
        }
    }
    return if (matched && !result.isIdentity()) result else null
}

private fun parsePoints(raw: String?): List<Offset> {
    if (raw.isNullOrBlank()) return emptyList()
    val nums = svgNumberRegex.findAll(raw).mapNotNull { it.value.toFloatOrNull() }.toList()
    val points = ArrayList<Offset>(nums.size / 2)
    var i = 0
    while (i + 1 < nums.size) {
        points.add(Offset(nums[i], nums[i + 1]))
        i += 2
    }
    return points
}

private fun parseStyleDeclarations(styleAttr: String?, blockedAttributes: MutableSet<String>): Map<String, String> {
    if (styleAttr.isNullOrBlank()) return emptyMap()
    val out = linkedMapOf<String, String>()
    for (part in styleAttr.split(';')) {
        val colon = part.indexOf(':')
        if (colon <= 0) continue
        val key = part.substring(0, colon).trim().lowercase(Locale.ROOT)
        val value = part.substring(colon + 1).trim()
        if (key.isEmpty() || value.isEmpty()) continue
        if (svgDangerousStyleRegex.containsMatchIn(value)) {
            if (!value.lowercase(Locale.ROOT).startsWith("url(#")) {
                blockedAttributes.add("style:$key")
            } else {
                out[key] = value
            }
            continue
        }
        out[key] = value
    }
    return out
}

private fun mergeStyle(
    parent: SvgPaintStyle,
    attrs: Map<String, String>,
    blockedAttributes: MutableSet<String>,
): SvgPaintStyle {
    val inline = parseStyleDeclarations(attrs["style"], blockedAttributes)
    fun prop(name: String): String? = inline[name] ?: attrs[name]

    var fillColor = parent.fillColor
    var fillGradientId = parent.fillGradientId
    prop("fill")?.let { raw ->
        val trimmed = raw.trim()
        if (trimmed.startsWith("url(#", ignoreCase = true) && trimmed.endsWith(")")) {
            val id = trimmed.substring(5, trimmed.length - 1).trim()
            if (id.isNotEmpty()) {
                fillGradientId = id
                fillColor = null
            }
        } else {
            val (recognized, color) = parseSvgColor(trimmed)
            if (recognized) {
                fillColor = color
                fillGradientId = null
            }
        }
    }

    var strokeColor = parent.strokeColor
    prop("stroke")?.let { raw ->
        val (recognized, color) = parseSvgColor(raw)
        if (recognized) strokeColor = color
    }

    val strokeWidth = prop("stroke-width")?.let { parseSvgFloat(it, parent.strokeWidth).coerceAtLeast(0f) }
        ?: parent.strokeWidth
    val strokeCap = when (prop("stroke-linecap")?.lowercase(Locale.ROOT)) {
        "round" -> StrokeCap.Round
        "square" -> StrokeCap.Square
        "butt" -> StrokeCap.Butt
        else -> parent.strokeCap
    }
    val strokeJoin = when (prop("stroke-linejoin")?.lowercase(Locale.ROOT)) {
        "round" -> StrokeJoin.Round
        "bevel" -> StrokeJoin.Bevel
        "miter" -> StrokeJoin.Miter
        else -> parent.strokeJoin
    }
    val opacity = prop("opacity")?.let { parseSvgFraction(it, 1f).coerceIn(0f, 1f) } ?: 1f
    val fillOpacity = prop("fill-opacity")?.let { parseSvgFraction(it, parent.fillOpacity).coerceIn(0f, 1f) }
        ?: parent.fillOpacity
    val strokeOpacity = prop("stroke-opacity")?.let { parseSvgFraction(it, parent.strokeOpacity).coerceIn(0f, 1f) }
        ?: parent.strokeOpacity
    val fontSize = prop("font-size")?.let { parseSvgFloat(it, parent.fontSize).coerceIn(4f, 512f) }
        ?: parent.fontSize

    return SvgPaintStyle(
        fillColor = fillColor,
        fillGradientId = fillGradientId,
        strokeColor = strokeColor,
        strokeWidth = strokeWidth,
        strokeCap = strokeCap,
        strokeJoin = strokeJoin,
        opacity = (parent.opacity * opacity).coerceIn(0f, 1f),
        fillOpacity = fillOpacity,
        strokeOpacity = strokeOpacity,
        fontSize = fontSize,
    )
}

internal fun parseAndSanitizeSvg(rawXml: String): SafeSvgDocument {
    val blockedElements = linkedSetOf<String>()
    val blockedAttributes = linkedSetOf<String>()
    val source = rawXml.trimStart('\uFEFF')
    if (source.isBlank()) {
        return SafeSvgDocument(0f, 0f, 100f, 100f, emptyList(), emptyMap(), emptyList(), emptyList(), "SVG 内容为空")
    }

    val stack = mutableListOf<RawXmlElement>()
    var rootSvg: RawXmlElement? = null
    var nodeCount = 0
    var skipTag: String? = null
    var skipDepth = 0
    var pos = 0
    val len = source.length

    fun skipWhitespace() {
        while (pos < len && source[pos].isWhitespace()) pos++
    }

    fun skipDoctype() {
        // Skip <!DOCTYPE ...> including optional internal subset [ ... ] without expanding entities.
        var bracketDepth = 0
        var quote: Char? = null
        while (pos < len) {
            val ch = source[pos++]
            if (quote != null) {
                if (ch == quote) quote = null
            } else {
                when (ch) {
                    '\'', '"' -> quote = ch
                    '[' -> bracketDepth++
                    ']' -> if (bracketDepth > 0) bracketDepth--
                    '>' -> if (bracketDepth == 0) return
                }
            }
        }
    }

    while (pos < len) {
        val lt = source.indexOf('<', pos)
        if (lt < 0) {
            if (skipTag == null && stack.isNotEmpty()) {
                stack.last().textBuilder.append(decodeXmlEntities(source.substring(pos)))
            }
            break
        }
        if (lt > pos && skipTag == null && stack.isNotEmpty()) {
            stack.last().textBuilder.append(decodeXmlEntities(source.substring(pos, lt)))
        }
        pos = lt + 1
        if (pos >= len) break

        // Comments
        if (source.startsWith("!--", pos)) {
            val end = source.indexOf("-->", pos + 3)
            pos = if (end < 0) len else end + 3
            continue
        }
        // CDATA
        if (source.startsWith("![CDATA[", pos)) {
            val end = source.indexOf("]]>", pos + 8)
            if (end < 0) break
            if (skipTag == null && stack.isNotEmpty()) {
                stack.last().textBuilder.append(source.substring(pos + 8, end))
            }
            pos = end + 3
            continue
        }
        // Processing instructions (<?xml ... ?>)
        if (source[pos] == '?') {
            val end = source.indexOf("?>", pos + 1)
            pos = if (end < 0) len else end + 2
            continue
        }
        // DOCTYPE / ENTITY / other declarations — dropped strictly to eliminate XXE.
        if (source[pos] == '!') {
            skipDoctype()
            continue
        }
        // Closing tag
        if (source[pos] == '/') {
            pos++
            val gt = source.indexOf('>', pos)
            val closeName = (if (gt < 0) source.substring(pos) else source.substring(pos, gt))
                .trim().substringAfter(':').lowercase(Locale.ROOT)
            pos = if (gt < 0) len else gt + 1
            if (skipTag != null) {
                if (closeName == skipTag) {
                    skipDepth--
                    if (skipDepth <= 0) skipTag = null
                }
                continue
            }
            val matchIndex = stack.indexOfLast { it.tag == closeName }
            if (matchIndex >= 0) {
                while (stack.size > matchIndex) stack.removeAt(stack.lastIndex)
            }
            continue
        }

        // Opening or self-closing tag
        val nameStart = pos
        while (pos < len && !source[pos].isWhitespace() && source[pos] != '/' && source[pos] != '>') pos++
        val fullTag = source.substring(nameStart, pos).lowercase(Locale.ROOT)
        val localTag = fullTag.substringAfter(':')
        if (localTag.isEmpty()) {
            val gt = source.indexOf('>', pos)
            pos = if (gt < 0) len else gt + 1
            continue
        }

        val attrs = linkedMapOf<String, String>()
        var selfClosing = false
        while (pos < len) {
            skipWhitespace()
            if (pos >= len) break
            if (source[pos] == '/') {
                selfClosing = true
                pos++
                val gt = source.indexOf('>', pos)
                pos = if (gt < 0) len else gt + 1
                break
            }
            if (source[pos] == '>') {
                pos++
                break
            }
            val attrStart = pos
            while (pos < len && !source[pos].isWhitespace() && source[pos] != '=' && source[pos] != '/' && source[pos] != '>') pos++
            val rawAttrName = source.substring(attrStart, pos).lowercase(Locale.ROOT)
            skipWhitespace()
            var attrValue = ""
            if (pos < len && source[pos] == '=') {
                pos++
                skipWhitespace()
                if (pos < len && (source[pos] == '"' || source[pos] == '\'')) {
                    val q = source[pos++]
                    val valStart = pos
                    while (pos < len && source[pos] != q) pos++
                    attrValue = decodeXmlEntities(source.substring(valStart, pos))
                    if (pos < len) pos++
                } else {
                    val valStart = pos
                    while (pos < len && !source[pos].isWhitespace() && source[pos] != '>' && source[pos] != '/') pos++
                    attrValue = decodeXmlEntities(source.substring(valStart, pos))
                }
            }
            if (rawAttrName.isEmpty()) continue
            val isEventHandler = rawAttrName.startsWith("on") && rawAttrName.length > 2
            val isUrlAttr = rawAttrName in svgUrlAttrs
            if (isEventHandler) {
                blockedAttributes.add(rawAttrName)
                continue
            }
            if (isUrlAttr) {
                val cleaned = attrValue.filterNot { it.isWhitespace() || it.isISOControl() }
                val safeFragment = localTag == "use" && cleaned.startsWith('#') && cleaned.length > 1
                if (!safeFragment) {
                    blockedAttributes.add(rawAttrName)
                    continue
                }
            }
            attrs[rawAttrName] = attrValue
        }

        if (skipTag != null) {
            if (!selfClosing && localTag == skipTag) skipDepth++
            continue
        }
        if (localTag in svgBlockedTags) {
            blockedElements.add(localTag)
            if (!selfClosing) {
                skipTag = localTag
                skipDepth = 1
            }
            continue
        }

        nodeCount++
        if (nodeCount > MAX_SVG_NODES || stack.size >= MAX_SVG_DEPTH) {
            return SafeSvgDocument(
                0f, 0f, 100f, 100f, emptyList(), emptyMap(),
                blockedElements.toList(), blockedAttributes.toList(),
                error = "SVG 结构过于复杂，请切换到源码查看。",
            )
        }

        val element = RawXmlElement(localTag, attrs)
        if (stack.isNotEmpty()) {
            stack.last().children.add(element)
        } else if (localTag == "svg" && rootSvg == null) {
            rootSvg = element
        }
        if (!selfClosing) {
            stack.add(element)
        }
    }

    val svg = rootSvg ?: return SafeSvgDocument(
        0f, 0f, 100f, 100f, emptyList(), emptyMap(),
        blockedElements.toList(), blockedAttributes.toList(),
        error = "未找到有效的 <svg> 根节点，请切换到源码查看。",
    )

    val viewBoxParts = svg.attrs["viewbox"]?.let { raw ->
        svgNumberRegex.findAll(raw).mapNotNull { it.value.toFloatOrNull() }.toList()
    }.orEmpty()
    val widthAttr = parseSvgFloat(svg.attrs["width"], 0f)
    val heightAttr = parseSvgFloat(svg.attrs["height"], 0f)
    val vbMinX: Float
    val vbMinY: Float
    val vbW: Float
    val vbH: Float
    if (viewBoxParts.size >= 4 && viewBoxParts[2] > 0f && viewBoxParts[3] > 0f) {
        vbMinX = viewBoxParts[0]
        vbMinY = viewBoxParts[1]
        vbW = viewBoxParts[2]
        vbH = viewBoxParts[3]
    } else {
        vbMinX = 0f
        vbMinY = 0f
        vbW = if (widthAttr > 0f) widthAttr else 200f
        vbH = if (heightAttr > 0f) heightAttr else 200f
    }

    val elementsById = mutableMapOf<String, RawXmlElement>()
    val gradients = mutableMapOf<String, SvgLinearGradient>()
    fun indexElement(el: RawXmlElement) {
        el.attrs["id"]?.takeIf(String::isNotBlank)?.let { elementsById[it] = el }
        if (el.tag == "lineargradient") {
            val id = el.attrs["id"]?.takeIf(String::isNotBlank)
            if (id != null) {
                val stops = el.children.filter { it.tag == "stop" }.mapNotNull { stop ->
                    val inline = parseStyleDeclarations(stop.attrs["style"], blockedAttributes)
                    val offset = parseSvgFraction(inline["offset"] ?: stop.attrs["offset"], 0f).coerceIn(0f, 1f)
                    val (_, color) = parseSvgColor(inline["stop-color"] ?: stop.attrs["stop-color"])
                    val stopOpacity = parseSvgFraction(inline["stop-opacity"] ?: stop.attrs["stop-opacity"], 1f).coerceIn(0f, 1f)
                    color?.let { SvgGradientStop(offset, it.copy(alpha = it.alpha * stopOpacity)) }
                }
                if (stops.isNotEmpty()) {
                    gradients[id] = SvgLinearGradient(
                        id = id,
                        x1 = parseSvgFraction(el.attrs["x1"], 0f),
                        y1 = parseSvgFraction(el.attrs["y1"], 0f),
                        x2 = parseSvgFraction(el.attrs["x2"], 1f),
                        y2 = parseSvgFraction(el.attrs["y2"], 0f),
                        stops = stops,
                    )
                }
            }
        }
        el.children.forEach(::indexElement)
    }
    indexElement(svg)

    fun buildNode(
        el: RawXmlElement,
        parentStyle: SvgPaintStyle,
        useStack: Set<String>,
    ): SvgNode? {
        if (el.tag == "defs" || el.tag == "title" || el.tag == "desc" || el.tag == "metadata" || el.tag == "lineargradient") {
            return null
        }
        val style = mergeStyle(parentStyle, el.attrs, blockedAttributes)
        val transform = parseSvgTransform(el.attrs["transform"])
        return when (el.tag) {
            "g", "svg", "symbol" -> {
                val children = el.children.mapNotNull { buildNode(it, style, useStack) }
                if (children.isEmpty()) null else SvgNode.Group(transform, style, children)
            }
            "use" -> {
                if (useStack.size >= MAX_SVG_USE_DEPTH) return null
                val rawHref = (el.attrs["href"] ?: el.attrs["xlink:href"])?.trim().orEmpty()
                if (!rawHref.startsWith('#')) return null
                val targetId = rawHref.substring(1)
                if (targetId.isEmpty() || targetId in useStack) return null
                val target = elementsById[targetId] ?: return null
                val x = parseSvgFloat(el.attrs["x"], 0f)
                val y = parseSvgFloat(el.attrs["y"], 0f)
                val combinedTransform = when {
                    x != 0f || y != 0f -> (transform ?: SvgTransform.Identity).concat(SvgTransform(e = x, f = y))
                    else -> transform
                }
                val child = buildNode(target, style, useStack + targetId) ?: return null
                SvgNode.Group(combinedTransform, style, listOf(child))
            }
            "rect" -> {
                val w = parseSvgFloat(el.attrs["width"], 0f)
                val h = parseSvgFloat(el.attrs["height"], 0f)
                if (w <= 0f || h <= 0f) null else {
                    val rxAttr = el.attrs["rx"]?.let { parseSvgFloat(it, 0f).coerceAtLeast(0f) }
                    val ryAttr = el.attrs["ry"]?.let { parseSvgFloat(it, 0f).coerceAtLeast(0f) }
                    val rx = rxAttr ?: ryAttr ?: 0f
                    val ry = ryAttr ?: rxAttr ?: 0f
                    SvgNode.Rect(
                        x = parseSvgFloat(el.attrs["x"], 0f),
                        y = parseSvgFloat(el.attrs["y"], 0f),
                        width = w,
                        height = h,
                        rx = rx,
                        ry = ry,
                        transform = transform,
                        style = style,
                    )
                }
            }
            "circle" -> {
                val r = parseSvgFloat(el.attrs["r"], 0f)
                if (r <= 0f) null else SvgNode.Circle(
                    cx = parseSvgFloat(el.attrs["cx"], 0f),
                    cy = parseSvgFloat(el.attrs["cy"], 0f),
                    r = r,
                    transform = transform,
                    style = style,
                )
            }
            "ellipse" -> {
                val rx = parseSvgFloat(el.attrs["rx"], 0f)
                val ry = parseSvgFloat(el.attrs["ry"], 0f)
                if (rx <= 0f || ry <= 0f) null else SvgNode.Ellipse(
                    cx = parseSvgFloat(el.attrs["cx"], 0f),
                    cy = parseSvgFloat(el.attrs["cy"], 0f),
                    rx = rx,
                    ry = ry,
                    transform = transform,
                    style = style,
                )
            }
            "line" -> SvgNode.Line(
                x1 = parseSvgFloat(el.attrs["x1"], 0f),
                y1 = parseSvgFloat(el.attrs["y1"], 0f),
                x2 = parseSvgFloat(el.attrs["x2"], 0f),
                y2 = parseSvgFloat(el.attrs["y2"], 0f),
                transform = transform,
                style = style,
            )
            "polyline", "polygon" -> {
                val pts = parsePoints(el.attrs["points"])
                if (pts.size < 2) null else SvgNode.Poly(pts, closed = el.tag == "polygon", transform, style)
            }
            "path" -> {
                val d = el.attrs["d"]?.trim().orEmpty()
                if (d.isEmpty()) null else SvgNode.PathData(d, transform, style)
            }
            "text" -> {
                val content = el.textBuilder.toString().trim()
                if (content.isEmpty()) null else SvgNode.TextNode(
                    x = parseSvgFloat(el.attrs["x"], 0f),
                    y = parseSvgFloat(el.attrs["y"], 0f),
                    text = content,
                    textAnchor = el.attrs["text-anchor"]?.lowercase(Locale.ROOT) ?: "start",
                    transform = transform,
                    style = style,
                )
            }
            else -> {
                val children = el.children.mapNotNull { buildNode(it, style, useStack) }
                if (children.isEmpty()) null else SvgNode.Group(transform, style, children)
            }
        }
    }

    val rootStyle = mergeStyle(SvgPaintStyle(), svg.attrs, blockedAttributes)
    val nodes = svg.children.mapNotNull { buildNode(it, rootStyle, emptySet()) }
    return SafeSvgDocument(
        viewBoxMinX = vbMinX,
        viewBoxMinY = vbMinY,
        viewBoxWidth = vbW,
        viewBoxHeight = vbH,
        nodes = nodes,
        gradients = gradients,
        blockedElements = blockedElements.toList(),
        blockedAttributes = blockedAttributes.toList(),
        error = if (nodes.isEmpty()) "SVG 未包含可安全绘制的矢量元素，请切换到源码查看。" else null,
    )
}

@Composable
internal fun SafeSvgPreviewBody(
    svgSource: String,
    dark: Boolean,
    zoomKey: Any,
    modifier: Modifier = Modifier,
) {
    val colors = MaterialTheme.colorScheme
    val doc = remember(svgSource) { parseAndSanitizeSvg(svgSource) }
    val compiledPaths = remember(doc) {
        val map = mutableMapOf<SvgNode.PathData, Path>()
        fun collect(node: SvgNode) {
            when (node) {
                is SvgNode.Group -> node.children.forEach(::collect)
                is SvgNode.PathData -> {
                    runCatching { PathParser().parsePathString(node.data).toPath() }
                        .getOrNull()?.let { map[node] = it }
                }
                else -> Unit
            }
        }
        doc.nodes.forEach(::collect)
        map
    }

    Column(modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (doc.hasSecurityStrips) {
            Surface(
                Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(10.dp),
                color = if (dark) Color(0xFF33260F) else Color(0xFFFFF5E0),
                border = BorderStroke(1.dp, colors.tertiary.copy(alpha = 0.45f)),
            ) {
                Text(
                    "已拦截内嵌脚本或外部引用 · 安全静态渲染",
                    Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.tertiary,
                )
            }
        }
        if (doc.error != null) {
            Box(Modifier.fillMaxWidth().weight(1f), contentAlignment = Alignment.Center) {
                Text(
                    doc.error,
                    Modifier.padding(24.dp),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.onSurfaceVariant,
                    textAlign = TextAlign.Center,
                )
            }
        } else {
            ZoomableViewport(
                contentKey = zoomKey,
                contentWidth = doc.viewBoxWidth.coerceAtLeast(1f),
                contentHeight = doc.viewBoxHeight.coerceAtLeast(1f),
                dark = dark,
                modifier = Modifier.fillMaxWidth().weight(1f),
            ) {
                Canvas(Modifier.fillMaxSize()) {
                    val scale = minOf(size.width / doc.viewBoxWidth, size.height / doc.viewBoxHeight)
                    val dx = (size.width - doc.viewBoxWidth * scale) / 2f - doc.viewBoxMinX * scale
                    val dy = (size.height - doc.viewBoxHeight * scale) / 2f - doc.viewBoxMinY * scale
                    withTransform({
                        translate(dx, dy)
                        scale(scale, scale, Offset.Zero)
                    }) {
                        for (node in doc.nodes) {
                            drawSvgNode(node, doc.gradients, compiledPaths)
                        }
                    }
                }
            }
        }
    }
}

private fun DrawScope.drawSvgNode(
    node: SvgNode,
    gradients: Map<String, SvgLinearGradient>,
    compiledPaths: Map<SvgNode.PathData, Path>,
) {
    val drawBody: DrawScope.() -> Unit = {
        val style = node.style
        val stroke = if (style.strokeColor != null && style.strokeWidth > 0f) {
            Stroke(width = style.strokeWidth, cap = style.strokeCap, join = style.strokeJoin)
        } else null
        val fillColor = style.fillColor?.let { it.copy(alpha = (it.alpha * style.fillOpacity * style.opacity).coerceIn(0f, 1f)) }
        val strokeColor = style.strokeColor?.let { it.copy(alpha = (it.alpha * style.strokeOpacity * style.opacity).coerceIn(0f, 1f)) }

        fun gradientBrush(x: Float, y: Float, w: Float, h: Float): Brush? {
            val grad = style.fillGradientId?.let(gradients::get) ?: return null
            val colorStops = grad.stops.sortedBy { it.offset }.map {
                it.offset to it.color.copy(alpha = (it.color.alpha * style.fillOpacity * style.opacity).coerceIn(0f, 1f))
            }.toTypedArray()
            return if (colorStops.size >= 2) {
                Brush.linearGradient(
                    colorStops = colorStops,
                    start = Offset(x + grad.x1 * w, y + grad.y1 * h),
                    end = Offset(x + grad.x2 * w, y + grad.y2 * h),
                )
            } else null
        }

        when (node) {
            is SvgNode.Group -> node.children.forEach { drawSvgNode(it, gradients, compiledPaths) }
            is SvgNode.Rect -> {
                val corner = CornerRadius(node.rx, node.ry)
                val brush = gradientBrush(node.x, node.y, node.width, node.height)
                if (brush != null) {
                    drawRoundRect(brush, Offset(node.x, node.y), Size(node.width, node.height), corner, style = Fill)
                } else if (fillColor != null) {
                    drawRoundRect(fillColor, Offset(node.x, node.y), Size(node.width, node.height), corner, style = Fill)
                }
                if (strokeColor != null && stroke != null) {
                    drawRoundRect(strokeColor, Offset(node.x, node.y), Size(node.width, node.height), corner, style = stroke)
                }
            }
            is SvgNode.Circle -> {
                val brush = gradientBrush(node.cx - node.r, node.cy - node.r, node.r * 2, node.r * 2)
                if (brush != null) {
                    drawCircle(brush, node.r, Offset(node.cx, node.cy), style = Fill)
                } else if (fillColor != null) {
                    drawCircle(fillColor, node.r, Offset(node.cx, node.cy), style = Fill)
                }
                if (strokeColor != null && stroke != null) {
                    drawCircle(strokeColor, node.r, Offset(node.cx, node.cy), style = stroke)
                }
            }
            is SvgNode.Ellipse -> {
                val topLeft = Offset(node.cx - node.rx, node.cy - node.ry)
                val s = Size(node.rx * 2, node.ry * 2)
                val brush = gradientBrush(topLeft.x, topLeft.y, s.width, s.height)
                if (brush != null) {
                    drawOval(brush, topLeft, s, style = Fill)
                } else if (fillColor != null) {
                    drawOval(fillColor, topLeft, s, style = Fill)
                }
                if (strokeColor != null && stroke != null) {
                    drawOval(strokeColor, topLeft, s, style = stroke)
                }
            }
            is SvgNode.Line -> if (strokeColor != null && stroke != null) {
                drawLine(strokeColor, Offset(node.x1, node.y1), Offset(node.x2, node.y2), stroke.width, stroke.cap)
            }
            is SvgNode.Poly -> {
                val path = Path().apply {
                    moveTo(node.points.first().x, node.points.first().y)
                    for (i in 1 until node.points.size) {
                        lineTo(node.points[i].x, node.points[i].y)
                    }
                    if (node.closed) close()
                }
                if (fillColor != null) drawPath(path, fillColor, style = Fill)
                if (strokeColor != null && stroke != null) drawPath(path, strokeColor, style = stroke)
            }
            is SvgNode.PathData -> {
                val path = compiledPaths[node]
                if (path != null) {
                    val bounds = path.getBounds()
                    val brush = gradientBrush(bounds.left, bounds.top, bounds.width.coerceAtLeast(1f), bounds.height.coerceAtLeast(1f))
                    if (brush != null) {
                        drawPath(path, brush, style = Fill)
                    } else if (fillColor != null) {
                        drawPath(path, fillColor, style = Fill)
                    }
                    if (strokeColor != null && stroke != null) {
                        drawPath(path, strokeColor, style = stroke)
                    }
                }
            }
            is SvgNode.TextNode -> if (fillColor != null) {
                val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                    color = fillColor.toArgb()
                    textSize = style.fontSize
                    typeface = Typeface.DEFAULT
                    textAlign = when (node.textAnchor) {
                        "middle" -> Paint.Align.CENTER
                        "end" -> Paint.Align.RIGHT
                        else -> Paint.Align.LEFT
                    }
                }
                drawContext.canvas.nativeCanvas.drawText(node.text, node.x, node.y, paint)
            }
        }
    }

    val matrix = node.transform?.toComposeMatrix()
    if (matrix != null) {
        withTransform({ transform(matrix) }, drawBody)
    } else {
        drawBody()
    }
}
