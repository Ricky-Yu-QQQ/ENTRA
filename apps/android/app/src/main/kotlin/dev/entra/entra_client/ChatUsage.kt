package dev.entra.entra_client

import androidx.compose.material3.Text
import androidx.compose.runtime.*
import kotlinx.coroutines.delay
import org.json.JSONObject
import java.util.Locale

internal fun chatUsageRows(data: JSONObject): List<Pair<String, String>> {
    fun count(key: String) = (data.opt(key) as? Number)?.toLong()?.takeIf { it >= 0 }
    fun format(value: Long?) = value?.let { String.format(Locale.US, "%,d", it) } ?: "—"
    val used = count("contextUsed")
    val window = count("contextWindow")?.takeIf { it > 0 }
    val percent = if (used != null && window != null) String.format(Locale.ROOT, "%.1f%%", used * 100.0 / window) else "—"
    val input = count("inputTokens")
    val output = count("outputTokens")
    val cached = count("cachedInputTokens")?.takeIf {
        !data.optBoolean("cacheHitUnavailable") && input != null && it <= input
    }
    val totals = if (input != null && cached != null) MobileTokenTotals(input, cached, output ?: 0) else null
    return listOf(
        "上下文占用" to percent,
        "最近一次 / 窗口" to "${format(used)} / ${format(window)}",
        "会话累计" to format(input?.plus(output ?: 0)),
        "缓存输入" to format(cached),
        "非缓存输入" to format(totals?.let { it.input - it.cached }),
        "输出" to format(output),
        "缓存命中率" to (totals?.hitRate ?: "—"),
    )
}

@Composable
internal fun ChatUsageSheet(model: Workbench, chat: ChatKey, running: Boolean, close: () -> Unit) {
    Sheet("上下文用量", close) {
        if (!model.connected) {
            Text("工作区离线，重新连接后可查看用量")
            return@Sheet
        }
        var refresh by remember(chat) { mutableIntStateOf(0) }
        val usage = rememberResource(model, "api/conversations/${chat.id}/usage", "$running/$refresh")
        LaunchedEffect(chat, running, usage.loading, usage.error) {
            if (running && !usage.loading && usage.error == null) {
                delay(5000)
                refresh++
            }
        }
        if (usage.status == 404) {
            Text("此会话暂时无法查看用量，请确认守护进程已更新")
        } else {
            ResourceFeedback(usage)
            usage.data?.let { data ->
                chatUsageRows(data).forEach { (label, value) -> DetailRow(label, value) }
            }
        }
    }
}
