package dev.entra.entra_client

import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.font.FontFamily
import com.sun.net.httpserver.HttpServer
import java.io.IOException
import java.net.InetSocketAddress
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.runBlocking
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import org.junit.Assert.*
import org.junit.Test

class FullScreenPreviewTest {
    @Test fun computeImagePanBoundsHandlesAllRotationsAndZoomLevels() {
        // 1x zoom never pans regardless of rotation.
        for (turns in listOf(0, 1, 2, 3, -1)) {
            val bounds = computeImagePanBounds(1000f, 500f, 800f, 400f, 1f, turns)
            assertEquals(0f, bounds.maxX, 0.001f)
            assertEquals(0f, bounds.maxY, 0.001f)
        }

        // 0° / 180°: 800x400 fits 1000x500 at 1.25x -> displayed 1000x500. At 2x zoom -> 2000x1000.
        val unrotated = computeImagePanBounds(1000f, 500f, 800f, 400f, 2f, 0)
        assertEquals(500f, unrotated.maxX, 0.01f)
        assertEquals(250f, unrotated.maxY, 0.01f)
        val flipped = computeImagePanBounds(1000f, 500f, 800f, 400f, 2f, 2)
        assertEquals(unrotated.maxX, flipped.maxX, 0.01f)
        assertEquals(unrotated.maxY, flipped.maxY, 0.01f)

        // 90° / 270°: swapped to 400x800, fits 1000x500 at 0.625x -> displayed 250x500. At 2.5x zoom -> 625x1250.
        val rot90 = computeImagePanBounds(1000f, 500f, 800f, 400f, 2.5f, 1)
        assertEquals(0f, rot90.maxX, 0.01f)
        assertEquals(375f, rot90.maxY, 0.01f)
        val rot270 = computeImagePanBounds(1000f, 500f, 800f, 400f, 2.5f, 3)
        assertEquals(rot90.maxX, rot270.maxX, 0.01f)
        assertEquals(rot90.maxY, rot270.maxY, 0.01f)
    }

    @Test fun classifyPreviewKindCoversAllSupportedFormats() {
        assertEquals(PreviewKind.IMAGE, classifyPreviewKind("photo.png", "image/png"))
        assertEquals(PreviewKind.SVG, classifyPreviewKind("diagram.svg", "image/svg+xml"))
        assertEquals(PreviewKind.SVG, classifyPreviewKind("icon.svg", "application/octet-stream"))
        assertEquals(PreviewKind.AUDIO, classifyPreviewKind("voice.mp3", "audio/mpeg"))
        assertEquals(PreviewKind.AUDIO, classifyPreviewKind("clip.m4a", null))
        assertEquals(PreviewKind.VIDEO, classifyPreviewKind("demo.mp4", "video/mp4"))
        assertEquals(PreviewKind.VIDEO, classifyPreviewKind("walkthrough.webm", null))
        assertEquals(PreviewKind.MARKDOWN, classifyPreviewKind("README.md", "text/markdown"))
        assertEquals(PreviewKind.DIFF, classifyPreviewKind("change.patch", "text/x-diff"))
        assertEquals(PreviewKind.DIFF, classifyPreviewKind("fix.diff", null))
        assertEquals(PreviewKind.JSON, classifyPreviewKind("payload.json", "application/json"))
        assertEquals(PreviewKind.JSON, classifyPreviewKind("events.jsonl", "application/x-ndjson"))
        assertEquals(PreviewKind.JSON, classifyPreviewKind("schema.txt", "application/schema+json"))
        assertEquals(PreviewKind.CSV, classifyPreviewKind("data.csv", "text/csv"))
        assertEquals(PreviewKind.TSV, classifyPreviewKind("metrics.tsv", "text/tab-separated-values"))
        assertEquals(PreviewKind.CODE, classifyPreviewKind("Main.kt", "text/plain"))
        assertEquals(PreviewKind.TEXT, classifyPreviewKind("notes.log", "text/plain"))
        assertEquals(PreviewKind.BINARY, classifyPreviewKind("report.pdf", "application/pdf"))
        assertEquals(PreviewKind.BINARY, classifyPreviewKind("archive.zip", "application/zip"))
    }

    @Test fun formatJsonPreviewSupportsObjectsArraysNdjsonAndFallbacks() {
        val obj = formatJsonPreview("""{"a":1,"b":"hi"}""")
        assertNotNull(obj.formatted)
        assertEquals("对象 · 2 个键", obj.summary)
        assertTrue(obj.formatted!!.contains("\n"))

        val arr = formatJsonPreview("""[1,2,3]""")
        assertNotNull(arr.formatted)
        assertEquals("数组 · 3 项", arr.summary)

        val ndjson = formatJsonPreview("{\"x\":1}\n{\"x\":2}\n")
        assertNotNull(ndjson.formatted)
        assertEquals("NDJSON · 2 行", ndjson.summary)

        val invalid = formatJsonPreview("""{ // comment not strict json }""")
        assertNull(invalid.formatted)
        assertNotNull(invalid.fallbackNote)

        val oversized = formatJsonPreview("{\"k\":\"${"a".repeat(200)}\"}", maxInputChars = 50)
        assertNull(oversized.formatted)
        assertNotNull(oversized.fallbackNote)
    }

    @Test fun parseDelimitedTableHandlesRfc4180QuotingAndTruncation() {
        val csv = "name,note,score\r\n\"Alice, A\",\"he said \"\"hi\"\"\nline2\",10\r\nBob,ok,20\r\n"
        val parsed = parseDelimitedTable(csv, ',')
        assertEquals(3, parsed.rows.size)
        assertEquals(listOf("name", "note", "score"), parsed.rows[0])
        assertEquals(listOf("Alice, A", "he said \"hi\"\nline2", "10"), parsed.rows[1])
        assertEquals(listOf("Bob", "ok", "20"), parsed.rows[2])
        assertFalse(parsed.truncatedRows)
        assertFalse(parsed.truncatedCols)

        val tsv = "k\tv\na\t1\nb\t2\nc\t3"
        val truncated = parseDelimitedTable(tsv, '\t', maxRows = 2, maxCols = 1)
        assertEquals(2, truncated.rows.size)
        assertEquals(listOf("k"), truncated.rows[0])
        assertEquals(4, truncated.totalRows)
        assertEquals(2, truncated.totalCols)
        assertTrue(truncated.truncatedRows)
        assertTrue(truncated.truncatedCols)
    }

    @Test fun classifyDiffLineDistinguishesAllUnifiedDiffKinds() {
        assertEquals(DiffLineKind.HEADER, classifyDiffLine("diff --git a/a.kt b/a.kt"))
        assertEquals(DiffLineKind.HEADER, classifyDiffLine("index 111..222 100644"))
        assertEquals(DiffLineKind.HEADER, classifyDiffLine("--- a/a.kt"))
        assertEquals(DiffLineKind.HEADER, classifyDiffLine("+++ b/a.kt"))
        assertEquals(DiffLineKind.HUNK, classifyDiffLine("@@ -1,3 +1,4 @@"))
        assertEquals(DiffLineKind.ADD, classifyDiffLine("+val x = 1"))
        assertEquals(DiffLineKind.DELETE, classifyDiffLine("-val x = 0"))
        assertEquals(DiffLineKind.CONTEXT, classifyDiffLine(" fun demo() {}"))
    }

    @Test fun svgSanitizerBlocksScriptsEventsExternalRefsAndXxe() {
        val maliciousSvg = """
            <?xml version="1.0" encoding="UTF-8"?>
            <!DOCTYPE svg [
              <!ENTITY xxe SYSTEM "file:///etc/passwd">
            ]>
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" onload="alert(1)">
              <script>alert('xss')</script>
              <foreignObject width="50" height="50"><iframe src="https://evil.test"></iframe></foreignObject>
              <style>rect { fill: url(https://evil.test/track); }</style>
              <rect id="box" x="10" y="10" width="40" height="30" rx="4" fill="#1D8CFF" onclick="steal()" />
              <use href="https://evil.test/payload.svg#x" />
              <use href="#box" x="20" y="20" />
              <a href="javascript:alert(2)"><circle cx="50" cy="50" r="10" fill="red" /></a>
              <path d="M 0 0 L 10 10" stroke="black" stroke-width="2" style="fill: url(https://evil.test/x)" />
              <text x="10" y="90">&xxe;</text>
            </svg>
        """.trimIndent()

        val doc = parseAndSanitizeSvg(maliciousSvg)
        assertNull(doc.error)
        assertEquals(100f, doc.viewBoxWidth, 0.01f)
        assertEquals(100f, doc.viewBoxHeight, 0.01f)
        assertTrue(doc.hasSecurityStrips)
        assertTrue(doc.blockedElements.containsAll(listOf("script", "foreignobject", "style")))
        assertTrue(doc.blockedAttributes.containsAll(listOf("onload", "onclick", "href")))
        assertTrue(doc.blockedAttributes.any { it.startsWith("style:") })

        // Valid shapes survive; script/foreignObject/style subtrees do not.
        assertTrue(doc.nodes.any { it is SvgNode.Rect })
        assertTrue(doc.nodes.any { it is SvgNode.PathData })
        // Unknown DTD entity is left unexpanded (never reads files).
        val textNode = doc.nodes.filterIsInstance<SvgNode.TextNode>().single()
        assertEquals("&xxe;", textNode.text)
    }

    @Test fun parseContentRangeTotalAndRangeByteReaderBehaveCorrectly() {
        assertEquals(1024L, parseContentRangeTotal("bytes 0-127/1024"))
        assertEquals(1024L, parseContentRangeTotal("bytes */1024"))
        assertNull(parseContentRangeTotal("bytes 0-127/*"))
        assertNull(parseContentRangeTotal("invalid"))
        assertNull(parseContentRangeTotal(null))

        val payload = ByteArray(100) { it.toByte() }
        val fetchCount = AtomicInteger(0)
        val closedFlag = AtomicInteger(0)
        val reader = RangeByteReader(
            totalSize = payload.size.toLong(),
            chunkSize = 32,
            maxCachedChunks = 2,
            fetchRange = { start, end ->
                fetchCount.incrementAndGet()
                RangeFetchResult.Partial(payload.copyOfRange(start.toInt(), end.toInt() + 1))
            },
            onClose = { closedFlag.incrementAndGet() },
        )

        val buf = ByteArray(10)
        // First read fetches chunk 0..31.
        assertEquals(10, reader.readAt(0, buf, 0, 10))
        assertArrayEquals(payload.copyOfRange(0, 10), buf)
        assertEquals(1, fetchCount.get())

        // Second read inside chunk 0..31 hits LRU cache.
        assertEquals(10, reader.readAt(12, buf, 0, 10))
        assertArrayEquals(payload.copyOfRange(12, 22), buf)
        assertEquals(1, fetchCount.get())

        // Read chunks 32..63 and 64..95 to evict chunk 0..31.
        assertEquals(10, reader.readAt(32, buf, 0, 10))
        assertEquals(10, reader.readAt(64, buf, 0, 10))
        assertEquals(3, fetchCount.get())

        // Reading chunk 0..31 again refetches after eviction.
        assertEquals(10, reader.readAt(0, buf, 0, 10))
        assertEquals(4, fetchCount.get())

        // EOF check.
        assertEquals(-1, reader.readAt(100, buf, 0, 10))

        // Close stops further reads and triggers onClose.
        reader.close()
        assertEquals(1, closedFlag.get())
        assertEquals(-1, reader.readAt(0, buf, 0, 10))

        // 200 full-response fallback slices correctly.
        val fullFallbackReader = RangeByteReader(
            totalSize = payload.size.toLong(),
            chunkSize = 32,
            fetchRange = { _, _ -> RangeFetchResult.Full(payload) },
        )
        assertEquals(8, fullFallbackReader.readAt(40, buf, 0, 8))
        assertArrayEquals(payload.copyOfRange(40, 48), buf.copyOfRange(0, 8))

        // 416 returns -1 EOF.
        val eofReader = RangeByteReader(
            totalSize = 50L,
            chunkSize = 32,
            fetchRange = { _, _ -> RangeFetchResult.EndOfStream },
        )
        assertEquals(-1, eofReader.readAt(0, buf, 0, 8))

        // Failure throws IOException.
        val failingReader = RangeByteReader(
            totalSize = 50L,
            chunkSize = 32,
            fetchRange = { _, _ -> RangeFetchResult.Failure(500, "boom") },
        )
        assertThrows(IOException::class.java) {
            failingReader.readAt(0, buf, 0, 8)
        }
    }

    @Test fun webReaderParsesSuccessAndAllElevenServerErrorCodes() {
        val successJson = """
            {
              "url": "https://example.com/a",
              "finalUrl": "https://example.com/final",
              "title": "Demo Title",
              "siteName": "Example",
              "byline": "Author",
              "markdown": "# Hello\n\nBody text",
              "excerpt": "Body text",
              "truncated": true
            }
        """.trimIndent()
        val ready = parseWebReaderResponse(200, successJson, "https://example.com/a") as WebReaderState.Ready
        assertEquals("https://example.com/final", ready.article.finalUrl)
        assertEquals("Demo Title", ready.article.title)
        assertEquals("Example", ready.article.siteName)
        assertEquals("Author", ready.article.byline)
        assertTrue(ready.article.truncated)

        val nullableJson = """{"url":"https://example.com","finalUrl":"https://example.com","title":"Minimal","siteName":null,"byline":null,"markdown":"ok","excerpt":"","truncated":false}"""
        val minimal = parseWebReaderResponse(200, nullableJson, "https://example.com") as WebReaderState.Ready
        assertNull(minimal.article.siteName)
        assertNull(minimal.article.byline)
        assertFalse(minimal.article.truncated)

        val codes = listOf(
            "invalid_url",
            "blocked_address",
            "response_too_large",
            "login_required",
            "anti_bot_blocked",
            "unsupported_content_type",
            "unextractable_content",
            "too_many_requests",
            "too_many_redirects",
            "fetch_failed",
            "timeout",
        )
        for (code in codes) {
            val body = """{"code":"$code","message":"server detail","url":"https://example.com/x","finalUrl":"https://example.com/login"}"""
            val failed = parseWebReaderResponse(422, body, "https://example.com/x") as WebReaderState.Failed
            assertEquals(code, failed.code)
            assertEquals("https://example.com/login", failed.targetUrl)
            assertTrue("title blank for $code", webReaderErrorTitle(code, 422).isNotBlank())
            assertTrue("message blank for $code", failed.message.isNotBlank())
        }

        assertEquals("https://example.com/ok", safeExternalHttpUrl("https://example.com/ok"))
        assertNull(safeExternalHttpUrl("javascript:alert(1)"))
        assertNull(safeExternalHttpUrl("https://user:pass@example.com/secret"))
    }

    @Test fun markdownWebLinksKeepUrlAnnotationAndDetectBareUrls() {
        val clicked = mutableListOf<String>()
        val md = "查看 [规范](https://example.com/spec) 与裸链 https://example.org/doc?a=1。"
        val rendered = markdownText(
            markdownBlocks(md).single(),
            mono = FontFamily.Monospace,
            dark = true,
            onWebLink = { clicked.add(it) },
        )
        val urlLinks = rendered.getLinkAnnotations(0, rendered.length)
            .map { it.item as LinkAnnotation.Url }
        assertEquals(2, urlLinks.size)
        assertEquals("https://example.com/spec", urlLinks[0].url)
        assertEquals("https://example.org/doc?a=1", urlLinks[1].url)
        assertNotNull(urlLinks[0].linkInteractionListener)
        assertNotNull(urlLinks[1].linkInteractionListener)
        urlLinks[0].linkInteractionListener?.onClick(urlLinks[0])
        urlLinks[1].linkInteractionListener?.onClick(urlLinks[1])
        assertEquals(listOf("https://example.com/spec", "https://example.org/doc?a=1"), clicked)

        // Unsafe bare or credentialed URLs are ignored.
        assertTrue(findBareHttpUrls("https://user:pass@example.com/x").isEmpty())
        assertEquals(listOf("https://example.com/path"), findBareHttpUrls("(https://example.com/path)!").map { it.second })
    }

    @Test fun connectionProbeRangeAndWebReaderSendBearerHeaders() = runBlocking {
        val media = "0123456789abcdefghijklmnopqrstuvwxyz".toByteArray()
        val seenAuth = AtomicReference<String?>()
        val seenRange = AtomicReference<String?>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            server.createContext("/api/artifacts/test-id") { exchange ->
                seenAuth.set(exchange.requestHeaders.getFirst("Authorization"))
                val range = exchange.requestHeaders.getFirst("Range")
                seenRange.set(range)
                exchange.responseHeaders.set("Accept-Ranges", "bytes")
                exchange.responseHeaders.set("Content-Type", "audio/mpeg")
                when {
                    exchange.requestMethod == "HEAD" -> {
                        exchange.responseHeaders.set("Content-Length", media.size.toString())
                        exchange.sendResponseHeaders(200, -1)
                    }
                    range == "bytes=4-9" -> {
                        val slice = media.copyOfRange(4, 10)
                        exchange.responseHeaders.set("Content-Range", "bytes 4-9/${media.size}")
                        exchange.sendResponseHeaders(206, slice.size.toLong())
                        exchange.responseBody.use { it.write(slice) }
                    }
                    else -> {
                        exchange.sendResponseHeaders(200, media.size.toLong())
                        exchange.responseBody.use { it.write(media) }
                    }
                }
                exchange.close()
            }
            server.createContext("/api/web-reader") { exchange ->
                seenAuth.set(exchange.requestHeaders.getFirst("Authorization"))
                val resp = """{"url":"https://example.com","finalUrl":"https://example.com","title":"T","siteName":"S","byline":null,"markdown":"hi","excerpt":"hi","truncated":false}""".toByteArray()
                exchange.responseHeaders.set("Content-Type", "application/json")
                exchange.sendResponseHeaders(200, resp.size.toLong())
                exchange.responseBody.use { it.write(resp) }
                exchange.close()
            }
            server.start()
            val port = server.address.port
            val connection = Connection("http://127.0.0.1:$port".toHttpUrl(), "secret-token", OkHttpClient())

            val probe = connection.probePath("api/artifacts/test-id")
            assertEquals("Bearer secret-token", seenAuth.get())
            assertEquals(media.size.toLong(), probe.totalSize)
            assertEquals("audio/mpeg", probe.mimeType)
            assertTrue(probe.supportsRanges)

            val partial = connection.openRangeCall("api/artifacts/test-id", 4, 9).execute().use { resp ->
                assertEquals(206, resp.code)
                resp.body!!.string()
            }
            assertEquals("bytes=4-9", seenRange.get())
            assertEquals("456789", partial)

            val webResult = connection.readWebPageCancellable("https://example.com")
            assertEquals(200, webResult.status)
            assertEquals("Bearer secret-token", seenAuth.get())
            val state = parseWebReaderResponse(webResult.status, webResult.body, "https://example.com")
            assertTrue(state is WebReaderState.Ready)
            assertEquals("T", (state as WebReaderState.Ready).article.title)
        } finally {
            server.stop(0)
        }
    }

    @Test fun formatMediaDurationFormatsMinutesAndHours() {
        assertEquals("00:00", formatMediaDuration(0L))
        assertEquals("01:05", formatMediaDuration(65_000L))
        assertEquals("1:01:05", formatMediaDuration(3_665_000L))
    }
}
