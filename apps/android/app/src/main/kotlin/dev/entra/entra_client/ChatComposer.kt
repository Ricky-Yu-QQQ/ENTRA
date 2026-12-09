package dev.entra.entra_client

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
