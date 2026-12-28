package dev.entra.entra_client

import org.json.JSONArray
import org.json.JSONObject

internal const val MAX_CHAT_ATTACHMENTS = 8
internal const val MAX_CHAT_ATTACHMENT_BYTES = 4 * 1024 * 1024
internal const val MAX_CHAT_ATTACHMENT_TOTAL_BYTES = 6 * 1024 * 1024
internal val previewImageMimes = setOf("image/jpeg", "image/png", "image/webp", "image/gif", "image/avif")
private val attachmentMimePattern = Regex("^[\\w!#\$&^.+-]+/[\\w!#\$&^.+-]+$")
private val controlCharsPattern = Regex("[\\p{Cc}/\\\\]+")

internal fun sanitizeAttachmentName(raw: String): String {
    val cleaned = raw.replace(controlCharsPattern, "_").trim()
    val safe = if (cleaned.length > 160) cleaned.take(160).trimEnd { it.isHighSurrogate() } else cleaned
    return safe.ifBlank { "attachment" }
}

internal fun normalizeAttachmentMime(raw: String?): String {
    val candidate = raw?.substringBefore(';')?.trim()?.lowercase().orEmpty()
    return if (candidate.length <= 100 && attachmentMimePattern.matches(candidate)) candidate else "application/octet-stream"
}

internal fun formatAttachmentSize(bytes: Long): String = when {
    bytes >= 1024L * 1024L -> String.format("%.1f MiB", bytes / (1024.0 * 1024.0)).replace(".0 MiB", " MiB")
    bytes >= 1024L -> String.format("%.1f KiB", bytes / 1024.0).replace(".0 KiB", " KiB")
    else -> "$bytes B"
}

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
    val workspaceRuntime: RuntimeOverride? = null,
) {
    constructor(row: JSONObject) : this(
        row.getString("id"), row.getString("name"),
        row.text("providerId"), row.text("modelName"), row.text("workspacePath"),
        row.text("avatarId"), row.optJSONObject("avatarDesign"), row.string("reasoningEffort"),
        row.text("role"), row.text("status"), RuntimeOverride.from(row.optJSONObject("workspaceRuntime")),
    )
}

internal data class DraftAttachment(
    val id: String,
    val name: String,
    val mimeType: String,
    val bytesBase64: String,
    val sizeBytes: Long,
) {
    val isImage: Boolean get() = mimeType.substringBefore(';').lowercase() in previewImageMimes

    fun toRequestJson(): JSONObject = json("name" to name, "mimeType" to mimeType, "bytes" to bytesBase64)
}

internal data class RuntimeOverride(
    val providerId: String,
    val modelName: String,
    val reasoningEffort: String? = null,
) {
    fun toRequestJson(): JSONObject = json("providerId" to providerId, "modelName" to modelName).apply {
        reasoningEffort?.let { put("reasoningEffort", it) }
    }

    companion object {
        fun from(row: JSONObject?): RuntimeOverride? {
            if (row == null) return null
            val providerId = row.string("providerId")?.takeIf(String::isNotBlank) ?: return null
            val modelName = row.string("modelName")?.takeIf(String::isNotBlank) ?: return null
            return RuntimeOverride(providerId, modelName, row.string("reasoningEffort"))
        }
    }
}

internal data class QueuedPrompt(
    val id: String,
    val content: String,
    val artifacts: List<JSONObject> = emptyList(),
    val status: String = "queued",
    val steerRunId: String? = null,
    val steerUnsupported: Boolean = false,
) {
    companion object {
        fun from(row: JSONObject): QueuedPrompt? {
            val id = row.string("id")?.takeIf(String::isNotBlank) ?: return null
            return QueuedPrompt(
                id = id,
                content = row.text("content"),
                artifacts = row.objects("artifacts"),
                status = row.string("status") ?: "queued",
                steerRunId = row.string("steerRunId"),
                steerUnsupported = row.optBoolean("steerUnsupported"),
            )
        }
    }
}

internal data class ChannelFailure(val prompt: String, val agentId: String, val attempts: Int) {
    companion object {
        fun from(row: JSONObject): ChannelFailure? {
            val prompt = row.string("prompt")?.takeIf(String::isNotBlank) ?: return null
            val agentId = row.string("agentId")?.takeIf(String::isNotBlank) ?: return null
            return ChannelFailure(prompt, agentId, row.optInt("attempts"))
        }
    }
}

internal data class ChannelRetryState(val prompt: String, val agentId: String, val state: String) {
    companion object {
        fun from(row: JSONObject): ChannelRetryState? {
            val prompt = row.string("prompt")?.takeIf(String::isNotBlank) ?: return null
            val agentId = row.string("agentId")?.takeIf(String::isNotBlank) ?: return null
            val state = row.string("state")?.takeIf(String::isNotBlank) ?: return null
            return ChannelRetryState(prompt, agentId, state)
        }
    }
}

internal data class ChannelTaskActivity(
    val id: String,
    val agentId: String,
    val createdAt: String,
    val taskId: String,
    val taskTitle: String,
    val workspaceActivity: String? = null,
    val taskStatus: String? = null,
    val workspaceId: String? = null,
) {
    companion object {
        fun from(row: JSONObject): ChannelTaskActivity? {
            val id = row.string("id")?.takeIf(String::isNotBlank) ?: return null
            val taskId = row.string("taskId")?.takeIf(String::isNotBlank) ?: return null
            return ChannelTaskActivity(
                id = id,
                agentId = row.text("agentId"),
                createdAt = row.text("createdAt"),
                taskId = taskId,
                taskTitle = row.text("taskTitle"),
                workspaceActivity = row.string("workspaceActivity"),
                taskStatus = row.string("taskStatus"),
                workspaceId = row.string("workspaceId"),
            )
        }
    }
}

internal fun promptFailureText(code: String, isAssistant: Boolean = false): String = when (code) {
    "routing" -> "运行失败，无法发现工作区路由。"
    "grok_quota" -> "Grok API · 402 额度已用尽或需要订阅，请检查用量和订阅后重试。"
    "agy_config" -> "暂时无法获取 Antigravity 模型配置，请检查网络后重试。"
    "agy_missing" -> "Antigravity 返回的模型列表中没有当前模型，请刷新列表后重新选择。"
    "internal" -> "运行时返回内部错误，任务未完成。"
    else -> if (isAssistant) "回复中断，任务未完成。" else "运行失败，未收到回复。"
}

internal fun taskActivityLabel(
    workspaceActivity: String?,
    taskUpdateByUser: Boolean = false,
    delivery: String? = null,
    reportId: String? = null,
): String =
    if (taskUpdateByUser) "已补充任务信息"
    else when (workspaceActivity) {
        "started" -> "派发任务"
        "updated" -> "补充任务要求"
        "progress" -> "收到任务进度"
        "completed" -> when {
            delivery == "reported" && !reportId.isNullOrBlank() -> "已交付"
            delivery == "queued" || delivery == "context" -> "已收到结果"
            else -> "完成任务"
        }
        "failed" -> "任务失败"
        "cancelled" -> "任务已取消"
        else -> "查看任务"
    }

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
    val runtimeOverride: RuntimeOverride? = null,
) {
    val temporary: Boolean get() = kind == "side" && workspaceOrigin == "bot" && autoArchive != false

    constructor(row: JSONObject, meta: JSONObject?, cached: Boolean = false) : this(
        row.getString("id"), row.getString("agentId"), row.getString("title"),
        row.text("updatedAt"), meta?.string("kind") ?: "main",
        meta?.string("spaceId"), meta?.string("parentThreadId"), meta?.string("archivedAt") != null, if (cached) null else row.string("activeRunId"),
        row.text("workspacePath"), meta?.string("workspaceOrigin"), meta?.opt("autoArchive") as? Boolean,
        RuntimeOverride.from(row.optJSONObject("runtimeOverride")),
    )
}

internal fun List<Thread>.listedWorkspaces(botId: String) =
    filter { it.botId == botId && it.kind == "side" && !it.temporary }.sortedByDescending(Thread::updated)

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

internal data class TraceRef(val version: String, val count: Int)

internal data class MessageQuote(val target: MessageReference, val content: String?)

internal data class ReplyTarget(
    val role: String,
    val content: String,
    val attachmentCount: Int = 0,
    val firstAttachmentName: String? = null,
    val assistantInteraction: JSONObject? = null,
    val authorAgentId: String? = null,
) {
    constructor(row: JSONObject) : this(
        role = row.text("role").ifBlank { "assistant" },
        content = row.text("content"),
        attachmentCount = row.optInt("attachmentCount").coerceAtLeast(0),
        firstAttachmentName = row.string("firstAttachmentName"),
        assistantInteraction = row.optJSONObject("assistantInteraction"),
        authorAgentId = row.string("authorAgentId"),
    )

    fun toJson(): JSONObject = json(
        "role" to role,
        "content" to content,
        "attachmentCount" to attachmentCount.takeIf { it > 0 },
        "firstAttachmentName" to firstAttachmentName,
        "assistantInteraction" to assistantInteraction,
        "authorAgentId" to authorAgentId,
    )
}

internal fun stripInteractionPrefix(content: String, interaction: JSONObject?): String {
    if (interaction == null) return content
    val prefix = if (interaction.text("kind") == "sent") "→" else "←"
    return content.removePrefix("$prefix ${interaction.text("peerName")}\n")
}

internal fun transcriptReplyTargets(history: JSONObject): Map<String, ReplyTarget> {
    val map = history.optJSONObject("replyTargets") ?: return emptyMap()
    return map.keys().asSequence().mapNotNull { id ->
        map.optJSONObject(id)?.let { id to ReplyTarget(it) }
    }.toMap()
}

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
    val traceRef: TraceRef? = null,
    val traceSteps: List<JSONObject> = emptyList(),
    val role: String = if (mine) "user" else "assistant",
) {
    val reference = MessageReference(id, partIndex)
    val rowId get() = reference.rowId

    fun toReplyTarget(): ReplyTarget {
        val body = stripInteractionPrefix(content, assistantInteraction)
        val truncated = if (body.codePointCount(0, body.length) > 240) {
            body.substring(0, body.offsetByCodePoints(0, 240))
        } else body
        return ReplyTarget(
            role = role,
            content = truncated,
            attachmentCount = artifacts.size,
            firstAttachmentName = artifacts.firstOrNull()?.string("name")?.takeIf(String::isNotBlank),
            assistantInteraction = assistantInteraction,
            authorAgentId = author,
        )
    }

    // Whole-message references from old history land on the first recovered bubble.
    fun matchesRow(target: String) = rowId == target || (partIndex == 0 && id == target)

    constructor(row: JSONObject, group: Boolean) : this(
        row.getString("id"), row.text("content"),
        if (group) row.string("authorAgentId") == null else row.text("role") == "user",
        row.string("authorAgentId"), row.string("runId"),
        row.objects("artifacts"), row.objects("a2uiSurfaces"), row.text("createdAt"), quote = readQuote(row),
        sequence = (row.opt("seq") as? Number)?.toLong(),
        assistantInteraction = if (group) null else row.optJSONObject("assistantInteraction"),
        traceSteps = if (group) emptyList() else row.objects("traceSteps"),
        role = if (group) {
            if (row.string("authorAgentId") == null) "user" else "assistant"
        } else {
            row.text("role").ifBlank { "assistant" }
        },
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
    val traceRefs = if (group) null else history.optJSONObject("traceRefs")
    return history.objects("messages").flatMap { row ->
        val id = row.getString("id")
        val ref = traceRefs?.optJSONObject(id)?.let { item ->
            val version = item.string("version")
            val count = item.optInt("count")
            if (!version.isNullOrBlank() && count > 0) TraceRef(version, count) else null
        }
        val message = Message(row, group).copy(authorName = names[row.text("authorAgentId")], traceRef = ref)
        val parts = replies?.optJSONArray(message.id) ?: return@flatMap listOf(message)
        val texts = List(parts.length()) { parts.opt(it) as? String }
        if (texts.size < 2 || texts.any { it == null }) return@flatMap listOf(message)
        texts.mapIndexed { index, text ->
            val last = index == texts.lastIndex
            message.copy(content = text.orEmpty(), partIndex = index,
                artifacts = if (last) message.artifacts else emptyList(),
                surfaces = if (last) message.surfaces else emptyList(),
                traceRef = if (index == 0) message.traceRef else null,
                traceSteps = if (index == 0) message.traceSteps else emptyList())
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
