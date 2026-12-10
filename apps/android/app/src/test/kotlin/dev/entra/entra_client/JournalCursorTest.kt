package dev.entra.entra_client

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class JournalCursorTest {
    private fun frame(seq: Long, type: String = "message_delta", payload: Any = json("delta" to "hello"),
        generation: String = "one") = json(
        "journalGeneration" to generation,
        "event" to json("id" to "event-$seq", "seq" to seq, "type" to type, "payload" to payload,
            "createdAt" to "2026-12-06T00:00:00Z", "conversationId" to "conversation", "runId" to "run"),
    )

    @Test fun replayOverlapsAndInvalidFramesDoNotAdvanceTheCursor() {
        val cursor = JournalCursor()
        val reset = { error("Unexpected journal reset") }
        cursor.read(json("type" to "journal", "journalGeneration" to "one", "maxSeq" to 2), reset)
        assertFalse(cursor.caughtUp)
        assertNull(cursor.read(frame(3, payload = "invalid"), reset))
        assertEquals("0", cursor.query()["lastSeq"])
        assertEquals(1L, cursor.read(frame(1), reset)?.seq)
        assertNull(cursor.read(frame(1), reset))
        assertEquals(2L, cursor.read(frame(2), reset)?.seq)
        assertTrue(cursor.caughtUp)
        assertEquals("event-2", cursor.query()["lastEventId"])
    }

    @Test fun journalReplacementClearsTheOldResumeIdentity() {
        val cursor = JournalCursor()
        cursor.read(frame(80)) { error("Unexpected journal reset") }
        var resets = 0
        cursor.read(json("type" to "sync_required", "journalGeneration" to "two")) { resets++ }
        assertEquals(mapOf("lastSeq" to "0", "journalGeneration" to "two"), cursor.query())
        assertEquals(1L, cursor.read(frame(1, generation = "two")) { resets++ }?.seq)
        assertEquals(1, resets)
    }

    @Test fun inboxKeepsActualApprovalIdentityAndAnswerFields() {
        val cursor = JournalCursor()
        val event = cursor.read(frame(1, "human_interrupt", json(
            "approvalId" to "approval",
            "approval" to json("status" to "pending", "summary" to "Choose a project"),
            "fields" to json("Project" to "Default"),
        ))) { error("Unexpected journal reset") }!!
        val pending = Pending.from(event)!!
        assertEquals("approval", pending.id)
        assertEquals("conversation", pending.conversationId)
        assertEquals("run", pending.run)
        assertEquals(mapOf("Project" to "Default"), pending.fields)
        assertTrue(pending.question)
    }

    @Test fun pendingCardsDecodeRunnerFormsAndRequireSafeLoginAndMemoryPreview() {
        fun pending(tool: String, interaction: JSONObject? = null): Pending {
            val event = JournalCursor().read(frame(1, "approval_requested", json("approval" to json(
                "id" to "approval", "toolName" to tool, "summary" to "Fixture request", "interaction" to interaction,
            )))) { error("Unexpected journal reset") }!!
            return Pending.from(event)!!
        }

        val form = pending("Grok", json("type" to "form", "fields" to JSONArray(listOf(
            json("id" to "count", "label" to "Count", "kind" to "integer", "defaultValue" to 3),
            json("id" to "note", "label" to "Note", "kind" to "text", "secret" to true),
        )))).interaction as ApprovalInteraction.Form
        assertEquals(3, form.fields.first().defaultValue)
        assertTrue(form.fields.last().secret)

        val login = pending("Grok", json("type" to "url", "url" to "https://login.example.invalid/connect"))
        assertTrue(login.interaction is ApprovalInteraction.Login)
        assertFalse(login.canApprove(memoryReady = true, loginOpened = false))
        assertTrue(login.canApprove(memoryReady = true, loginOpened = true))
        assertTrue(pending("Grok", json("type" to "url", "url" to "file:///fixture")).interaction is ApprovalInteraction.Blocked)

        val memory = pending("entra.forget_memory")
        assertFalse(memory.canApprove(memoryReady = false, loginOpened = true))
        assertTrue(memory.canApprove(memoryReady = true, loginOpened = false))
    }
}
