package dev.entra.entra_client

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import org.commonmark.node.FencedCodeBlock
import org.junit.Assert.*
import org.junit.Test

class ChatPresentationTest {
    @Test fun userTextKeepsMarkdownAndMentions() {
        val raw = "**读书会**\n- @小蓝"
        val block = markdownBlocks(raw, literal = true).single()
        val rendered = markdownText(block, FontFamily.Monospace, Color.Gray, Color.Blue,
            Regex("小蓝"), mapOf("小蓝" to Color.Blue), false)
        assertEquals(raw, rendered.text)
        assertEquals(1, rendered.getStringAnnotations("member", 0, raw.length).size)
        assertEquals("读书会", render("**读书会**").text)
    }

    @Test fun taskPreviewKeepsReadableLabelsWithoutFilePaths() {
        assertEquals("核对报告。", taskSummary("**核对[报告](./docs/report.md)。**\n- 验证签名"))
        assertEquals("Published.", taskSummary("Published. Check the log."))
        assertEquals("😀".repeat(100) + "…", taskSummary("😀".repeat(110)))
    }

    @Test fun cachedRunsAndReplayedCommandsCannotMakeAnIdleBotBusy() {
        val row = json("id" to "other", "agentId" to "bot", "title" to "Other", "activeRunId" to "old")
        val cached = Thread(row, null, cached = true)
        val reply = LiveReply("old").updateSteps(json("step" to json(
            "id" to "tool", "label" to "commandExecution", "status" to "running",
        )))
        assertNull(cached.runId)
        assertFalse(reply.visibleDuringSync(false, cached.runId))
        assertFalse(reply.visibleDuringSync(false, "another-run"))
        assertTrue(reply.visibleDuringSync(false, Thread(row, null).runId))
        assertTrue(reply.visibleDuringSync(true, null))
    }

    private fun render(text: String) = markdownText(markdownBlocks(text).single(), FontFamily.Monospace,
        Color.Gray, Color.Blue, Regex("Alice"), mapOf("Alice" to Color.Green), dark = false)

    @Test fun issueLinksKeepTheirDestinationsAndInlineCodeStaysLiteral() {
        val url = "https://github.com/example/project/issues/73"
        val result = render("**已合入** `main` · [Issue #73]($url) · Alice · `[x](url)`")
        assertEquals("已合入 main · Issue #73 · Alice · [x](url)", result.text)
        val link = result.getLinkAnnotations(0, result.length).single()
        assertEquals("Issue #73", result.text.substring(link.start, link.end))
        assertEquals(url, (link.item as LinkAnnotation.Url).url)
        assertTrue(result.spanStyles.any { it.item.fontWeight == FontWeight.SemiBold })
        assertTrue(result.spanStyles.any { it.item.fontFamily == FontFamily.Monospace })
        assertEquals("Alice", result.getStringAnnotations("member", 0, result.length).single().item)
    }

    @Test fun unsupportedLinksNeverLaunchAndIncompleteMarkupIsReadable() {
        val result = render("[local](file:///secret) [unsafe](javascript:alert) [trav](file:///a/../b) [badfrag](file:///a.kt#bad) ![photo](https://example.com/p.png)")
        assertTrue(result.getLinkAnnotations(0, result.length).none { it.item is LinkAnnotation.Url })
        assertEquals("file:///secret", result.getStringAnnotations(FILE_LINK_TAG, 0, result.length).single().item)
        assertTrue(result.text.contains("local") && result.text.contains("unsafe") && result.text.contains("photo"))
        assertEquals("[Issue #73](https://", render("[Issue #73](https://").text)
        assertEquals("•  一\n•  二", render("- 一\n- 二").text)
        assertEquals("3. 第三\n4. 第四", render("3. 第三\n4. 第四").text)
        assertEquals("**hello**\n", (markdownBlocks("```kt\n**hello**").single() as FencedCodeBlock).literal)
    }

    @Test fun switchingProvidersResetsEffortEvenForTheSameModelName() {
        val item = ModelOption("antigravity-acp", json("id" to "same", "name" to "My Model"))
        assertTrue(item.matches("MODEL", "Antigravity"))
        assertTrue(item.matches("gravity", "Antigravity"))
        assertFalse(item.matches("unknown", "Antigravity"))
        assertNull(item.choice(RuntimeChoice("other", "same", "high")).reasoning)
        assertEquals("high", item.choice(RuntimeChoice(item.provider, item.id, "high")).reasoning)
    }
}
