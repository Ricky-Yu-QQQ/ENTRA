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

    @Test fun cachePreservesRoleAndDerivesReplyTargetsForTrimmedMessages() {
        val systemNotice = Message(
            id = "notice-1",
            content = "← Builder\n",
            mine = false,
            role = "system",
            sequence = 1L,
            assistantInteraction = json(
                "requestId" to "req-1", "kind" to "reply", "peerAgentId" to "bot-1",
                "peerName" to "Builder", "peerConversationId" to "side-1",
                "workspaceTitle" to "Release", "workspaceActivity" to "completed",
            ),
        )
        val large = Message("big", "旧".repeat(1_500_000), mine = false, role = "assistant", sequence = 2L)
        val latest = Message(
            id = "latest",
            content = "Checked",
            mine = false,
            role = "assistant",
            sequence = 3L,
            quote = MessageQuote(MessageReference("notice-1"), null),
        )
        val stored = Transcript(messages = listOf(systemNotice, large, latest), before = 1L).cacheSnapshot()
        val restored = JSONObject(stored.toString()).cachedTranscript(group = false)

        assertEquals(listOf("latest"), restored.messages.map(Message::id))
        assertEquals("assistant", restored.messages.single().role)
        val target = restored.replyTargets["notice-1"]!!
        assertEquals("system", target.role)
        assertEquals("", target.content)
        assertEquals("Release", target.assistantInteraction?.string("workspaceTitle"))
    }
}
