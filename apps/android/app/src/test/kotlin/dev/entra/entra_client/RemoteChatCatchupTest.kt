package dev.entra.entra_client

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RemoteChatCatchupTest {
    private val version1 = "2-${"a".repeat(64)}"
    private val version2 = "3-${"b".repeat(64)}"
    private val version3 = "4-${"c".repeat(64)}"

    private fun messageJson(id: String, conversationId: String, seq: Long, content: String, role: String = "assistant") = json(
        "id" to id,
        "conversationId" to conversationId,
        "seq" to seq,
        "role" to role,
        "content" to content,
        "createdAt" to "2026-12-24T12:00:00Z",
    )

    private fun responseJson(
        messages: List<JSONObject>,
        historyVersion: String? = null,
        from: Long? = null,
        replyParts: JSONObject? = null,
    ) = JSONObject().apply {
        put("messages", JSONArray(messages))
        historyVersion?.let { put("historyVersion", it) }
        from?.let { put("from", it) }
        replyParts?.let { put("replyParts", it) }
    }

    @Test fun computesExpectedSeqAndScopesMessagesByConversation() {
        val previews = json(
            "chat-a" to json("seq" to 5, "content" to "latest"),
            "chat-b" to json("seq" to 99, "content" to "other"),
            "chat-bad" to json("seq" to 3.5, "content" to "invalid"),
        )
        val replies = json("chat-a" to 7, "chat-c" to 4)
        assertEquals(7L, expectedSummarySeq(previews, replies, "chat-a"))
        assertEquals(99L, expectedSummarySeq(previews, replies, "chat-b"))
        assertEquals(4L, expectedSummarySeq(previews, replies, "chat-c"))
        assertEquals(0L, expectedSummarySeq(previews, replies, "chat-bad"))
        assertEquals(0L, expectedSummarySeq(previews, replies, "missing"))

        val valid = responseJson(listOf(messageJson("m1", "chat-a", 1L, "A")))
        val legacyNoConversation = responseJson(listOf(json("id" to "m1", "seq" to 1L, "role" to "user", "content" to "A")))
        val crossConversation = responseJson(listOf(messageJson("m1", "chat-b", 99L, "Wrong")))
        assertTrue(matchesConversationScope(valid, "chat-a"))
        assertTrue(matchesConversationScope(legacyNoConversation, "chat-a"))
        assertFalse(matchesConversationScope(crossConversation, "chat-a"))
    }

    @Test fun reconcilesCrossConversationRegressionsLaggingAndReplyPartDeltas() {
        val chat = ChatKey("chat-a")
        // Initial load expanded 2 raw server messages into 3 UI rows via replyParts (historyVersion starts with "2-").
        val initialJson = responseJson(
            messages = listOf(
                messageJson("m1", "chat-a", 1L, "OneTwo"),
                messageJson("m2", "chat-a", 2L, "Second"),
            ),
            historyVersion = version1,
            from = 0L,
            replyParts = json("m1" to JSONArray(listOf("One", "Two"))),
        )
        val initial = reconcileTranscriptResponse(chat, false, Transcript(), "0", initialJson, expectedSeq = 2L)
        assertTrue(initial is TranscriptReconciliation.Apply)
        val loaded = (initial as TranscriptReconciliation.Apply).transcript
        assertNull(initial.catchupTargetSeq)
        assertEquals(listOf("One", "Two", "Second"), loaded.messages.map(Message::content))
        assertEquals(version1, loaded.historyVersion)
        assertEquals(2L, latestVisibleMessageSeq(loaded.messages))

        // Cross-conversation response is rejected without touching the transcript.
        val mismatch = reconcileTranscriptResponse(
            chat, false, loaded, version1,
            responseJson(listOf(messageJson("x1", "chat-b", 10L, "Leak")), historyVersion = version2, from = 0L),
            expectedSeq = 4L,
        )
        assertEquals(TranscriptReconciliation.RejectMismatch(4L), mismatch)

        // Lower-seq stale HTTP 200 response never overwrites newer content.
        val regression = reconcileTranscriptResponse(
            chat, false, loaded, version1,
            responseJson(listOf(messageJson("m1", "chat-a", 1L, "OneTwo")), historyVersion = version1, from = 0L),
            expectedSeq = 3L,
        )
        assertEquals(TranscriptReconciliation.KeepPrevious(3L), regression)

        // Unchanged lagging HTTP 200 preserves historyVersion and keeps catch-up armed.
        val staleSame = reconcileTranscriptResponse(
            chat, false, loaded, version1,
            responseJson(emptyList(), historyVersion = version1, from = 2L),
            expectedSeq = 4L,
        )
        assertEquals(TranscriptReconciliation.KeepPrevious(4L), staleSame)

        // Incremental delta (from = 2) appends after the 3 expanded replyParts rows without slicing them.
        val partialDelta = reconcileTranscriptResponse(
            chat, false, loaded, version1,
            responseJson(listOf(messageJson("m3", "chat-a", 3L, "Third")), historyVersion = version2, from = 2L),
            expectedSeq = 4L,
        )
        assertTrue(partialDelta is TranscriptReconciliation.Apply)
        val partial = (partialDelta as TranscriptReconciliation.Apply).transcript
        assertEquals(4L, partialDelta.catchupTargetSeq)
        assertEquals(listOf("One", "Two", "Second", "Third"), partial.messages.map(Message::content))
        assertEquals(version2, partial.historyVersion)

        // Final delta catches up to seq 4 and clears catch-up.
        val finalDelta = reconcileTranscriptResponse(
            chat, false, partial, version2,
            responseJson(listOf(messageJson("m4", "chat-a", 4L, "Fourth")), historyVersion = version3, from = 3L),
            expectedSeq = 4L,
        )
        assertTrue(finalDelta is TranscriptReconciliation.Apply)
        assertNull((finalDelta as TranscriptReconciliation.Apply).catchupTargetSeq)
        assertEquals(listOf("One", "Two", "Second", "Third", "Fourth"), finalDelta.transcript.messages.map(Message::content))
    }

    @Test fun controllerUsesFiniteBackoffStopsOnCatchupResetsAndIsolatesHosts() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val delays = mutableListOf<Long>()
        val controller = RemoteChatCatchupController(scope, delayFn = { delays += it })
        try {
            val hostA = ChatCatchupKey("host-a", ChatKey("chat-1"))
            val hostB = ChatCatchupKey("host-b", ChatKey("chat-1"))
            var retries = 0

            // In-flight guard avoids duplicate timers.
            assertFalse(controller.schedule(hostA, targetSeq = 5L, inFlight = true) { retries++ })
            assertEquals(hostA, controller.activeKey)
            assertEquals(0, controller.attemptCount)

            // Five finite backoff retries, then stops.
            repeat(5) {
                assertTrue(controller.schedule(hostA, targetSeq = 5L, inFlight = false) { retries++ })
            }
            assertEquals(listOf(200L, 400L, 800L, 1_600L, 3_200L), delays)
            assertEquals(5, retries)
            assertFalse(controller.schedule(hostA, targetSeq = 5L, inFlight = false) { retries++ })
            assertEquals(5, retries)

            // Strictly higher targetSeq resets the retry budget.
            assertTrue(controller.schedule(hostA, targetSeq = 6L, inFlight = false, immediate = true) { retries++ })
            assertEquals(listOf(200L, 400L, 800L, 1_600L, 3_200L), delays)
            assertEquals(6, retries)
            assertEquals(0, controller.attemptCount)

            // Switching host/chat cancels the old entry cleanly.
            controller.cancel(hostB)
            assertEquals(hostA, controller.activeKey)
            assertTrue(controller.schedule(hostB, targetSeq = 2L, inFlight = false) { retries++ })
            assertEquals(hostB, controller.activeKey)
            controller.markCaughtUp(hostB)
            assertNull(controller.activeKey)

            // Foreground/reconnect reset restores the full retry window.
            controller.reset(hostA)
            assertTrue(controller.schedule(hostA, targetSeq = 6L, inFlight = false) { retries++ })
            assertEquals(1, controller.attemptCount)
        } finally {
            scope.cancel()
        }
    }

    @Test fun httpIntegrationRecoversStale200Slow800msFirst503AndStopsOn403() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val chat = ChatKey("chat-remote")
            val catchupKey = ChatCatchupKey("host-remote", chat)
            val queries = mutableListOf<String>()
            var mode = "stale"
            var attempt = 0
            val h1 = "1-${"a".repeat(64)}"
            val h2 = "2-${"b".repeat(64)}"
            val h3 = "3-${"c".repeat(64)}"
            val h4 = "4-${"d".repeat(64)}"
            val client = OkHttpClient.Builder().addInterceptor { chain ->
                val req = chain.request()
                queries += req.url.encodedQuery.orEmpty()
                val (code, body) = when (mode) {
                    "stale" -> {
                        attempt++
                        if (attempt < 3) {
                            200 to responseJson(
                                listOf(messageJson("m1", chat.id, 1L, "Old")),
                                historyVersion = h1,
                                from = 0L,
                            ).toString()
                        } else {
                            200 to responseJson(
                                listOf(messageJson("m2", chat.id, 2L, "Fresh")),
                                historyVersion = h2,
                                from = 1L,
                            ).toString()
                        }
                    }
                    "slow" -> {
                        java.lang.Thread.sleep(800)
                        200 to responseJson(
                            listOf(messageJson("m3", chat.id, 3L, "SlowFresh")),
                            historyVersion = h3,
                            from = 2L,
                        ).toString()
                    }
                    "503" -> {
                        attempt++
                        if (attempt == 1) 503 to """{"message":"unavailable"}"""
                        else 200 to responseJson(
                            listOf(messageJson("m4", chat.id, 4L, "Recovered503")),
                            historyVersion = h4,
                            from = 3L,
                        ).toString()
                    }
                    else -> 403 to """{"message":"forbidden"}"""
                }
                Response.Builder().request(req).protocol(Protocol.HTTP_1_1).code(code).message("fixture")
                    .body(body.toResponseBody()).build()
            }.build()
            val connection = Connection(endpoint("http://127.0.0.1:3192"), "fixture-token", client)
            val delays = mutableListOf<Long>()
            val controller = RemoteChatCatchupController(scope, delayFn = { delays += it })

            var transcript = Transcript()
            fun fetchOnce(expectedSeq: Long, forceReset: Boolean = false): Long? {
                if (forceReset) controller.reset(catchupKey)
                val reqVersion = transcript.historyVersion
                return try {
                    val result = connection.call("api/conversations/${chat.id}/messages", query = transcriptQuery(chat, reqVersion, null))
                    when (val reconciled = reconcileTranscriptResponse(chat, false, transcript, reqVersion, result, expectedSeq)) {
                        is TranscriptReconciliation.Apply -> {
                            transcript = reconciled.transcript
                            if (reconciled.catchupTargetSeq == null) controller.markCaughtUp(catchupKey)
                            reconciled.catchupTargetSeq
                        }
                        is TranscriptReconciliation.KeepPrevious -> {
                            if (reconciled.catchupTargetSeq == null) controller.markCaughtUp(catchupKey)
                            reconciled.catchupTargetSeq
                        }
                        is TranscriptReconciliation.RejectMismatch -> reconciled.catchupTargetSeq
                    }
                } catch (error: ApiError) {
                    if (error.status in setOf(403, 404)) {
                        controller.cancel(catchupKey)
                        null
                    } else {
                        maxOf(expectedSeq, 1L)
                    }
                }
            }

            // 1. Stale HTTP 200 retries with preserved historyVersion and stops immediately once caught up.
            var nextTarget = fetchOnce(expectedSeq = 2L)
            while (nextTarget != null && controller.schedule(catchupKey, nextTarget, inFlight = false) { nextTarget = fetchOnce(expectedSeq = 2L) }) {
                // Unconfined executes retry inline for determinism.
            }
            assertNull(nextTarget)
            assertEquals(listOf("Old", "Fresh"), transcript.messages.map(Message::content))
            assertEquals(listOf(200L, 400L), delays)
            assertTrue(queries[0].contains("historyVersion=0"))
            assertTrue(queries[1].contains("historyVersion=$h1"))
            assertTrue(queries[2].contains("historyVersion=$h1"))

            // 2. Slow 800ms response returning latest data triggers zero retries.
            mode = "slow"
            delays.clear()
            val slowStart = System.nanoTime()
            nextTarget = fetchOnce(expectedSeq = 3L)
            val elapsedMs = (System.nanoTime() - slowStart) / 1_000_000L
            assertTrue("Expected slow response >= 750ms, got ${elapsedMs}ms", elapsedMs >= 750L)
            assertNull(nextTarget)
            assertEquals(emptyList<Long>(), delays)
            assertEquals("SlowFresh", transcript.messages.last().content)

            // 3. First 503 retries via bounded backoff and recovers cleanly.
            mode = "503"
            attempt = 0
            delays.clear()
            nextTarget = fetchOnce(expectedSeq = 4L)
            assertEquals(4L, nextTarget)
            assertTrue(controller.schedule(catchupKey, nextTarget!!, inFlight = false) { nextTarget = fetchOnce(expectedSeq = 4L) })
            assertNull(nextTarget)
            assertEquals(listOf(200L), delays)
            assertEquals("Recovered503", transcript.messages.last().content)

            // 4. 403 non-transient error cancels catch-up and does not retry.
            mode = "403"
            delays.clear()
            nextTarget = fetchOnce(expectedSeq = 5L)
            assertNull(nextTarget)
            assertNull(controller.activeKey)
            assertEquals(emptyList<Long>(), delays)
        } finally {
            scope.cancel()
        }
    }

    @Test fun mergesReplyTargetsAcrossIncrementalDeltasAndEarlierPages() {
        val chat = ChatKey("chat-targets")
        val initialJson = responseJson(
            messages = listOf(messageJson("m2", "chat-targets", 2L, "Recent")),
            historyVersion = version1,
            from = 0L,
        ).put("replyTargets", json("m1" to json("role" to "user", "content" to "Earlier quote")))
        val initial = reconcileTranscriptResponse(chat, false, Transcript(), "0", initialJson, expectedSeq = 2L)
        val loaded = (initial as TranscriptReconciliation.Apply).transcript
        assertEquals("Earlier quote", loaded.replyTargets["m1"]?.content)

        val deltaJson = responseJson(
            messages = listOf(messageJson("m3", "chat-targets", 3L, "Newest")),
            historyVersion = version2,
            from = 2L,
        ).put("replyTargets", json("m0" to json("role" to "system", "content" to "")))
        val delta = reconcileTranscriptResponse(chat, false, loaded, version1, deltaJson, expectedSeq = 3L)
        val updated = (delta as TranscriptReconciliation.Apply).transcript
        assertEquals("Earlier quote", updated.replyTargets["m1"]?.content)
        assertEquals("system", updated.replyTargets["m0"]?.role)

        val olderJson = responseJson(
            messages = listOf(messageJson("m1", "chat-targets", 1L, "Earlier quote", role = "user")),
        ).put("replyTargets", json("m-root" to json("role" to "user", "content" to "Root")))
        val older = reconcileTranscriptResponse(chat, true, updated, null, olderJson, expectedSeq = 3L)
        val paged = (older as TranscriptReconciliation.Apply).transcript
        assertEquals("Root", paged.replyTargets["m-root"]?.content)
        assertEquals("system", paged.replyTargets["m0"]?.role)
    }
}
