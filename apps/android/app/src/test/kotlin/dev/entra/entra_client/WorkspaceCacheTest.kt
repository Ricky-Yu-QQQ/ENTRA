package dev.entra.entra_client

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WorkspaceCacheTest {
    @Test fun cachedHistoryRestoresPartsQuotesAndCards() {
        val source = Transcript(
            messages = listOf(
                Message("answer", "Second bubble", mine = false, run = "run", partIndex = 1,
                    surfaces = listOf(json("surfaceId" to "card")), artifacts = listOf(json("id" to "report"))),
                Message("reply", "My reply", mine = true, quote = MessageQuote(MessageReference("answer", 1), "Second bubble")),
            ),
            loaded = true,
            working = true,
            canReplyToParts = true,
        )

        val restored = JSONObject(source.cacheSnapshot().toString()).cachedTranscript(group = false)
        assertTrue(restored.loaded)
        assertFalse(restored.working)
        assertTrue(restored.canReplyToParts)
        assertEquals("answer:part:1", restored.messages.first().rowId)
        assertEquals("card", restored.messages.first().surfaces.single().getString("surfaceId"))
        assertEquals("report", restored.messages.first().artifacts.single().getString("id"))
        assertEquals(source.messages.last().quote, restored.messages.last().quote)
        assertTrue(restored.messages.last().mine)
    }

    @Test fun boundedGroupHistoryKeepsRecentMessagesAndTheirPaginationCursor() {
        val older = Message("older", "旧".repeat(1_500_000), mine = false, author = "bot", sequence = 4L)
        val newest = Message("new", "Recent", mine = false, author = "bot", sequence = 5L)
        val stored = Transcript(messages = listOf(older, newest), before = 4L).cacheSnapshot()
        val restored = JSONObject(stored.toString()).cachedTranscript(group = true)

        assertEquals(listOf(newest), restored.messages)
        assertEquals(5L, restored.before)
    }
}
