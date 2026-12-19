package dev.entra.entra_client

internal fun sendHighlighted(enabled: Boolean, stopping: Boolean, sending: Boolean) =
    enabled || stopping || sending

private val summaryWhitespace = Regex("\\s+")

internal fun executionLabel(state: String, runId: String?, step: String?, messages: List<Message>): String? {
    if (runId == null) return null
    val phase = when (state) {
        "thinking" -> "思考中"
        "working" -> "执行中"
        else -> return null
    }
    val prompt = messages.lastOrNull { it.mine && it.run == runId }
    val text = step ?: prompt?.content?.ifBlank { if (prompt.artifacts.isEmpty()) "" else "处理附件" }.orEmpty()
    val brief = text.trim().replace(summaryWhitespace, " ")
    if (brief.isEmpty()) return phase
    val excerpt = if (brief.length > 36) brief.take(35).trimEnd { it.isHighSurrogate() } + "…" else brief
    return "$phase · $excerpt"
}

private val orderedItem = Regex("^([ \t]*)(\\d{1,9})([.)])([ \t]+)(.*)$")
private val codeFence = Regex("^ {0,3}(`{3,}|~{3,})(.*)$")

internal fun continueOrderedList(text: String, cursor: Int): String? {
    if (cursor !in 1..text.length || (cursor < text.length && text[cursor] != '\n')) return null
    val start = text.lastIndexOf('\n', cursor - 1) + 1
    val (indent, number, delimiter, spaces, item) =
        orderedItem.matchEntire(text.substring(start, cursor))?.destructured ?: return null

    var fence = ""
    for (line in text.substring(0, start).lineSequence()) {
        val (marker, suffix) = codeFence.matchEntire(line)?.destructured ?: continue
        if (fence.isEmpty()) fence = marker
        else if (marker[0] == fence[0] && marker.length >= fence.length && suffix.isBlank()) fence = ""
    }
    if (fence.isNotEmpty()) return null
    if (item.isBlank()) return text.removeRange(start, cursor)
    val next = (number.toInt() + 1).toString().padStart(number.length, '0')
    if (next.length > 9) return null
    return text.substring(0, cursor) + "\n$indent$next$delimiter$spaces" + text.substring(cursor)
}
