package dev.entra.entra_client

import org.json.JSONObject

internal fun json(vararg fields: Pair<String, Any?>) = JSONObject(mapOf(*fields))
internal fun JSONObject.string(key: String): String? = opt(key) as? String
internal fun JSONObject.text(key: String) = string(key).orEmpty()
internal fun JSONObject.objects(key: String): List<JSONObject> =
    optJSONArray(key)?.let { array -> List(array.length(), array::optJSONObject).filterNotNull() }.orEmpty()
internal fun JSONObject.strings(key: String): List<String> =
    optJSONArray(key)?.let { array -> List(array.length(), array::opt).filterIsInstance<String>() }.orEmpty()

internal data class Bot(
    val id: String,
    val name: String,
    val provider: String,
    val model: String,
    val workspace: String,
    val color: String,
    val design: JSONObject?,
    val reasoning: String?,
    val role: String,
    val status: String,
) {
    constructor(row: JSONObject) : this(
        row.getString("id"), row.getString("name"),
        row.text("providerId"), row.text("modelName"), row.text("workspacePath"),
        row.text("avatarId"), row.optJSONObject("avatarDesign"), row.string("reasoningEffort"),
        row.text("role"), row.text("status"),
    )
}

internal data class DraftAttachment(val name: String, val text: String)

internal data class ChatKey(val id: String, val group: Boolean = false)

internal data class ChatMessageLink(
    val conversation: ChatKey, val messageId: String?, val requestId: String, val kind: String, val runId: String?,
)

internal data class Thread(
    val id: String,
    val botId: String,
    val title: String,
    val updated: String,
    val kind: String,
    val spaceId: String?,
    val parent: String?,
    val archived: Boolean,
    val runId: String?,
    val workspace: String,
    val workspaceOrigin: String? = null,
    val autoArchive: Boolean? = null,
) {
    constructor(row: JSONObject, meta: JSONObject?, cached: Boolean = false) : this(
        row.getString("id"), row.getString("agentId"), row.getString("title"),
        row.text("updatedAt"), meta?.string("kind") ?: "main",
        meta?.string("spaceId"), meta?.string("parentThreadId"), meta?.string("archivedAt") != null, if (cached) null else row.string("activeRunId"),
        row.text("workspacePath"), meta?.string("workspaceOrigin"), meta?.opt("autoArchive") as? Boolean,
    )
}

internal data class Group(
    val id: String, val name: String, val updated: String, val members: List<String>, val spaceId: String,
    val instructions: String, val lead: String,
) {
    constructor(row: JSONObject) : this(
        row.getString("id"), row.getString("title"), row.text("updatedAt"), row.strings("memberIds"), row.text("spaceId"),
        row.text("instructions"), row.text("leadAgentId"),
    )
}


internal data class MessageReference(val id: String, val partIndex: Int? = null) {
    val rowId get() = partIndex?.let { "$id:part:$it" } ?: id

    fun writeTo(request: JSONObject) {
        request.put("replyToMessageId", id)
        partIndex?.let { request.put("replyToPartIndex", it) }
    }
}

internal data class MessageQuote(val target: MessageReference, val content: String?)

internal data class Message(
    val id: String,
    val content: String,
    val mine: Boolean,
    val author: String? = null,
    val run: String? = null,
    val artifacts: List<JSONObject> = emptyList(),
    val surfaces: List<JSONObject> = emptyList(),
    val createdAt: String = "",
    val partIndex: Int? = null,
    val quote: MessageQuote? = null,
    val sequence: Long? = null,
    val assistantInteraction: JSONObject? = null,
    val authorName: String? = null,
) {
    val reference = MessageReference(id, partIndex)
    val rowId get() = reference.rowId

    // Whole-message references from old history land on the first recovered bubble.
    fun matchesRow(target: String) = rowId == target || (partIndex == 0 && id == target)

    constructor(row: JSONObject, group: Boolean) : this(
        row.getString("id"), row.text("content"),
        if (group) row.string("authorAgentId") == null else row.text("role") == "user",
        row.string("authorAgentId"), row.string("runId"),
        row.objects("artifacts"), row.objects("a2uiSurfaces"), row.text("createdAt"), quote = readQuote(row),
        sequence = (row.opt("seq") as? Number)?.toLong(),
        assistantInteraction = if (group) null else row.optJSONObject("assistantInteraction"),
    )

    companion object {
        private fun readQuote(row: JSONObject): MessageQuote? {
            val id = row.string("replyToMessageId") ?: return null
            val part = row.optJSONObject("replyToPart")
            val index = (part?.opt("index") as? Int)?.takeIf { it >= 0 }
            return MessageQuote(MessageReference(id, index), part?.string("content")?.takeIf { index != null })
        }
    }
}

internal fun transcriptMessages(history: JSONObject, group: Boolean): List<Message> {
    val names = if (group) history.objects("members").associate { it.text("agentId") to it.string("name") } else emptyMap()
    val replies = if (group) null else history.optJSONObject("replyParts")
    return history.objects("messages").flatMap { row ->
        val message = Message(row, group).copy(authorName = names[row.text("authorAgentId")])
        val parts = replies?.optJSONArray(message.id) ?: return@flatMap listOf(message)
        val texts = List(parts.length()) { parts.opt(it) as? String }
        if (texts.size < 2 || texts.any { it == null }) return@flatMap listOf(message)
        texts.mapIndexed { index, text ->
            val last = index == texts.lastIndex
            message.copy(content = text.orEmpty(), partIndex = index,
                artifacts = if (last) message.artifacts else emptyList(),
                surfaces = if (last) message.surfaces else emptyList())
        }
    }
}

internal data class Pending(
    val id: String,
    val conversationId: String,
    val run: String?,
    val summary: String,
    val detail: String,
    val fields: Map<String, String>,
    val question: Boolean,
    val toolName: String,
    val interaction: ApprovalInteraction?,
) {
    val forgetMemory get() = toolName == "entra.forget_memory"

    fun canApprove(memoryReady: Boolean, loginOpened: Boolean) =
        (!forgetMemory || memoryReady) && (interaction !is ApprovalInteraction.Login || loginOpened) &&
            interaction !is ApprovalInteraction.Blocked

    companion object {
        fun from(event: Event): Pending? = from(event.payload.optJSONObject("approval") ?: event.payload, event)

        fun from(row: JSONObject, event: Event? = null): Pending? {
            if ((row.string("status") ?: "pending") != "pending") return null
            val fields = event?.payload?.optJSONObject("fields")
            return Pending(
                row.string("id") ?: event?.payload?.string("approvalId") ?: return null,
                row.string("conversationId") ?: event?.conversationId ?: return null,
                row.string("runId") ?: event?.runId, row.string("summary") ?: row.string("title") ?: "需要确认",
                row.text("commandOrArgs"), fields?.keys()?.asSequence()?.associateWith { fields.text(it) }.orEmpty(),
                event?.type == "human_interrupt", row.text("toolName"), row.optJSONObject("interaction")?.let(ApprovalInteraction::from),
            )
        }
    }
}

internal data class Event(
    val seq: Long,
    val id: String,
    val type: String,
    val conversationId: String?,
    val runId: String?,
    val payload: JSONObject,
)

internal class JournalCursor {
    private var seq = 0L
    private var id: String? = null
    private var generation: String? = null
    private var replayThrough = 0L
    val caughtUp get() = seq >= replayThrough

    fun query(): Map<String, String> = buildMap {
        put("lastSeq", seq.toString())
        generation?.let { put("journalGeneration", it) }
        id?.let { put("lastEventId", it) }
    }

    fun read(frame: JSONObject, reset: () -> Unit): Event? {
        val next = frame.opt("journalGeneration")?.toString()?.takeIf { it.length in 1..128 && it != "null" }
        if (frame.text("type") == "sync_required" || (next != null && generation != null && generation != next)) {
            seq = 0
            id = null
            reset()
        }
        if (next != null) generation = next
        if (frame.text("type") == "journal") replayThrough = frame.optLong("maxSeq")
        val row = frame.optJSONObject("event") ?: return null
        val sequence = row.opt("seq") as? Number ?: return null
        val eventId = row.string("id")?.takeIf { it.length in 1..128 } ?: return null
        val type = row.string("type")?.takeIf(String::isNotEmpty) ?: return null
        val payload = row.optJSONObject("payload") ?: return null
        if (row.string("createdAt") == null || sequence.toLong() <= seq || sequence.toDouble() % 1 != 0.0) return null
        seq = sequence.toLong()
        id = eventId
        return Event(seq, eventId, type, row.string("conversationId"), row.string("runId"), payload)
    }
}
