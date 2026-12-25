package dev.entra.entra_client

import androidx.compose.material3.*
import androidx.compose.runtime.*
import java.util.UUID
import org.json.JSONObject

internal fun wakeLimit(value: String) = value.toIntOrNull()?.takeIf { it in 1..1024 }
internal fun wakeControl(row: JSONObject, action: String, request: String) = json(
    "chain" to row.getString("chain"), "cycle" to row.getInt("cycle"),
    "action" to action, "requestId" to request
)

@Composable
internal fun WakeBanner(model: Workbench, running: Boolean, open: () -> Unit) {
    val data = rememberResource(model, "api/automatic-wakes", running.toString())
    val paused = data.data?.objects("paused").orEmpty()
    if (paused.isNotEmpty()) {
        TextButton(onClick = open) { Text("自动唤醒已达上限 · 查看 ${paused.size} 条暂停链") }
    }
}

@Composable
internal fun AutomaticWakeSheet(model: Workbench, close: () -> Unit) {
    Sheet("自动唤醒设置", close) {
        if (!model.connected) {
            Text("工作区离线，请重新连接后操作")
            return@Sheet
        }
        val path = "api/automatic-wakes"
        val resource = rememberResource(model, path)
        ResourceFeedback(resource)
        var busy by remember { mutableStateOf(false) }
        var error by remember { mutableStateOf("") }
        fun submit(endpoint: String, body: JSONObject) {
            busy = true
            error = ""
            model.mutate(endpoint, body, done = { busy = false; resource.retry() }, onError = { error = it })
        }
        if (error.isNotEmpty()) Text(error, color = MaterialTheme.colorScheme.error)
        resource.data?.let { data ->
            var limit by remember(data.optInt("limit")) { mutableStateOf(data.optInt("limit").toString()) }
            OutlinedTextField(limit, { limit = it }, singleLine = true, label = { Text("每周期自动唤醒上限（1–1024）") },
                isError = wakeLimit(limit) == null)
            TextButton({ submit(path, json("limit" to wakeLimit(limit))) }, enabled = !busy && wakeLimit(limit) != null) {
                Text("保存上限")
            }
            data.objects("late").forEach { row ->
                Text("旧周期迟到记录 ${row.optInt("cycle")} · ${row.text("parent")} → ${row.text("event")}")
            }
            data.objects("paused").forEach { row ->
                key(row.text("chain"), row.optInt("cycle")) {
                    var show by remember { mutableStateOf(false) }
                    Text("自动唤醒已达上限 · 第 ${row.optInt("cycle")} 周期 · ${row.optInt("used")}/${row.optInt("cap")} · ${row.optInt("pending")} 项待办")
                    TextButton({ show = !show }) { Text(if (show) "收起记录" else "查看记录") }
                    if (show) (row.strings("summary") + row.strings("history")).forEach { Text(it) }
                    for ((action, label) in listOf("continue" to "继续自动链", "stop" to "停止自动链")) {
                        val request = remember(action) { UUID.randomUUID().toString() }
                        TextButton({ submit("$path/control", wakeControl(row, action, request)) }, enabled = !busy) { Text(label) }
                    }
                }
            }
        }
    }
}
