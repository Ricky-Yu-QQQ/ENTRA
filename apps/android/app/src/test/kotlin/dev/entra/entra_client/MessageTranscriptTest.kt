package dev.entra.entra_client

import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MessageTranscriptTest {
    @Test fun remoteMemberNameSurvivesCache() {
        val history = json("members" to JSONArray().put(json("agentId" to "peer~a", "name" to "dots")),
            "messages" to JSONArray().put(json("id" to "m", "authorAgentId" to "peer~a", "content" to "hello")))
        val rows = transcriptMessages(history, true)
        assertEquals("dots", rows.single().authorName)
        assertEquals("dots", Transcript(rows).cacheSnapshot().cachedTranscript(true).messages.single().authorName)
    }

    @Test fun composerTracksOnlyActiveStepsAndMessagesFromThisRun() {
        val messages = listOf(
            Message("request", "整理\n  本周周报", mine = true, run = "current"),
            Message("reply", "尚未完成", mine = false, run = "current"),
            Message("other", "另一个任务", mine = true, run = "other"),
        )
        fun step(id: String, label: String, status: String = "running") =
            json("id" to id, "label" to label, "status" to status, "detail" to "不展示执行参数")
        var live = LiveReply("current")
        fun label(state: String) = executionLabel(state, live.id, live.runningSteps.values.lastOrNull(), messages)
        assertEquals("思考中 · 整理 本周周报", label("thinking"))
        live = live.updateSteps(json("traceSteps" to JSONArray(listOf(step("plan", "核对进度"), step("later", "保存", "waiting")))))
        live = live.updateSteps(json("step" to step("tool", "读取记录")))
        assertEquals("执行中 · 读取记录", label("working"))
        live = live.updateSteps(json("step" to step("tool", "读取记录", "completed")))
        assertEquals("执行中 · 核对进度", label("working"))
        live = live.updateSteps(json("step" to step("plan", "核对进度", "completed")))
        assertEquals("执行中 · 整理 本周周报", label("working"))
        for (state in listOf("idle", "sleep", "waiting", "error", "success")) assertEquals(null, label(state))
        assertEquals("思考中", executionLabel("thinking", "new", null, messages))
        assertEquals("执行中 · " + "长".repeat(35) + "…", executionLabel("working", live.id, "长".repeat(80), messages))
    }

    @Test fun legacyBubblesHaveDistinctKeysAndQuoteTheSelectedPart() {
        val history = json(
            "messages" to JSONArray(listOf(
                json("id" to "legacy", "role" to "assistant", "content" to "OneTwoThree",
                    "artifacts" to JSONArray(listOf(json("id" to "report")))),
                json("id" to "reply", "role" to "user", "content" to "About the second message",
                    "replyToMessageId" to "legacy", "replyToPart" to json("index" to 1, "content" to "Two")),
            )),
            "replyParts" to json("legacy" to JSONArray(listOf("One", "Two", "Three"))),
        )
        val rows = transcriptMessages(history, group = false)
        assertEquals(listOf("One", "Two", "Three", "About the second message"), rows.map(Message::content))
        assertEquals(rows.size, rows.map(Message::rowId).distinct().size)
        assertEquals(listOf(0, 0, 1, 0), rows.map { it.artifacts.size })
        assertTrue(rows[0].matchesRow("legacy"))
        assertFalse(rows[1].matchesRow("legacy"))
        val quote = rows.last().quote!!
        assertEquals("Two", quote.content)
        assertTrue(rows[1].matchesRow(quote.target.rowId))
        val payload = json("content" to "My reply").also(rows[1].reference::writeTo)
        assertEquals("legacy", payload.getString("replyToMessageId"))
        assertEquals(1, payload.getInt("replyToPartIndex"))
    }

    @Test fun invalidLegacyPartsFallBackToTheOriginalMessageAndChannelQuotesUseRealIds() {
        val history = json(
            "messages" to JSONArray(listOf(json("id" to "reply", "content" to "Preserved", "replyToMessageId" to "original"))),
            "replyParts" to json("reply" to JSONArray(listOf("Partial", 42))),
        )
        val row = transcriptMessages(history, group = false).single()
        assertEquals("Preserved", row.content)
        assertEquals("reply", row.rowId)
        val channelRow = transcriptMessages(history, group = true).single()
        val payload = json("content" to "Reply").also(channelRow.quote!!.target::writeTo)
        assertEquals("original", payload.getString("replyToMessageId"))
        assertFalse(payload.has("replyToPartIndex"))
    }

    @Test fun interleavedDeltasUpdateOnlyTheirOwnStreamingBubble() {
        val reply = LiveReply("run").append("first", "First ").append("second", "Second")
            .append("first", "message").append("empty", "")
        assertEquals(listOf("first", "second"), reply.parts.keys.toList())
        assertEquals(listOf("First message", "Second"), reply.parts.values.toList())
        assertEquals(listOf("Unlabelled reply"), LiveReply("old")
            .append(null, "Unlabelled").append(null, " reply").parts.values.toList())
    }
}
