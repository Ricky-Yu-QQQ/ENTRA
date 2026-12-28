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

    @Test fun resolvesSemanticQuotesHidesEmptySystemNoticesAndStripsPeerPrefixes() {
        val taskInteraction = json(
            "requestId" to "req-task", "kind" to "reply", "peerAgentId" to "bot-1",
            "peerName" to "Builder", "peerConversationId" to "side-1", "taskId" to "task-1",
            "taskTitle" to "Release build", "workspaceTitle" to "Release",
        )
        val wsInteraction = json(
            "requestId" to "req-ws", "kind" to "reply", "peerAgentId" to "bot-1",
            "peerName" to "Builder", "peerConversationId" to "side-1", "workspaceTitle" to "Release",
            "workspaceActivity" to "completed",
        )
        val wsUntitled = json(
            "requestId" to "req-ws-2", "kind" to "reply", "peerAgentId" to "bot-1",
            "peerName" to "Builder", "workspaceActivity" to "completed",
        )
        val needsInput = json(
            "requestId" to "req-input", "kind" to "reply", "peerAgentId" to "bot-1",
            "peerName" to "Builder", "taskNeedsUserInput" to true,
        )
        val emptySys = json("requestId" to "req-empty", "kind" to "reply", "peerAgentId" to "bot-1", "peerName" to "Builder")

        assertEquals("", stripInteractionPrefix("← Builder\n", emptySys))
        assertEquals("Body", stripInteractionPrefix("← Builder\nBody", emptySys))
        assertEquals("Sent", stripInteractionPrefix("→ Builder\nSent", json("kind" to "sent", "peerName" to "Builder")))

        val assistantTo = { targetId: String ->
            Message("a-$targetId", "Reply", mine = false, quote = MessageQuote(MessageReference(targetId), null))
        }
        val userTo = { targetId: String ->
            Message("u-$targetId", "Question", mine = true, quote = MessageQuote(MessageReference(targetId), null))
        }

        // In-window & out-of-window empty system task notice -> hidden
        val inWinTask = Message("t1", "← Builder\n", mine = false, role = "system", assistantInteraction = taskInteraction)
        assertEquals(null, resolveMessageQuote(assistantTo("t1"), inWinTask, null, "bot-1", "main", hasEarlier = false))
        assertEquals(null, resolveMessageQuote(assistantTo("t1"), null, ReplyTarget("system", "", assistantInteraction = taskInteraction), "bot-1", "main", hasEarlier = true))

        // Out-of-window taskNeedsUserInput -> hidden
        assertEquals(null, resolveMessageQuote(assistantTo("ni"), null, ReplyTarget("system", "", assistantInteraction = needsInput), "bot-1", "main", hasEarlier = true))

        // Non-task workspace reply -> semantic label + OpenWorkspace
        val wsQuote = resolveMessageQuote(assistantTo("ws"), null, ReplyTarget("system", "", assistantInteraction = wsInteraction), "bot-1", "main", hasEarlier = true)!!
        assertEquals("查看工作台回复 · Release", wsQuote.text)
        assertTrue(wsQuote.action is QuoteAction.OpenWorkspace)
        assertEquals("side-1", (wsQuote.action as QuoteAction.OpenWorkspace).conversationId)

        val wsUntitledQuote = resolveMessageQuote(assistantTo("ws2"), null, ReplyTarget("system", "", assistantInteraction = wsUntitled), "bot-1", "main", hasEarlier = false)!!
        assertEquals("查看工作台回复", wsUntitledQuote.text)
        assertEquals(null, wsUntitledQuote.action)

        // Empty system notice or unresolved assistant ref -> hidden
        val emptyMsg = Message("e1", "← Builder\n", mine = false, role = "system", assistantInteraction = emptySys)
        assertEquals(null, resolveMessageQuote(assistantTo("e1"), emptyMsg, null, "bot-1", "main", hasEarlier = true))
        assertEquals(null, resolveMessageQuote(assistantTo("missing"), null, null, "bot-1", "main", hasEarlier = true))

        // User quote targeting out-of-window message with replyTarget -> excerpt + Jump
        val excerptQuote = resolveMessageQuote(userTo("old"), null, ReplyTarget("user", "Original prompt"), "bot-1", "main", hasEarlier = true)!!
        assertEquals("Original prompt", excerptQuote.text)
        assertEquals(QuoteAction.Jump("old"), excerptQuote.action)

        // User quote targeting legacy out-of-window message without replyTarget -> explicit fallback
        val legacyQuote = resolveMessageQuote(userTo("legacy"), null, null, "bot-1", "main", hasEarlier = true)!!
        assertEquals("查看更早的引用消息", legacyQuote.text)
        assertEquals(QuoteAction.Jump("legacy"), legacyQuote.action)

        // User quote targeting attachment-only replyTarget (named and unnamed)
        assertEquals("spec.pdf", resolveMessageQuote(userTo("a1"), null, ReplyTarget("assistant", "", attachmentCount = 1, firstAttachmentName = "spec.pdf"), "bot-1", "main", hasEarlier = false)!!.text)
        assertEquals("2 个附件", resolveMessageQuote(userTo("a2"), null, ReplyTarget("assistant", "", attachmentCount = 2), "bot-1", "main", hasEarlier = false)!!.text)
        // User quote targeting empty system notice with taskTitle
        assertEquals("Release build", resolveMessageQuote(userTo("t1"), inWinTask, null, "bot-1", "main", hasEarlier = false)!!.text)
    }
}
