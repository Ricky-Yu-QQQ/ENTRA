package dev.entra.entra_client

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontStyle
import java.util.Locale

internal const val MAX_HIGHLIGHT_CHARS = 12_000

internal data class SyntaxPalette(
    val background: Color,
    val plain: Color,
    val keyword: Color,
    val string: Color,
    val number: Color,
    val function: Color,
    val type: Color,
    val attr: Color,
    val comment: Color,
    val addition: Color,
    val deletion: Color,
)

internal fun syntaxPalette(dark: Boolean): SyntaxPalette = if (dark) {
    SyntaxPalette(
        background = Color(0xFF141518),
        plain = Color(0xFFDDDDE1),
        keyword = Color(0xFFC792EA),
        string = Color(0xFF8FD19E),
        number = Color(0xFFF0B27A),
        function = Color(0xFF8AB4F8),
        type = Color(0xFF7DD3C8),
        attr = Color(0xFFE6C07B),
        comment = Color(0xFF7F8694),
        addition = Color(0xFF7CE38B),
        deletion = Color(0xFFF48771),
    )
} else {
    SyntaxPalette(
        background = Color(0xFFF5F6F8),
        plain = Color(0xFF242428),
        keyword = Color(0xFF7C3AED),
        string = Color(0xFF1B7A43),
        number = Color(0xFFB45309),
        function = Color(0xFF1A64B8),
        type = Color(0xFF0E7490),
        attr = Color(0xFF9A5B13),
        comment = Color(0xFF6B7280),
        addition = Color(0xFF166534),
        deletion = Color(0xFFB91C1C),
    )
}

internal fun normalizeCodeLanguage(raw: String?): String? {
    val token = raw?.trim()?.substringBefore(' ')?.substringBefore('\t')
        ?.trimStart('.')?.lowercase(Locale.ROOT).orEmpty()
    if (token.isEmpty()) return null
    return when (token) {
        "kt", "kts", "kotlin" -> "kotlin"
        "java" -> "java"
        "ts", "tsx", "mts", "cts", "typescript" -> "typescript"
        "js", "jsx", "mjs", "cjs", "javascript" -> "javascript"
        "py", "pyi", "pyw", "python", "python3" -> "python"
        "rs", "rust" -> "rust"
        "go", "golang" -> "go"
        "c", "h" -> "c"
        "cpp", "c++", "cc", "cxx", "hpp", "hh", "hxx" -> "cpp"
        "cs", "c#", "csharp" -> "csharp"
        "swift" -> "swift"
        "dart" -> "dart"
        "rb", "ruby" -> "ruby"
        "php" -> "php"
        "sh", "bash", "shell", "zsh", "console", "fish" -> "bash"
        "sql", "sqlite", "postgres", "postgresql", "mysql" -> "sql"
        "json", "jsonc", "json5" -> "json"
        "yaml", "yml" -> "yaml"
        "toml" -> "toml"
        "xml", "html", "htm", "svg", "xhtml", "plist" -> "xml"
        "css", "scss", "sass", "less" -> "css"
        "diff", "patch" -> "diff"
        "md", "mdx", "markdown" -> "markdown"
        "dockerfile", "docker" -> "dockerfile"
        "makefile", "make", "mk" -> "makefile"
        "ini", "conf", "cfg", "properties", "env", "dotenv" -> "ini"
        "graphql", "gql" -> "graphql"
        "groovy", "gradle" -> "groovy"
        else -> null
    }
}

internal fun languageForFileName(fileName: String): String? {
    val base = fileName.substringAfterLast('/').substringAfterLast('\\').lowercase(Locale.ROOT)
    if (base.isEmpty()) return null
    when {
        base == "dockerfile" || base.startsWith("dockerfile.") -> return "dockerfile"
        base == "makefile" || base == "gnumakefile" -> return "makefile"
        base == ".env" || base.startsWith(".env.") -> return "ini"
        base == "cmakelists.txt" -> return null
        base == "build.gradle" || base == "settings.gradle" -> return "groovy"
        base == "build.gradle.kts" || base == "settings.gradle.kts" -> return "kotlin"
    }
    val dot = base.lastIndexOf('.')
    if (dot < 0 || dot == base.lastIndex) return null
    return normalizeCodeLanguage(base.substring(dot + 1))
}

internal fun highlightCode(code: String, language: String?, dark: Boolean): AnnotatedString {
    if (code.isEmpty() || code.length > MAX_HIGHLIGHT_CHARS) return AnnotatedString(code)
    val lang = normalizeCodeLanguage(language) ?: return AnnotatedString(code)
    val palette = syntaxPalette(dark)
    return buildAnnotatedString {
        append(code)
        val sink = StyleSink(this, palette, code.length)
        when (lang) {
            "diff" -> scanDiff(code, sink)
            "json" -> scanJson(code, sink)
            "yaml" -> scanYaml(code, sink)
            "toml" -> scanTomlOrIni(code, sink, isToml = true)
            "ini" -> scanTomlOrIni(code, sink, isToml = false)
            "xml" -> scanXml(code, sink)
            "css" -> scanCss(code, sink)
            "markdown" -> scanMarkdown(code, sink)
            else -> languageSpecs[lang]?.let { scanCode(code, it, sink) }
        }
    }
}

internal fun highlightCodeLines(code: String, language: String?, dark: Boolean): List<AnnotatedString> {
    if (code.isEmpty()) return listOf(AnnotatedString(""))
    val full = highlightCode(code, language, dark)
    val styles = full.spanStyles.sortedBy { it.start }
    val lines = mutableListOf<AnnotatedString>()
    var styleCursor = 0
    var lineStart = 0
    val total = full.length
    while (lineStart <= total) {
        val nl = full.text.indexOf('\n', lineStart)
        val lineEnd = if (nl < 0) total else nl
        val slice = full.text.substring(lineStart, lineEnd)
        while (styleCursor < styles.size && styles[styleCursor].end <= lineStart) {
            styleCursor++
        }
        val builder = AnnotatedString.Builder(slice)
        var scan = styleCursor
        while (scan < styles.size && styles[scan].start < lineEnd) {
            val range = styles[scan]
            val start = maxOf(range.start, lineStart) - lineStart
            val end = minOf(range.end, lineEnd) - lineStart
            if (start < end) {
                builder.addStyle(range.item, start, end)
            }
            scan++
        }
        lines.add(builder.toAnnotatedString())
        if (nl < 0) break
        lineStart = nl + 1
    }
    return lines
}

private enum class TokenKind {
    KEYWORD,
    STRING,
    NUMBER,
    FUNCTION,
    TYPE,
    ATTR,
    COMMENT,
    ADDITION,
    DELETION,
}

private class StyleSink(
    private val builder: AnnotatedString.Builder,
    palette: SyntaxPalette,
    private val maxLength: Int,
) {
    private val styles = arrayOf(
        SpanStyle(color = palette.keyword),
        SpanStyle(color = palette.string),
        SpanStyle(color = palette.number),
        SpanStyle(color = palette.function),
        SpanStyle(color = palette.type),
        SpanStyle(color = palette.attr),
        SpanStyle(color = palette.comment, fontStyle = FontStyle.Italic),
        SpanStyle(color = palette.addition),
        SpanStyle(color = palette.deletion),
    )

    private var lastEnd = 0

    fun add(kind: TokenKind, start: Int, end: Int) {
        val s = maxOf(start, lastEnd)
        val e = minOf(end, maxLength)
        if (s < e) {
            builder.addStyle(styles[kind.ordinal], s, e)
            lastEnd = e
        }
    }
}

private fun scanDiff(code: String, sink: StyleSink) {
    val len = code.length
    var i = 0
    while (i < len) {
        val nl = code.indexOf('\n', i)
        val end = if (nl < 0) len else nl
        if (i < end) {
            val line = code.substring(i, end)
            when {
                line.startsWith("+++") || line.startsWith("---") ||
                    line.startsWith("diff ") || line.startsWith("index ") -> sink.add(TokenKind.ATTR, i, end)
                line.startsWith("@@") -> {
                    val closing = line.indexOf("@@", 2)
                    val hunkEnd = if (closing > 0) i + closing + 2 else end
                    sink.add(TokenKind.FUNCTION, i, hunkEnd)
                }
                line.startsWith("+") -> sink.add(TokenKind.ADDITION, i, end)
                line.startsWith("-") -> sink.add(TokenKind.DELETION, i, end)
            }
        }
        i = if (nl < 0) len else nl + 1
    }
}

private fun scanJson(code: String, sink: StyleSink) {
    val len = code.length
    var i = 0
    while (i < len) {
        val c = code[i]
        when {
            c == '/' && i + 1 < len && code[i + 1] == '/' -> {
                val end = scanLineEnd(code, i + 2)
                sink.add(TokenKind.COMMENT, i, end)
                i = end
            }
            c == '/' && i + 1 < len && code[i + 1] == '*' -> {
                val end = scanBlockComment(code, i + 2)
                sink.add(TokenKind.COMMENT, i, end)
                i = end
            }
            c == '"' -> {
                val end = scanQuotedString(code, i, '"', multiline = false)
                val next = skipHorizontalWhitespace(code, end)
                val kind = if (next < len && code[next] == ':') TokenKind.ATTR else TokenKind.STRING
                sink.add(kind, i, end)
                i = end
            }
            c == '-' && i + 1 < len && code[i + 1].isDigit() || c.isDigit() -> {
                val end = scanNumber(code, i)
                sink.add(TokenKind.NUMBER, i, end)
                i = end
            }
            isIdentStart(c) -> {
                val end = scanIdentEnd(code, i + 1)
                val word = code.substring(i, end)
                if (word == "true" || word == "false" || word == "null") {
                    sink.add(TokenKind.NUMBER, i, end)
                }
                i = end
            }
            else -> i++
        }
    }
}

private fun scanYaml(code: String, sink: StyleSink) {
    val len = code.length
    var i = 0
    while (i < len) {
        val nl = code.indexOf('\n', i)
        val lineEnd = if (nl < 0) len else nl
        var pos = skipHorizontalWhitespace(code, i)
        if (pos < lineEnd) {
            if ((code.startsWith("---", pos) || code.startsWith("...", pos)) &&
                (pos + 3 == lineEnd || code[pos + 3].isWhitespace())
            ) {
                sink.add(TokenKind.KEYWORD, pos, pos + 3)
                pos += 3
            } else if (code[pos] == '-' && (pos + 1 == lineEnd || code[pos + 1].isWhitespace())) {
                sink.add(TokenKind.KEYWORD, pos, pos + 1)
                pos = skipHorizontalWhitespace(code, pos + 1)
            }
            if (pos < lineEnd && code[pos] == '#') {
                sink.add(TokenKind.COMMENT, pos, lineEnd)
                pos = lineEnd
            } else if (pos < lineEnd) {
                val keyEnd = findYamlKeyEnd(code, pos, lineEnd)
                if (keyEnd > pos) {
                    sink.add(TokenKind.ATTR, pos, keyEnd)
                    pos = keyEnd + 1
                }
            }
            while (pos < lineEnd) {
                val ch = code[pos]
                when {
                    ch == '#' && (pos == i || code[pos - 1].isWhitespace()) -> {
                        sink.add(TokenKind.COMMENT, pos, lineEnd)
                        pos = lineEnd
                    }
                    ch == '"' || ch == '\'' -> {
                        val end = scanQuotedString(code, pos, ch, multiline = false, escape = ch == '"', limit = lineEnd)
                        sink.add(TokenKind.STRING, pos, end)
                        pos = end
                    }
                    ch == '&' || ch == '*' -> {
                        var end = pos + 1
                        while (end < lineEnd && !code[end].isWhitespace() && code[end] !in ",[]{}:") end++
                        if (end > pos + 1) {
                            sink.add(TokenKind.TYPE, pos, end)
                            pos = end
                        } else pos++
                    }
                    ch == '!' && pos + 1 < lineEnd -> {
                        var end = pos + 1
                        while (end < lineEnd && !code[end].isWhitespace() && code[end] !in ",[]{}") end++
                        sink.add(TokenKind.TYPE, pos, end)
                        pos = end
                    }
                    (ch == '-' && pos + 1 < lineEnd && code[pos + 1].isDigit()) || ch.isDigit() -> {
                        val prevOk = pos == i || code[pos - 1].isWhitespace() || code[pos - 1] in ":,["
                        val end = scanNumber(code, pos)
                        val nextOk = end == lineEnd || code[end].isWhitespace() || code[end] in ",]#"
                        if (prevOk && nextOk) sink.add(TokenKind.NUMBER, pos, end)
                        pos = maxOf(end, pos + 1)
                    }
                    isIdentStart(ch) -> {
                        val prevOk = pos == i || code[pos - 1].isWhitespace() || code[pos - 1] in ":,["
                        val end = scanIdentEnd(code, pos + 1)
                        val word = code.substring(pos, end).lowercase(Locale.ROOT)
                        val nextOk = end == lineEnd || code[end].isWhitespace() || code[end] in ",]#"
                        if (prevOk && nextOk && word in yamlLiterals) {
                            sink.add(TokenKind.NUMBER, pos, end)
                        }
                        pos = end
                    }
                    else -> pos++
                }
            }
        }
        i = if (nl < 0) len else nl + 1
    }
}

private fun findYamlKeyEnd(code: String, start: Int, lineEnd: Int): Int {
    if (code[start] == '"' || code[start] == '\'') {
        val quoteEnd = scanQuotedString(code, start, code[start], multiline = false, escape = code[start] == '"', limit = lineEnd)
        val after = skipHorizontalWhitespace(code, quoteEnd)
        return if (after < lineEnd && code[after] == ':' && (after + 1 == lineEnd || code[after + 1].isWhitespace())) after else -1
    }
    var p = start
    while (p < lineEnd) {
        val c = code[p]
        if (c == ':' && (p + 1 == lineEnd || code[p + 1].isWhitespace())) {
            return if (p > start) p else -1
        }
        if (c == '#' || c == '{' || c == '[' || c == '"' || c == '\'') return -1
        p++
    }
    return -1
}

private fun scanTomlOrIni(code: String, sink: StyleSink, isToml: Boolean) {
    val len = code.length
    var i = 0
    while (i < len) {
        val c = code[i]
        when {
            c == '#' || (!isToml && c == ';') -> {
                val end = scanLineEnd(code, i + 1)
                sink.add(TokenKind.COMMENT, i, end)
                i = end
            }
            c == '[' && (i == 0 || code[i - 1] == '\n' || isLinePrefixWhitespace(code, i)) -> {
                val lineEnd = scanLineEnd(code, i)
                val close = code.indexOf(']', i + 1)
                if (close in (i + 1) until lineEnd) {
                    val end = if (close + 1 < lineEnd && code[close + 1] == ']') close + 2 else close + 1
                    sink.add(TokenKind.TYPE, i, end)
                    i = end
                } else i++
            }
            isToml && (code.startsWith("\"\"\"", i) || code.startsWith("'''", i)) -> {
                val q = if (code[i] == '"') "\"\"\"" else "'''"
                val end = scanTripleString(code, i, q, escape = code[i] == '"')
                sink.add(TokenKind.STRING, i, end)
                i = end
            }
            c == '"' || c == '\'' -> {
                val end = scanQuotedString(code, i, c, multiline = false, escape = c == '"')
                sink.add(TokenKind.STRING, i, end)
                i = end
            }
            (c == '-' && i + 1 < len && code[i + 1].isDigit()) || c.isDigit() -> {
                val end = scanNumber(code, i)
                sink.add(TokenKind.NUMBER, i, end)
                i = end
            }
            isIdentStart(c) -> {
                val end = scanIdentEnd(code, i + 1)
                val word = code.substring(i, end)
                val after = skipHorizontalWhitespace(code, end)
                when {
                    after < len && code[after] == '=' && isLinePrefixIdent(code, i) -> {
                        sink.add(TokenKind.ATTR, i, end)
                    }
                    word.lowercase(Locale.ROOT) in setOf("true", "false", "null", "inf", "nan") -> {
                        sink.add(TokenKind.NUMBER, i, end)
                    }
                }
                i = end
            }
            else -> i++
        }
    }
}

private fun scanXml(code: String, sink: StyleSink) {
    val len = code.length
    var i = 0
    while (i < len) {
        val c = code[i]
        when {
            code.startsWith("<!--", i) -> {
                val close = code.indexOf("-->", i + 4)
                val end = if (close < 0) len else close + 3
                sink.add(TokenKind.COMMENT, i, end)
                i = end
            }
            code.startsWith("<![CDATA[", i) -> {
                val close = code.indexOf("]]>", i + 9)
                val end = if (close < 0) len else close + 3
                sink.add(TokenKind.STRING, i, end)
                i = end
            }
            c == '<' && i + 1 < len && (code[i + 1] == '!' || code[i + 1] == '?') -> {
                val close = code.indexOf('>', i + 2)
                val end = if (close < 0) len else close + 1
                sink.add(TokenKind.KEYWORD, i, end)
                i = end
            }
            c == '<' -> {
                var pos = i + 1
                if (pos < len && code[pos] == '/') pos++
                val nameStart = pos
                while (pos < len && (code[pos].isLetterOrDigit() || code[pos] in "_:-.")) pos++
                if (pos > nameStart) {
                    val tagName = code.substring(nameStart, pos)
                    val kind = if (tagName[0].isUpperCase()) TokenKind.TYPE else TokenKind.KEYWORD
                    sink.add(kind, nameStart, pos)
                    i = scanXmlAttributes(code, pos, sink)
                } else i++
            }
            c == '&' -> {
                val semi = code.indexOf(';', i + 1)
                if (semi in (i + 2)..(i + 12) && code.substring(i + 1, semi).all { it.isLetterOrDigit() || it == '#' }) {
                    sink.add(TokenKind.NUMBER, i, semi + 1)
                    i = semi + 1
                } else i++
            }
            else -> i++
        }
    }
}

private fun scanXmlAttributes(code: String, start: Int, sink: StyleSink): Int {
    val len = code.length
    var i = start
    while (i < len) {
        val c = code[i]
        when {
            c == '>' -> return i + 1
            c == '/' && i + 1 < len && code[i + 1] == '>' -> return i + 2
            c == '"' || c == '\'' -> {
                val end = scanQuotedString(code, i, c, multiline = true, escape = false)
                sink.add(TokenKind.STRING, i, end)
                i = end
            }
            c.isLetter() || c == '_' || c == ':' -> {
                val end = scanXmlNameEnd(code, i + 1)
                sink.add(TokenKind.ATTR, i, end)
                i = end
            }
            else -> i++
        }
    }
    return len
}

private fun scanXmlNameEnd(code: String, start: Int): Int {
    var i = start
    while (i < code.length && (code[i].isLetterOrDigit() || code[i] in "_:-.")) i++
    return i
}

private fun scanCss(code: String, sink: StyleSink) {
    val len = code.length
    var i = 0
    var braceDepth = 0
    while (i < len) {
        val c = code[i]
        when {
            c == '/' && i + 1 < len && code[i + 1] == '*' -> {
                val end = scanBlockComment(code, i + 2)
                sink.add(TokenKind.COMMENT, i, end)
                i = end
            }
            c == '/' && i + 1 < len && code[i + 1] == '/' -> {
                val end = scanLineEnd(code, i + 2)
                sink.add(TokenKind.COMMENT, i, end)
                i = end
            }
            c == '{' -> { braceDepth++; i++ }
            c == '}' -> { if (braceDepth > 0) braceDepth--; i++ }
            c == '"' || c == '\'' -> {
                val end = scanQuotedString(code, i, c, multiline = false)
                sink.add(TokenKind.STRING, i, end)
                i = end
            }
            c == '@' -> {
                var end = i + 1
                while (end < len && (code[end].isLetterOrDigit() || code[end] in "-_")) end++
                sink.add(TokenKind.KEYWORD, i, end)
                i = maxOf(end, i + 1)
            }
            c == '#' && i + 1 < len && isHexDigit(code[i + 1]) -> {
                var end = i + 1
                while (end < len && isHexDigit(code[end])) end++
                sink.add(TokenKind.NUMBER, i, end)
                i = end
            }
            c == '-' && i + 1 < len && code[i + 1] == '-' && isIdentStartOrHyphen(code, i + 2) -> {
                val end = scanCssIdentEnd(code, i + 2)
                sink.add(TokenKind.ATTR, i, end)
                i = end
            }
            (c == '.' && i + 1 < len && code[i + 1].isLetter() && braceDepth == 0) -> {
                val end = scanCssIdentEnd(code, i + 1)
                sink.add(TokenKind.TYPE, i, end)
                i = end
            }
            c == ':' && i + 1 < len && (code[i + 1].isLetter() || code[i + 1] == ':') && braceDepth == 0 -> {
                var end = i + 1
                if (code[end] == ':') end++
                end = scanCssIdentEnd(code, end)
                sink.add(TokenKind.KEYWORD, i, end)
                i = end
            }
            c.isDigit() || (c == '.' && i + 1 < len && code[i + 1].isDigit()) -> {
                var end = scanNumber(code, i)
                while (end < len && (code[end].isLetter() || code[end] == '%')) end++
                sink.add(TokenKind.NUMBER, i, end)
                i = end
            }
            isIdentStart(c) -> {
                val end = scanCssIdentEnd(code, i + 1)
                val next = skipHorizontalWhitespace(code, end)
                when {
                    next < len && code[next] == '(' -> sink.add(TokenKind.FUNCTION, i, end)
                    braceDepth > 0 && next < len && code[next] == ':' -> sink.add(TokenKind.ATTR, i, end)
                    code.substring(i, end).lowercase(Locale.ROOT) in cssKeywords -> sink.add(TokenKind.KEYWORD, i, end)
                }
                i = end
            }
            else -> i++
        }
    }
}

private fun scanMarkdown(code: String, sink: StyleSink) {
    val len = code.length
    var i = 0
    while (i < len) {
        val nl = code.indexOf('\n', i)
        val lineEnd = if (nl < 0) len else nl
        var pos = skipHorizontalWhitespace(code, i)
        if (pos < lineEnd) {
            when {
                code[pos] == '#' -> sink.add(TokenKind.FUNCTION, pos, lineEnd)
                code[pos] == '>' -> sink.add(TokenKind.COMMENT, pos, lineEnd)
                code.startsWith("```", pos) || code.startsWith("~~~", pos) -> sink.add(TokenKind.STRING, pos, lineEnd)
                else -> {
                    if ((code[pos] == '-' || code[pos] == '*' || code[pos] == '+') &&
                        pos + 1 < lineEnd && code[pos + 1].isWhitespace()
                    ) {
                        sink.add(TokenKind.KEYWORD, pos, pos + 1)
                        pos++
                    } else if (code[pos].isDigit()) {
                        var d = pos
                        while (d < lineEnd && code[d].isDigit()) d++
                        if (d < lineEnd && code[d] == '.' && d + 1 < lineEnd && code[d + 1].isWhitespace()) {
                            sink.add(TokenKind.KEYWORD, pos, d + 1)
                            pos = d + 1
                        }
                    }
                    while (pos < lineEnd) {
                        if (code[pos] == '`') {
                            val close = code.indexOf('`', pos + 1)
                            if (close in (pos + 1) until lineEnd) {
                                sink.add(TokenKind.STRING, pos, close + 1)
                                pos = close + 1
                            } else pos++
                        } else pos++
                    }
                }
            }
        }
        i = if (nl < 0) len else nl + 1
    }
}

private data class LanguageSpec(
    val keywords: Set<String>,
    val literals: Set<String>,
    val builtinTypes: Set<String> = emptySet(),
    val slashComments: Boolean = true,
    val hashComments: Boolean = false,
    val dashDashComments: Boolean = false,
    val blockComments: Boolean = true,
    val tripleQuotes: Boolean = false,
    val backtickStrings: Boolean = false,
    val singleQuoteStrings: Boolean = true,
    val singleQuoteLifetime: Boolean = false,
    val dollarVars: Boolean = false,
    val preprocessor: Boolean = false,
    val annotations: Boolean = false,
    val caseInsensitiveKeywords: Boolean = false,
    val funcDeclKeywords: Set<String> = emptySet(),
    val typeDeclKeywords: Set<String> = emptySet(),
    val stringPrefixes: Set<Char> = emptySet(),
    val pascalTypes: Boolean = true,
)

private fun scanCode(code: String, spec: LanguageSpec, sink: StyleSink) {
    val len = code.length
    var i = 0
    var expectDecl: TokenKind? = null
    var afterDot = false
    while (i < len) {
        val c = code[i]
        when {
            spec.slashComments && c == '/' && i + 1 < len && code[i + 1] == '/' -> {
                val end = scanLineEnd(code, i + 2)
                sink.add(TokenKind.COMMENT, i, end)
                i = end
                afterDot = false
            }
            spec.blockComments && c == '/' && i + 1 < len && code[i + 1] == '*' -> {
                val end = scanBlockComment(code, i + 2)
                sink.add(TokenKind.COMMENT, i, end)
                i = end
                afterDot = false
            }
            spec.hashComments && c == '#' && !isRustAttribute(spec, code, i) -> {
                val end = scanLineEnd(code, i + 1)
                sink.add(TokenKind.COMMENT, i, end)
                i = end
                afterDot = false
            }
            spec.dashDashComments && c == '-' && i + 1 < len && code[i + 1] == '-' -> {
                val end = scanLineEnd(code, i + 2)
                sink.add(TokenKind.COMMENT, i, end)
                i = end
                afterDot = false
            }
            spec.preprocessor && c == '#' && isLinePrefixWhitespace(code, i) -> {
                var end = i + 1
                end = skipHorizontalWhitespace(code, end)
                val wordEnd = scanIdentEnd(code, end)
                sink.add(TokenKind.KEYWORD, i, maxOf(wordEnd, i + 1))
                i = maxOf(wordEnd, i + 1)
                expectDecl = null
                afterDot = false
            }
            spec.singleQuoteLifetime && c == '#' && i + 1 < len && code[i + 1] == '[' -> {
                val close = code.indexOf(']', i + 2)
                val end = if (close < 0) len else close + 1
                sink.add(TokenKind.ATTR, i, end)
                i = end
                afterDot = false
            }
            spec.annotations && c == '@' && i + 1 < len && isIdentStart(code[i + 1]) -> {
                val end = scanIdentEnd(code, i + 1)
                sink.add(TokenKind.ATTR, i, end)
                i = end
                afterDot = false
            }
            spec.dollarVars && c == '$' && i + 1 < len && (code[i + 1] == '{' || isIdentStart(code[i + 1])) -> {
                val end = if (code[i + 1] == '{') {
                    val close = code.indexOf('}', i + 2)
                    if (close < 0) len else close + 1
                } else {
                    scanIdentEnd(code, i + 1)
                }
                sink.add(TokenKind.ATTR, i, end)
                i = end
                afterDot = false
            }
            spec.tripleQuotes && (code.startsWith("\"\"\"", i) || code.startsWith("'''", i)) -> {
                val q = if (code[i] == '"') "\"\"\"" else "'''"
                val end = scanTripleString(code, i, q, escape = true)
                sink.add(TokenKind.STRING, i, end)
                i = end
                expectDecl = null
                afterDot = false
            }
            c == '"' -> {
                val end = scanQuotedString(code, i, '"', multiline = false)
                sink.add(TokenKind.STRING, i, end)
                i = end
                expectDecl = null
                afterDot = false
            }
            spec.backtickStrings && c == '`' -> {
                val end = scanQuotedString(code, i, '`', multiline = true)
                sink.add(TokenKind.STRING, i, end)
                i = end
                expectDecl = null
                afterDot = false
            }
            spec.singleQuoteStrings && c == '\'' -> {
                if (spec.singleQuoteLifetime && isRustLifetime(code, i)) {
                    val end = scanIdentEnd(code, i + 1)
                    sink.add(TokenKind.TYPE, i, end)
                    i = end
                } else {
                    val end = scanQuotedString(code, i, '\'', multiline = false)
                    sink.add(TokenKind.STRING, i, end)
                    i = end
                }
                expectDecl = null
                afterDot = false
            }
            c.isDigit() -> {
                val end = scanNumber(code, i)
                sink.add(TokenKind.NUMBER, i, end)
                i = end
                expectDecl = null
                afterDot = false
            }
            isIdentStart(c) -> {
                val prefixEnd = if (c.lowercaseChar() in spec.stringPrefixes) {
                    val afterPrefix = scanStringPrefixQuote(code, i, spec.tripleQuotes)
                    if (afterPrefix > i) afterPrefix else -1
                } else -1
                if (prefixEnd > i) {
                    val q = code[prefixEnd]
                    val end = if (spec.tripleQuotes && (code.startsWith("\"\"\"", prefixEnd) || code.startsWith("'''", prefixEnd))) {
                        scanTripleString(code, prefixEnd, if (q == '"') "\"\"\"" else "'''", escape = c.lowercaseChar() != 'r')
                    } else {
                        scanQuotedString(code, prefixEnd, q, multiline = false, escape = c.lowercaseChar() != 'r')
                    }
                    sink.add(TokenKind.STRING, i, end)
                    i = end
                    expectDecl = null
                    afterDot = false
                } else {
                    val end = scanIdentEnd(code, i + 1)
                    val word = code.substring(i, end)
                    val lookup = if (spec.caseInsensitiveKeywords) word.lowercase(Locale.ROOT) else word
                    val next = skipHorizontalWhitespace(code, end)
                    val followedByParen = next < len && code[next] == '('
                    when {
                        expectDecl != null -> {
                            sink.add(expectDecl, i, end)
                            expectDecl = null
                        }
                        afterDot -> {
                            sink.add(if (followedByParen) TokenKind.FUNCTION else TokenKind.ATTR, i, end)
                        }
                        lookup in spec.keywords -> {
                            sink.add(TokenKind.KEYWORD, i, end)
                            expectDecl = when (lookup) {
                                in spec.funcDeclKeywords -> TokenKind.FUNCTION
                                in spec.typeDeclKeywords -> TokenKind.TYPE
                                else -> null
                            }
                        }
                        lookup in spec.literals -> sink.add(TokenKind.NUMBER, i, end)
                        lookup in spec.builtinTypes -> sink.add(TokenKind.TYPE, i, end)
                        followedByParen -> sink.add(TokenKind.FUNCTION, i, end)
                        spec.pascalTypes && word[0].isUpperCase() && word.any(Char::isLowerCase) -> sink.add(TokenKind.TYPE, i, end)
                    }
                    afterDot = false
                    i = end
                }
            }
            c == '.' -> {
                afterDot = true
                i++
            }
            c.isWhitespace() -> i++
            else -> {
                afterDot = false
                if (c != '?' && c != '*' && c != '&') expectDecl = null
                i++
            }
        }
    }
}

private fun isRustAttribute(spec: LanguageSpec, code: String, index: Int): Boolean =
    spec.singleQuoteLifetime && index + 1 < code.length && code[index + 1] == '['

private fun isRustLifetime(code: String, quoteIndex: Int): Boolean {
    val len = code.length
    if (quoteIndex + 1 >= len) return false
    val first = code[quoteIndex + 1]
    if (!isIdentStart(first)) return false
    if (first == 's' && code.startsWith("'static", quoteIndex) &&
        (quoteIndex + 7 >= len || !isIdentPart(code[quoteIndex + 7]))
    ) return true
    var p = quoteIndex + 1
    while (p < len && isIdentPart(code[p])) p++
    // If immediately followed by closing quote, it's a char literal like 'a'
    return p >= len || code[p] != '\''
}

private fun scanStringPrefixQuote(code: String, start: Int, tripleQuotes: Boolean): Int {
    var p = start
    val max = minOf(start + 2, code.length)
    while (p < max && code[p].lowercaseChar() in "rfbu") p++
    if (p < code.length && (code[p] == '"' || code[p] == '\'')) {
        if (tripleQuotes || code[p] == '"' || code[p] == '\'') return p
    }
    return -1
}

private fun scanLineEnd(code: String, start: Int): Int {
    val nl = code.indexOf('\n', start)
    return if (nl < 0) code.length else nl
}

private fun scanBlockComment(code: String, start: Int): Int {
    val close = code.indexOf("*/", start)
    return if (close < 0) code.length else close + 2
}

private fun scanQuotedString(
    code: String,
    start: Int,
    quote: Char,
    multiline: Boolean,
    escape: Boolean = true,
    limit: Int = code.length,
): Int {
    var i = start + 1
    while (i < limit) {
        val c = code[i]
        if (!multiline && c == '\n') return i
        if (escape && c == '\\' && i + 1 < limit) {
            i += 2
            continue
        }
        if (c == quote) return i + 1
        i++
    }
    return limit
}

private fun scanTripleString(code: String, start: Int, delim: String, escape: Boolean): Int {
    val len = code.length
    var i = start + delim.length
    while (i < len) {
        if (escape && code[i] == '\\' && i + 1 < len) {
            i += 2
            continue
        }
        if (code.startsWith(delim, i)) return i + delim.length
        i++
    }
    return len
}

private fun scanNumber(code: String, start: Int): Int {
    val len = code.length
    var i = start
    if (i < len && code[i] == '-') i++
    if (i + 1 < len && code[i] == '0' && code[i + 1] in "xXbBoO") {
        i += 2
        while (i < len && (code[i].isLetterOrDigit() || code[i] == '_')) i++
        return i
    }
    while (i < len && (code[i].isDigit() || code[i] == '_')) i++
    if (i + 1 < len && code[i] == '.' && code[i + 1].isDigit()) {
        i++
        while (i < len && (code[i].isDigit() || code[i] == '_')) i++
    }
    if (i < len && (code[i] == 'e' || code[i] == 'E')) {
        var exp = i + 1
        if (exp < len && (code[exp] == '+' || code[exp] == '-')) exp++
        if (exp < len && code[exp].isDigit()) {
            i = exp
            while (i < len && (code[i].isDigit() || code[i] == '_')) i++
        }
    }
    while (i < len && code[i] in "uUlLfFdDi") i++
    return i
}

private fun skipHorizontalWhitespace(code: String, start: Int): Int {
    var i = start
    while (i < code.length && (code[i] == ' ' || code[i] == '\t' || code[i] == '\r')) i++
    return i
}

private fun isLinePrefixWhitespace(code: String, index: Int): Boolean {
    var p = index - 1
    while (p >= 0 && code[p] != '\n') {
        if (code[p] != ' ' && code[p] != '\t') return false
        p--
    }
    return true
}

private fun isLinePrefixIdent(code: String, index: Int): Boolean = isLinePrefixWhitespace(code, index)

private fun isIdentStart(c: Char): Boolean = c.isLetter() || c == '_'
private fun isIdentStartOrHyphen(code: String, index: Int): Boolean =
    index < code.length && (code[index].isLetterOrDigit() || code[index] == '_' || code[index] == '-')
private fun isIdentPart(c: Char): Boolean = c.isLetterOrDigit() || c == '_'
private fun isHexDigit(c: Char): Boolean = c in '0'..'9' || c in 'a'..'f' || c in 'A'..'F'

private fun scanIdentEnd(code: String, start: Int): Int {
    var i = start
    while (i < code.length && isIdentPart(code[i])) i++
    return i
}

private fun scanCssIdentEnd(code: String, start: Int): Int {
    var i = start
    while (i < code.length && (code[i].isLetterOrDigit() || code[i] == '_' || code[i] == '-')) i++
    return i
}

private val yamlLiterals = setOf("true", "false", "null", "yes", "no", "on", "off")
private val cssKeywords = setOf(
    "important", "inherit", "initial", "unset", "none", "auto", "solid", "flex", "grid",
    "block", "inline", "relative", "absolute", "fixed", "sticky", "hidden", "visible",
    "and", "or", "not", "screen", "prefers-color-scheme", "prefers-reduced-motion",
)

private val kotlinSpec = LanguageSpec(
    keywords = setOf(
        "package", "import", "as", "class", "interface", "object", "fun", "val", "var",
        "typealias", "constructor", "init", "this", "super", "if", "else", "when", "for",
        "while", "do", "try", "catch", "finally", "throw", "return", "break", "continue",
        "in", "is", "by", "get", "set", "private", "protected", "public", "internal",
        "open", "final", "abstract", "override", "sealed", "data", "enum", "inline",
        "suspend", "companion", "const", "lateinit", "operator", "infix", "tailrec",
        "crossinline", "noinline", "reified", "vararg", "expect", "actual", "annotation",
    ),
    literals = setOf("true", "false", "null"),
    builtinTypes = setOf(
        "Int", "Long", "Short", "Byte", "Double", "Float", "Boolean", "Char", "String",
        "Unit", "Any", "Nothing", "List", "MutableList", "Map", "MutableMap", "Set",
        "MutableSet", "Pair", "Triple", "Array", "ByteArray",
    ),
    tripleQuotes = true,
    annotations = true,
    funcDeclKeywords = setOf("fun"),
    typeDeclKeywords = setOf("class", "interface", "object", "enum", "typealias"),
)

private val javaSpec = LanguageSpec(
    keywords = setOf(
        "package", "import", "class", "interface", "enum", "record", "extends", "implements",
        "public", "private", "protected", "static", "final", "abstract", "synchronized",
        "volatile", "transient", "native", "default", "void", "new", "this", "super",
        "if", "else", "switch", "case", "for", "while", "do", "try", "catch", "finally",
        "throw", "throws", "return", "break", "continue", "instanceof", "var",
    ),
    literals = setOf("true", "false", "null"),
    builtinTypes = setOf("int", "long", "short", "byte", "double", "float", "boolean", "char", "String", "Object", "List", "Map", "Set"),
    annotations = true,
    typeDeclKeywords = setOf("class", "interface", "enum", "record"),
)

private val jsKeywords = setOf(
    "import", "export", "from", "default", "as", "function", "const", "let", "var",
    "class", "extends", "implements", "interface", "type", "enum", "namespace", "module",
    "declare", "public", "private", "protected", "readonly", "static", "abstract",
    "override", "async", "await", "return", "if", "else", "switch", "case", "for", "of",
    "in", "while", "do", "try", "catch", "finally", "throw", "new", "this", "super",
    "typeof", "instanceof", "keyof", "void", "delete", "yield", "break", "continue",
    "satisfies", "infer", "extends", "function", "get", "set", "constructor",
)

private val jsSpec = LanguageSpec(
    keywords = jsKeywords,
    literals = setOf("true", "false", "null", "undefined", "NaN", "Infinity"),
    builtinTypes = setOf("string", "number", "boolean", "symbol", "bigint", "unknown", "never", "any", "object", "Promise", "Array", "Record", "Map", "Set"),
    backtickStrings = true,
    annotations = true,
    funcDeclKeywords = setOf("function"),
    typeDeclKeywords = setOf("class", "interface", "type", "enum"),
)

private val pythonSpec = LanguageSpec(
    keywords = setOf(
        "and", "as", "assert", "async", "await", "break", "class", "continue", "def",
        "del", "elif", "else", "except", "finally", "for", "from", "global", "if",
        "import", "in", "is", "lambda", "match", "case", "nonlocal", "not", "or",
        "pass", "raise", "return", "try", "while", "with", "yield", "self", "cls",
    ),
    literals = setOf("True", "False", "None"),
    builtinTypes = setOf("int", "float", "str", "bool", "bytes", "list", "dict", "set", "tuple", "object", "Any", "Optional"),
    slashComments = false,
    blockComments = false,
    hashComments = true,
    tripleQuotes = true,
    annotations = true,
    stringPrefixes = setOf('r', 'f', 'b', 'u'),
    funcDeclKeywords = setOf("def"),
    typeDeclKeywords = setOf("class"),
)

private val rustSpec = LanguageSpec(
    keywords = setOf(
        "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else",
        "enum", "extern", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod",
        "move", "mut", "pub", "ref", "return", "self", "Self", "static", "struct", "super",
        "trait", "type", "unsafe", "use", "where", "while",
    ),
    literals = setOf("true", "false"),
    builtinTypes = setOf(
        "i8", "i16", "i32", "i64", "i128", "isize", "u8", "u16", "u32", "u64", "u128",
        "usize", "f32", "f64", "bool", "char", "str", "String", "Vec", "Option", "Result", "Box",
    ),
    singleQuoteLifetime = true,
    funcDeclKeywords = setOf("fn"),
    typeDeclKeywords = setOf("struct", "enum", "trait", "type"),
)

private val goSpec = LanguageSpec(
    keywords = setOf(
        "break", "case", "chan", "const", "continue", "default", "defer", "else",
        "fallthrough", "for", "func", "go", "goto", "if", "import", "interface", "map",
        "package", "range", "return", "select", "struct", "switch", "type", "var",
    ),
    literals = setOf("true", "false", "nil", "iota"),
    builtinTypes = setOf(
        "bool", "byte", "complex64", "complex128", "error", "float32", "float64", "int",
        "int8", "int16", "int32", "int64", "rune", "string", "uint", "uint8", "uint16",
        "uint32", "uint64", "uintptr", "any",
    ),
    backtickStrings = true,
    funcDeclKeywords = setOf("func"),
    typeDeclKeywords = setOf("type"),
)

private val cSpec = LanguageSpec(
    keywords = setOf(
        "auto", "break", "case", "const", "continue", "default", "do", "else", "enum",
        "extern", "for", "goto", "if", "inline", "register", "restrict", "return",
        "sizeof", "static", "struct", "switch", "typedef", "union", "volatile", "while",
    ),
    literals = setOf("NULL", "true", "false"),
    builtinTypes = setOf("void", "char", "short", "int", "long", "float", "double", "signed", "unsigned", "bool", "size_t", "uint8_t", "uint32_t", "int32_t", "int64_t"),
    preprocessor = true,
    typeDeclKeywords = setOf("struct", "enum", "union"),
)

private val cppSpec = cSpec.copy(
    keywords = cSpec.keywords + setOf(
        "class", "namespace", "template", "typename", "using", "public", "private",
        "protected", "virtual", "override", "final", "constexpr", "consteval", "noexcept",
        "new", "delete", "this", "try", "catch", "throw", "operator", "explicit", "mutable",
    ),
    literals = setOf("nullptr", "true", "false", "NULL"),
    builtinTypes = cSpec.builtinTypes + setOf("string", "vector", "map", "unique_ptr", "shared_ptr", "optional", "auto"),
    typeDeclKeywords = setOf("class", "struct", "enum", "union", "namespace"),
)

private val csharpSpec = LanguageSpec(
    keywords = setOf(
        "using", "namespace", "class", "struct", "interface", "record", "enum", "public",
        "private", "protected", "internal", "static", "readonly", "const", "override",
        "virtual", "abstract", "sealed", "async", "await", "var", "new", "this", "base",
        "if", "else", "switch", "case", "for", "foreach", "in", "while", "do", "try",
        "catch", "finally", "throw", "return", "break", "continue", "yield", "is", "as",
    ),
    literals = setOf("true", "false", "null"),
    builtinTypes = setOf("void", "bool", "byte", "char", "decimal", "double", "float", "int", "long", "object", "short", "string", "Task"),
    annotations = true,
    typeDeclKeywords = setOf("class", "struct", "interface", "record", "enum"),
)

private val swiftSpec = LanguageSpec(
    keywords = setOf(
        "import", "class", "struct", "enum", "protocol", "extension", "func", "let", "var",
        "init", "deinit", "self", "Self", "super", "if", "else", "guard", "switch", "case",
        "default", "for", "in", "while", "repeat", "return", "break", "continue", "throw",
        "throws", "rethrows", "try", "catch", "do", "defer", "async", "await", "actor",
        "private", "fileprivate", "internal", "public", "open", "static", "override", "mutating",
        "associatedtype", "typealias", "where", "as", "is",
    ),
    literals = setOf("true", "false", "nil"),
    builtinTypes = setOf("Int", "Double", "Float", "Bool", "String", "Character", "Void", "Any", "Array", "Dictionary", "Set", "Optional"),
    tripleQuotes = true,
    annotations = true,
    funcDeclKeywords = setOf("func"),
    typeDeclKeywords = setOf("class", "struct", "enum", "protocol", "typealias", "actor"),
)

private val dartSpec = LanguageSpec(
    keywords = setOf(
        "import", "export", "library", "part", "class", "mixin", "enum", "extension",
        "extends", "implements", "with", "final", "const", "var", "late", "static",
        "abstract", "override", "async", "await", "yield", "return", "if", "else",
        "switch", "case", "default", "for", "in", "while", "do", "try", "catch",
        "finally", "throw", "rethrow", "new", "this", "super", "required", "typedef",
    ),
    literals = setOf("true", "false", "null"),
    builtinTypes = setOf("void", "int", "double", "num", "bool", "String", "dynamic", "Object", "List", "Map", "Set", "Future", "Stream"),
    tripleQuotes = true,
    annotations = true,
    typeDeclKeywords = setOf("class", "mixin", "enum", "typedef"),
)

private val rubySpec = LanguageSpec(
    keywords = setOf(
        "def", "end", "class", "module", "if", "elsif", "else", "unless", "case", "when",
        "while", "until", "for", "in", "do", "begin", "rescue", "ensure", "raise", "return",
        "yield", "self", "super", "require", "include", "extend", "attr_reader", "attr_writer",
        "attr_accessor", "and", "or", "not", "then",
    ),
    literals = setOf("true", "false", "nil"),
    slashComments = false,
    blockComments = false,
    hashComments = true,
    funcDeclKeywords = setOf("def"),
    typeDeclKeywords = setOf("class", "module"),
)

private val phpSpec = LanguageSpec(
    keywords = setOf(
        "namespace", "use", "class", "interface", "trait", "enum", "extends", "implements",
        "function", "fn", "public", "private", "protected", "static", "final", "abstract",
        "const", "readonly", "return", "if", "elseif", "else", "switch", "case", "default",
        "for", "foreach", "as", "while", "do", "try", "catch", "finally", "throw", "new",
        "echo", "match", "break", "continue",
    ),
    literals = setOf("true", "false", "null"),
    builtinTypes = setOf("int", "float", "string", "bool", "array", "object", "void", "mixed", "self"),
    hashComments = true,
    dollarVars = true,
    funcDeclKeywords = setOf("function"),
    typeDeclKeywords = setOf("class", "interface", "trait", "enum"),
)

private val bashSpec = LanguageSpec(
    keywords = setOf(
        "if", "then", "elif", "else", "fi", "for", "in", "while", "until", "do", "done",
        "case", "esac", "function", "select", "return", "exit", "export", "local", "readonly",
        "declare", "unset", "source", "echo", "printf", "cd", "pwd", "set", "trap", "exec",
    ),
    literals = setOf("true", "false"),
    slashComments = false,
    blockComments = false,
    hashComments = true,
    backtickStrings = true,
    dollarVars = true,
    pascalTypes = false,
    funcDeclKeywords = setOf("function"),
)

private val sqlSpec = LanguageSpec(
    keywords = setOf(
        "select", "from", "where", "insert", "into", "values", "update", "set", "delete",
        "create", "alter", "drop", "table", "index", "view", "trigger", "primary", "key",
        "foreign", "references", "unique", "not", "and", "or", "join", "inner", "left",
        "right", "full", "outer", "on", "as", "group", "by", "order", "having", "limit",
        "offset", "union", "all", "distinct", "case", "when", "then", "else", "end",
        "exists", "in", "is", "like", "between", "asc", "desc", "begin", "commit", "rollback",
        "with", "returning", "conflict", "do", "nothing",
    ),
    literals = setOf("null", "true", "false"),
    builtinTypes = setOf("int", "integer", "bigint", "text", "varchar", "boolean", "real", "blob", "timestamp", "json", "jsonb", "uuid"),
    slashComments = false,
    dashDashComments = true,
    caseInsensitiveKeywords = true,
    pascalTypes = false,
)

private val dockerfileSpec = LanguageSpec(
    keywords = setOf(
        "from", "run", "cmd", "label", "maintainer", "expose", "env", "add", "copy",
        "entrypoint", "volume", "user", "workdir", "arg", "onbuild", "stopsignal",
        "healthcheck", "shell", "as",
    ),
    literals = emptySet(),
    slashComments = false,
    blockComments = false,
    hashComments = true,
    dollarVars = true,
    caseInsensitiveKeywords = true,
    pascalTypes = false,
)

private val makefileSpec = LanguageSpec(
    keywords = setOf(
        "ifeq", "ifneq", "ifdef", "ifndef", "else", "endif", "include", "export",
        "unexport", "override", "define", "endef", "vpath",
    ),
    literals = emptySet(),
    slashComments = false,
    blockComments = false,
    hashComments = true,
    dollarVars = true,
    pascalTypes = false,
)

private val graphqlSpec = LanguageSpec(
    keywords = setOf(
        "query", "mutation", "subscription", "fragment", "on", "type", "interface",
        "union", "enum", "input", "scalar", "schema", "extend", "implements", "directive",
    ),
    literals = setOf("true", "false", "null"),
    builtinTypes = setOf("Int", "Float", "String", "Boolean", "ID"),
    slashComments = false,
    blockComments = false,
    hashComments = true,
    tripleQuotes = true,
    annotations = true,
    typeDeclKeywords = setOf("type", "interface", "union", "enum", "input"),
)

private val groovySpec = LanguageSpec(
    keywords = setOf(
        "import", "package", "class", "interface", "trait", "enum", "def", "val", "var",
        "final", "static", "public", "private", "protected", "if", "else", "switch",
        "case", "for", "in", "while", "try", "catch", "finally", "throw", "return",
        "new", "this", "super", "as", "instanceof", "plugins", "dependencies", "android",
        "repositories", "tasks", "implementation", "testImplementation",
    ),
    literals = setOf("true", "false", "null"),
    builtinTypes = setOf("String", "Integer", "Long", "Boolean", "List", "Map", "File"),
    tripleQuotes = true,
    annotations = true,
    funcDeclKeywords = setOf("def"),
    typeDeclKeywords = setOf("class", "interface", "trait", "enum"),
)

private val languageSpecs = mapOf(
    "kotlin" to kotlinSpec,
    "java" to javaSpec,
    "typescript" to jsSpec,
    "javascript" to jsSpec,
    "python" to pythonSpec,
    "rust" to rustSpec,
    "go" to goSpec,
    "c" to cSpec,
    "cpp" to cppSpec,
    "csharp" to csharpSpec,
    "swift" to swiftSpec,
    "dart" to dartSpec,
    "ruby" to rubySpec,
    "php" to phpSpec,
    "bash" to bashSpec,
    "sql" to sqlSpec,
    "dockerfile" to dockerfileSpec,
    "makefile" to makefileSpec,
    "graphql" to graphqlSpec,
    "groovy" to groovySpec,
)
