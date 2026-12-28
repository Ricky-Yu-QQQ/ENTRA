package dev.entra.entra_client

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject

internal val REMOTE_CHAT_CATCHUP_DELAYS_MS = listOf(200L, 400L, 800L, 1_600L, 3_200L)
internal val HISTORY_VERSION_PATTERN = Regex("^\\d+-[a-f0-9]{64}$")

internal data class ChatCatchupKey(val hostKey: String, val chat: ChatKey)

internal fun positiveLong(value: Any?): Long = when (value) {
    is Byte, is Short, is Int, is Long -> (value as Number).toLong().takeIf { it > 0L } ?: 0L
    is Double -> if (value.isFinite() && value % 1.0 == 0.0 && value > 0.0 && value <= Long.MAX_VALUE.toDouble()) value.toLong() else 0L
    is Float -> if (value.isFinite() && value % 1.0f == 0.0f && value > 0.0f && value <= Long.MAX_VALUE.toFloat()) value.toLong() else 0L
    else -> 0L
}

internal fun expectedSummarySeq(previews: JSONObject, replies: JSONObject, conversationId: String): Long =
    maxOf(
        positiveLong(previews.optJSONObject(conversationId)?.opt("seq")),
        positiveLong(replies.opt(conversationId)),
    )

internal fun latestVisibleMessageSeq(messages: List<Message>): Long =
    messages.maxOfOrNull { it.sequence?.takeIf { seq -> seq > 0L } ?: 0L } ?: 0L

internal fun matchesConversationScope(result: JSONObject, conversationId: String): Boolean =
    result.objects("messages").all { row ->
        val owner = row.string("conversationId")
        owner == null || owner == conversationId
    }

internal fun transcriptQuery(chat: ChatKey, historyVersion: String?, before: Long?): Map<String, String> =
    buildMap {
        if (!chat.group) {
            put("replyParts", "1")
            put("compact", "1")
            if (before == null) {
                put("historyVersion", historyVersion?.takeIf { HISTORY_VERSION_PATTERN.matches(it) } ?: "0")
            }
        }
        before?.let { put("before", it.toString()) }
    }

internal sealed interface TranscriptReconciliation {
    data class Apply(val transcript: Transcript, val catchupTargetSeq: Long?) : TranscriptReconciliation
    data class KeepPrevious(val catchupTargetSeq: Long?) : TranscriptReconciliation
    data class RejectMismatch(val catchupTargetSeq: Long?) : TranscriptReconciliation
}

internal fun reconcileTranscriptResponse(
    chat: ChatKey,
    earlier: Boolean,
    previous: Transcript,
    requestHistoryVersion: String?,
    result: JSONObject,
    expectedSeq: Long,
): TranscriptReconciliation {
    val previousSeq = latestVisibleMessageSeq(previous.messages)
    if (!chat.group && !matchesConversationScope(result, chat.id)) {
        return TranscriptReconciliation.RejectMismatch(expectedSeq.takeIf { it > previousSeq })
    }
    val deltaMessages = transcriptMessages(result, chat.group)
    val from = positiveLong(result.opt("from"))
    // historyPage counts raw server messages in `from`, whereas `previous.messages` expands replyParts.
    // A matching `from-<hash>` prefix guarantees the whole cached transcript corresponds to server 0..<from.
    val incremental = !earlier && !chat.group && from > 0L &&
        requestHistoryVersion != null &&
        previous.historyVersion == requestHistoryVersion &&
        requestHistoryVersion.startsWith("$from-")
    val merged = when {
        earlier -> deltaMessages + previous.messages
        incremental -> previous.messages + deltaMessages
        chat.group && previous.messages.isNotEmpty() -> {
            val first = deltaMessages.firstOrNull()?.id
            val at = previous.messages.indexOfFirst { it.id == first }
            if (at >= 0) previous.messages.take(at) + deltaMessages else deltaMessages
        }
        else -> deltaMessages
    }
    val retainedEarlier = !earlier && (incremental || merged.size > deltaMessages.size)
    val nextBefore = if (retainedEarlier) previous.before else (result.opt("nextBefore") as? Number)?.toLong()
    val nextVersion = if (!chat.group && !earlier) {
        result.string("historyVersion")?.takeIf { HISTORY_VERSION_PATTERN.matches(it) }
    } else {
        previous.historyVersion
    }
    val incomingTargets = transcriptReplyTargets(result)
    val nextTargets = if (earlier || retainedEarlier) previous.replyTargets + incomingTargets else incomingTargets
    val updated = parseTranscript(result, chat.group, merged, nextBefore, historyVersion = nextVersion, replyTargets = nextTargets)
    if (earlier || chat.group) {
        return TranscriptReconciliation.Apply(updated, catchupTargetSeq = null)
    }
    val incomingSeq = latestVisibleMessageSeq(updated.messages)
    if (incomingSeq < previousSeq) {
        return TranscriptReconciliation.KeepPrevious(expectedSeq.takeIf { it > previousSeq })
    }
    if (incomingSeq < expectedSeq) {
        if (previous.loaded && incomingSeq == previousSeq && previousSeq > 0L) {
            return TranscriptReconciliation.KeepPrevious(expectedSeq)
        }
        return TranscriptReconciliation.Apply(updated, catchupTargetSeq = expectedSeq)
    }
    return TranscriptReconciliation.Apply(updated, catchupTargetSeq = null)
}

internal class RemoteChatCatchupController(
    private val scope: CoroutineScope,
    private val delaysMs: List<Long> = REMOTE_CHAT_CATCHUP_DELAYS_MS,
    private val delayFn: suspend (Long) -> Unit = { delay(it) },
) {
    var activeKey: ChatCatchupKey? = null
        private set
    private var targetSeq: Long = 0L
    var attemptCount: Int = 0
        private set
    private var job: Job? = null
    val hasScheduledRetry: Boolean get() = job?.isActive == true

    fun cancel(key: ChatCatchupKey? = null) {
        if (key != null && activeKey != key) return
        job?.cancel()
        job = null
        activeKey = null
        targetSeq = 0L
        attemptCount = 0
    }

    fun markCaughtUp(key: ChatCatchupKey) = cancel(key)

    fun reset(key: ChatCatchupKey? = null) = cancel(key)

    fun schedule(
        key: ChatCatchupKey,
        targetSeq: Long,
        inFlight: Boolean,
        immediate: Boolean = false,
        onRetry: () -> Unit,
    ): Boolean {
        if (targetSeq <= 0L) return false
        val same = activeKey == key && this.targetSeq >= targetSeq
        if (same) {
            if (hasScheduledRetry || attemptCount >= delaysMs.size) return false
        } else {
            cancel()
            activeKey = key
            this.targetSeq = targetSeq
            attemptCount = 0
        }
        if (inFlight) return false
        val useImmediate = immediate && attemptCount == 0
        val waitMs = if (useImmediate) 0L else delaysMs[attemptCount++]
        job = scope.launch {
            if (waitMs > 0L) delayFn(waitMs)
            job = null
            if (activeKey == key && this@RemoteChatCatchupController.targetSeq == targetSeq) {
                onRetry()
            }
        }
        return true
    }
}
