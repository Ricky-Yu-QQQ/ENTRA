package dev.entra.entra_client

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.em
import org.junit.Assert.*
import org.junit.Test

class ChatMarkdownEnhancementTest {
    @Test fun markdownPaletteMatchesFourLevelDarkAndLightSpecs() {
        val darkBubble = markdownPalette(dark = true, onCanvas = false)
        val darkCanvas = markdownPalette(dark = true, onCanvas = true)
        assertEquals(Color(0xFFDDDDE1), darkBubble.body)
        assertEquals(Color(0xFFFFFFFF), darkBubble.strong)
        assertEquals(Color(0xFFA6B5C9), darkBubble.codeText)
        assertEquals(Color(0xFFFFFFFF), darkBubble.strongCodeText)
        assertEquals(Color(0xFF25262B), darkBubble.codeBg)
        assertEquals(Color(0xFF1D1F24), darkCanvas.codeBg)
        assertEquals(Color.White.copy(alpha = 0.07f), darkBubble.codeBorder)

        val lightBubble = markdownPalette(dark = false, onCanvas = false)
        val lightCanvas = markdownPalette(dark = false, onCanvas = true)
        assertEquals(Color(0xFF242428), lightBubble.body)
        assertEquals(Color(0xFF111112), lightBubble.strong)
        assertEquals(Color(0xFF3B4C63), lightBubble.codeText)
        assertEquals(Color(0xFF0E1116), lightBubble.strongCodeText)
        assertEquals(Color(0xFFE6EBF2), lightBubble.codeBg)
        assertEquals(Color(0xFFEEF1F6), lightCanvas.codeBg)
        assertEquals(Color.Black.copy(alpha = 0.07f), lightBubble.codeBorder)
    }

    @Test fun inStrongDistinguishesL3AndL4InlineCodeWithoutSpanBackground() {
        val md = "普通 `v1.0` 与重点 **`19.20 → 13.49`**"
        for (dark in listOf(true, false)) {
            val palette = markdownPalette(dark)
            val rendered = markdownText(
                markdownBlocks(md).single(),
                mono = FontFamily.Monospace,
                dark = dark,
                palette = palette,
            )
            val annotations = rendered.getStringAnnotations(INLINE_CODE_TAG, 0, rendered.length)
            assertEquals(2, annotations.size)
            assertEquals("normal", annotations[0].item)
            assertEquals("strong", annotations[1].item)

            val normalStyle = rendered.spanStyles.first {
                it.start == annotations[0].start && it.end == annotations[0].end && it.item.fontFamily == FontFamily.Monospace
            }.item
            val strongStyle = rendered.spanStyles.first {
                it.start == annotations[1].start && it.end == annotations[1].end && it.item.fontFamily == FontFamily.Monospace
            }.item

            assertEquals(palette.codeText, normalStyle.color)
            assertEquals(FontWeight.Normal, normalStyle.fontWeight)
            assertEquals(0.88.em, normalStyle.fontSize)
            assertEquals("tnum", normalStyle.fontFeatureSettings)
            assertEquals(Color.Unspecified, normalStyle.background)

            assertEquals(palette.strongCodeText, strongStyle.color)
            assertEquals(FontWeight.SemiBold, strongStyle.fontWeight)
            assertEquals(0.88.em, strongStyle.fontSize)
            assertEquals("tnum", strongStyle.fontFeatureSettings)
            assertEquals(Color.Unspecified, strongStyle.background)
        }
    }

    @Test fun nestedBulletListsUseDistinctMarkers() {
        val md = "- 一级\n  - 二级"
        val rendered = markdownText(markdownBlocks(md).single(), FontFamily.Monospace, dark = true)
        assertTrue(rendered.text.contains("•  一级"))
        assertTrue(rendered.text.contains("◦  二级"))
    }

    @Test fun lineAnchorParserAcceptsValidRangesAndRejectsInvalidFragments() {
        assertEquals(LineRange(10, 10), parseLineAnchor("L10"))
        assertEquals(LineRange(10, 20), parseLineAnchor("L10-L20"))
        assertEquals(LineRange(10, 20), parseLineAnchor("L10-20"))
        assertEquals("L10", LineRange(10, 10).label)
        assertEquals("L10-L20", LineRange(10, 20).label)

        assertNull(parseLineAnchor(""))
        assertNull(parseLineAnchor("L0"))
        assertNull(parseLineAnchor("L20-L10"))
        assertNull(parseLineAnchor("section"))
        assertNull(parseLineAnchor("L10a"))
        assertNull(parseLineAnchor("10-20"))
    }

    @Test fun parseMessageFileLinkHandlesAnchorsEncodingAndSecurityRejections() {
        val withRange = parseMessageFileLink("file:///Users/dev/work/worker.py#L10-L20")!!
        assertEquals("file:///Users/dev/work/worker.py", withRange.strippedUrl)
        assertEquals("/Users/dev/work/worker.py", withRange.path)
        assertEquals("worker.py", withRange.fileName)
        assertEquals(LineRange(10, 20), withRange.lineRange)
        assertTrue(withRange.previewable)
        assertEquals(FileChipIconKind.CODE, withRange.chipStyle.iconKind)

        val plusAndSpace = parseMessageFileLink("file:///work/my%20dir/c++.h#L5")!!
        assertEquals("/work/my dir/c++.h", plusAndSpace.path)
        assertEquals("c++.h", plusAndSpace.fileName)
        assertEquals(LineRange(5, 5), plusAndSpace.lineRange)

        val absPath = parseMessageFileLink("/work/report.md#L1-5")!!
        assertTrue(absPath.previewable)
        assertEquals("/work/report.md", absPath.path)
        assertEquals(LineRange(1, 5), absPath.lineRange)

        val relRef = parseMessageFileLink("./docs/plan.md")!!
        assertFalse(relRef.previewable)
        assertEquals("./docs/plan.md", relRef.path)

        val rejected = listOf(
            "",
            "file:///work/a.kt#L0",
            "file:///work/a.kt#L20-L10",
            "file:///work/a.kt#heading",
            "file:///work/a.kt#L1#L2",
            "file:///work/a.kt?raw=1",
            "file:///work/../secret.txt",
            "file:///work/a%2fb.txt",
            "file:///work/a%5cb.txt",
            "file:///work\\a.txt",
            "file:///work/a\nb.txt",
            "file://host/share/a.txt",
            "file:////work/a.txt",
            "file:///work/",
            "javascript:alert(1)",
            "https://example.com/a.kt",
        )
        for (url in rejected) {
            assertNull("Expected rejection for: $url", parseMessageFileLink(url))
        }
    }

    @Test fun fileChipClassifierMapsCategoriesAndColorsAccurately() {
        val cases = listOf(
            "photo.png" to Triple(FileChipIconKind.IMAGE, Color(0xFFC084FC), Color(0xFF7C3AED)),
            "clip.mp4" to Triple(FileChipIconKind.VIDEO, Color(0xFF60A5FA), Color(0xFF2563EB)),
            "voice.wav" to Triple(FileChipIconKind.AUDIO, Color(0xFF22D3EE), Color(0xFF0891B2)),
            "data.json" to Triple(FileChipIconKind.DATA, Color(0xFFFBBF24), Color(0xFFB45309)),
            "config.yaml" to Triple(FileChipIconKind.DATA, Color(0xFFFBBF24), Color(0xFFB45309)),
            "config.yml" to Triple(FileChipIconKind.DATA, Color(0xFFFBBF24), Color(0xFFB45309)),
            "Cargo.toml" to Triple(FileChipIconKind.DATA, Color(0xFFFBBF24), Color(0xFFB45309)),
            "rows.csv" to Triple(FileChipIconKind.DATA, Color(0xFFFBBF24), Color(0xFFB45309)),
            "layout.xml" to Triple(FileChipIconKind.DATA, Color(0xFFFBBF24), Color(0xFFB45309)),
            "README.md" to Triple(FileChipIconKind.MARKDOWN, Color(0xFF8AB4F8), Color(0xFF1A64B8)),
            "spec.pdf" to Triple(FileChipIconKind.PDF, Color(0xFFF87171), Color(0xFFDC2626)),
            "worker.py" to Triple(FileChipIconKind.CODE, Color(0xFF7DD3C8), Color(0xFF0E7490)),
            "Main.kt" to Triple(FileChipIconKind.CODE, Color(0xFFC792EA), Color(0xFF7C3AED)),
            "app.ts" to Triple(FileChipIconKind.CODE, Color(0xFF60A5FA), Color(0xFF2563EB)),
            "archive.bin" to Triple(FileChipIconKind.DOCUMENT, Color(0xFF9CA3AF), Color(0xFF6B7280)),
        )
        for ((name, expected) in cases) {
            val style = classifyFileChip(name)
            assertEquals("iconKind for $name", expected.first, style.iconKind)
            assertEquals("darkColor for $name", expected.second, style.color(dark = true))
            assertEquals("lightColor for $name", expected.third, style.color(dark = false))
        }
    }

    @Test fun previewTextDecoderAndErrorFormatterHandleCommonCases() {
        assertEquals("a\nb\nc", decodePreviewText("a\r\nb\rc".toByteArray(), "application/octet-stream"))
        assertNull(decodePreviewText(byteArrayOf(0x00, 0x01, 0x02), "application/octet-stream"))
        assertNull(decodePreviewText("fake".toByteArray(), "image/png"))
        assertNull(decodePreviewText("%PDF".toByteArray(), "application/pdf"))

        assertTrue(formatMessageFileError(403, "File access denied").contains("无权读取"))
        assertTrue(formatMessageFileError(404, "File not found").contains("不存在"))
        assertTrue(formatMessageFileError(413, null).contains("大小限制"))
    }
}
