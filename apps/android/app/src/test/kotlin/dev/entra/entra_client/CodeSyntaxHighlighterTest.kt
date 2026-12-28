package dev.entra.entra_client

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontStyle
import org.junit.Assert.*
import org.junit.Test

class CodeSyntaxHighlighterTest {
    private fun styleColorFor(highlighted: androidx.compose.ui.text.AnnotatedString, token: String): Color? {
        val index = highlighted.text.indexOf(token)
        assertTrue("Token '$token' not found in:\n${highlighted.text}", index >= 0)
        val end = index + token.length
        return highlighted.spanStyles.firstOrNull { it.start <= index && it.end >= end }?.item?.color
    }

    private fun styleFor(highlighted: androidx.compose.ui.text.AnnotatedString, token: String) =
        highlighted.text.indexOf(token).let { index ->
            assertTrue("Token '$token' not found", index >= 0)
            highlighted.spanStyles.firstOrNull { it.start <= index && it.end >= index + token.length }?.item
        }

    @Test fun darkAndLightPalettesMatchDesktopEightTokens() {
        val dark = syntaxPalette(dark = true)
        assertEquals(Color(0xFF141518), dark.background)
        assertEquals(Color(0xFFC792EA), dark.keyword)
        assertEquals(Color(0xFF8FD19E), dark.string)
        assertEquals(Color(0xFFF0B27A), dark.number)
        assertEquals(Color(0xFF8AB4F8), dark.function)
        assertEquals(Color(0xFF7DD3C8), dark.type)
        assertEquals(Color(0xFFE6C07B), dark.attr)
        assertEquals(Color(0xFF7F8694), dark.comment)
        assertEquals(Color(0xFF7CE38B), dark.addition)
        assertEquals(Color(0xFFF48771), dark.deletion)

        val light = syntaxPalette(dark = false)
        assertEquals(Color(0xFFF5F6F8), light.background)
        assertEquals(Color(0xFF7C3AED), light.keyword)
        assertEquals(Color(0xFF1B7A43), light.string)
        assertEquals(Color(0xFFB45309), light.number)
        assertEquals(Color(0xFF1A64B8), light.function)
        assertEquals(Color(0xFF0E7490), light.type)
        assertEquals(Color(0xFF9A5B13), light.attr)
        assertEquals(Color(0xFF6B7280), light.comment)
        assertEquals(Color(0xFF166534), light.addition)
        assertEquals(Color(0xFFB91C1C), light.deletion)
    }

    @Test fun kotlinHighlightsKeywordsStringsNumbersFunctionsTypesAttrsAndItalicComments() {
        val code = """
            // worker helper
            data class Worker(val id: Int)
            fun greet(name: String): Int {
                val msg = "hello"
                return msg.length + 42
            }
        """.trimIndent()
        val dark = syntaxPalette(true)
        val light = syntaxPalette(false)
        val resDark = highlightCode(code, "kt", dark = true)
        val resLight = highlightCode(code, "kotlin title=Worker.kt", dark = false)

        val commentStyle = styleFor(resDark, "// worker helper")
        assertEquals(dark.comment, commentStyle?.color)
        assertEquals(FontStyle.Italic, commentStyle?.fontStyle)
        assertEquals(light.comment, styleColorFor(resLight, "// worker helper"))
        assertEquals(FontStyle.Italic, styleFor(resLight, "// worker helper")?.fontStyle)

        assertEquals(dark.keyword, styleColorFor(resDark, "class"))
        assertEquals(dark.type, styleColorFor(resDark, "Worker"))
        assertEquals(dark.function, styleColorFor(resDark, "greet"))
        assertEquals(dark.string, styleColorFor(resDark, "\"hello\""))
        assertEquals(dark.attr, styleColorFor(resDark, "length"))
        assertEquals(dark.number, styleColorFor(resDark, "42"))

        assertEquals(light.keyword, styleColorFor(resLight, "fun"))
        assertEquals(light.string, styleColorFor(resLight, "\"hello\""))
        assertEquals(light.number, styleColorFor(resLight, "42"))
    }

    @Test fun diffHighlightsAdditionsDeletionsHeadersAndHunks() {
        val patch = """
            diff --git a/a.kt b/a.kt
            --- a/a.kt
            +++ b/a.kt
            @@ -1,2 +1,2 @@
            -val old = 1
            +val new = 2
        """.trimIndent()
        val dark = syntaxPalette(true)
        val light = syntaxPalette(false)
        val resDark = highlightCode(patch, "diff", dark = true)
        val resLight = highlightCode(patch, "patch", dark = false)

        assertEquals(dark.attr, styleColorFor(resDark, "+++ b/a.kt"))
        assertEquals(dark.function, styleColorFor(resDark, "@@ -1,2 +1,2 @@"))
        assertEquals(dark.deletion, styleColorFor(resDark, "-val old = 1"))
        assertEquals(dark.addition, styleColorFor(resDark, "+val new = 2"))

        assertEquals(light.deletion, styleColorFor(resLight, "-val old = 1"))
        assertEquals(light.addition, styleColorFor(resLight, "+val new = 2"))
    }

    @Test fun pythonRustTypeScriptJsonYamlTomlXmlCssSqlBashDockerAndMakeHighlightCleanly() {
        val dark = syntaxPalette(true)

        val py = highlightCode("# note\n@cache\ndef run(x):\n    return r\"raw\" # tail", "py", dark = true)
        assertEquals(dark.comment, styleColorFor(py, "# note"))
        assertEquals(dark.attr, styleColorFor(py, "@cache"))
        assertEquals(dark.keyword, styleColorFor(py, "def"))
        assertEquals(dark.function, styleColorFor(py, "run"))
        assertEquals(dark.string, styleColorFor(py, "r\"raw\""))

        val rs = highlightCode("pub fn parse<'a>(s: &'a str) -> Option<usize> { let c = 'x'; None }", "rs", dark = true)
        assertEquals(dark.keyword, styleColorFor(rs, "pub"))
        assertEquals(dark.function, styleColorFor(rs, "parse"))
        assertEquals(dark.type, styleColorFor(rs, "'a"))
        assertEquals(dark.string, styleColorFor(rs, "'x'"))

        val ts = highlightCode("export const count: number = 10; // ok\nconst tpl = `hi`;", "tsx", dark = true)
        assertEquals(dark.keyword, styleColorFor(ts, "export"))
        assertEquals(dark.type, styleColorFor(ts, "number"))
        assertEquals(dark.number, styleColorFor(ts, "10"))
        assertEquals(dark.string, styleColorFor(ts, "`hi`"))

        val jsonRes = highlightCode("{\"enabled\": true, \"name\": \"entra\", \"n\": 3}", "json", dark = true)
        assertEquals(dark.attr, styleColorFor(jsonRes, "\"enabled\""))
        assertEquals(dark.number, styleColorFor(jsonRes, "true"))
        assertEquals(dark.string, styleColorFor(jsonRes, "\"entra\""))
        assertEquals(dark.number, styleColorFor(jsonRes, "3"))
    }

    @Test fun yamlAndTomlAndXmlAndCssAndSqlAndBashAndDockerTokensMatch() {
        val dark = syntaxPalette(true)

        val yamlRes = highlightCode("retries: 3\nactive: true\nhost: \"mac\" # main", "yml", dark = true)
        assertEquals(dark.attr, styleColorFor(yamlRes, "retries"))
        assertEquals(dark.number, styleColorFor(yamlRes, "3"))
        assertEquals(dark.number, styleColorFor(yamlRes, "true"))
        assertEquals(dark.string, styleColorFor(yamlRes, "\"mac\""))
        assertEquals(dark.comment, styleColorFor(yamlRes, "# main"))

        val tomlRes = highlightCode("[server]\nport = 3192 # default\nname = \"entra\"", "toml", dark = true)
        assertEquals(dark.type, styleColorFor(tomlRes, "[server]"))
        assertEquals(dark.attr, styleColorFor(tomlRes, "port"))
        assertEquals(dark.number, styleColorFor(tomlRes, "3192"))
        assertEquals(dark.comment, styleColorFor(tomlRes, "# default"))

        val xmlRes = highlightCode("<!-- hi --><div class=\"box\">ok</div>", "html", dark = true)
        assertEquals(dark.comment, styleColorFor(xmlRes, "<!-- hi -->"))
        assertEquals(dark.keyword, styleColorFor(xmlRes, "div"))
        assertEquals(dark.attr, styleColorFor(xmlRes, "class"))
        assertEquals(dark.string, styleColorFor(xmlRes, "\"box\""))

        val cssRes = highlightCode(".pill { --bg: #141518; padding: 12px; }", "css", dark = true)
        assertEquals(dark.type, styleColorFor(cssRes, ".pill"))
        assertEquals(dark.attr, styleColorFor(cssRes, "--bg"))
        assertEquals(dark.number, styleColorFor(cssRes, "#141518"))
        assertEquals(dark.number, styleColorFor(cssRes, "12px"))

        val sqlRes = highlightCode("-- q\nSELECT id FROM users WHERE active = true;", "sql", dark = true)
        assertEquals(dark.comment, styleColorFor(sqlRes, "-- q"))
        assertEquals(dark.keyword, styleColorFor(sqlRes, "SELECT"))
        assertEquals(dark.number, styleColorFor(sqlRes, "true"))

        val shRes = highlightCode("#!/bin/sh\necho \"${'$'}HOME\"", "sh", dark = true)
        assertEquals(dark.comment, styleColorFor(shRes, "#!/bin/sh"))
        assertEquals(dark.keyword, styleColorFor(shRes, "echo"))
        assertEquals(dark.string, styleColorFor(shRes, "\"${'$'}HOME\""))

        val dockerRes = highlightCode("FROM node:24\n# setup\nRUN echo ok", "dockerfile", dark = true)
        assertEquals(dark.keyword, styleColorFor(dockerRes, "FROM"))
        assertEquals(dark.comment, styleColorFor(dockerRes, "# setup"))
        assertEquals(dark.keyword, styleColorFor(dockerRes, "RUN"))
    }

    @Test fun oversizeAndUnknownLanguagesDegradeToPlainText() {
        val over = "val x = 1\n".repeat((MAX_HIGHLIGHT_CHARS / 10) + 2)
        assertTrue(over.length > MAX_HIGHLIGHT_CHARS)
        val degraded = highlightCode(over, "kotlin", dark = true)
        assertEquals(over, degraded.text)
        assertTrue(degraded.spanStyles.isEmpty())

        val unknown = highlightCode("hello world 123", "brainfuck", dark = true)
        assertEquals("hello world 123", unknown.text)
        assertTrue(unknown.spanStyles.isEmpty())

        val blank = highlightCode("hello world", "", dark = true)
        assertTrue(blank.spanStyles.isEmpty())
    }

    @Test fun languageNormalizationAndFileNameMappingCoverAliases() {
        assertEquals("kotlin", normalizeCodeLanguage("KTS title=build.gradle.kts"))
        assertEquals("typescript", normalizeCodeLanguage("tsx"))
        assertEquals("bash", normalizeCodeLanguage("zsh"))
        assertEquals("yaml", normalizeCodeLanguage(".YML"))
        assertEquals("diff", normalizeCodeLanguage("patch"))
        assertNull(normalizeCodeLanguage("unknownlang"))
        assertEquals("dockerfile", languageForFileName("Dockerfile.prod"))
        assertEquals("makefile", languageForFileName("Makefile"))
        assertEquals("ini", languageForFileName(".env.local"))
        assertEquals("groovy", languageForFileName("build.gradle"))
        assertEquals("kotlin", languageForFileName("build.gradle.kts"))
        assertEquals("python", languageForFileName("/tmp/worker.py"))
        assertNull(languageForFileName("archive.bin"))
    }

    @Test fun highlightCodeLinesPreservesMultilineBlockComments() {
        val code = "/* line one\nline two */\nval ok = true"
        val lines = highlightCodeLines(code, "kotlin", dark = true)
        assertEquals(3, lines.size)
        val dark = syntaxPalette(true)
        assertEquals(dark.comment, lines[0].spanStyles.single().item.color)
        assertEquals(FontStyle.Italic, lines[0].spanStyles.single().item.fontStyle)
        assertEquals(dark.comment, lines[1].spanStyles.single().item.color)
        assertEquals(FontStyle.Italic, lines[1].spanStyles.single().item.fontStyle)
        assertEquals(dark.keyword, styleColorFor(lines[2], "val"))
    }
}
