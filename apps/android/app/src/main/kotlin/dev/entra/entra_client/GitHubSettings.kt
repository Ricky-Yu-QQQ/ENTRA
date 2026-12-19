package dev.entra.entra_client

import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import org.json.JSONObject

internal data class GitHubAccess(val account: String, val bot: String, val name: String, val repository: String, val writable: Boolean) {
    fun removal() = json("connectionId" to account, "agentId" to bot, "repository" to repository)
}

internal fun gitHubAccess(grant: JSONObject): List<GitHubAccess> {
    val repositories = grant.strings("repositories")
    val writable = if (grant.has("writeRepositories")) grant.strings("writeRepositories") else repositories
    return repositories.map { repo ->
        GitHubAccess(grant.text("connectionId"), grant.text("agentId"), grant.text("name"), repo,
            grant.text("access") == "write" && repo in writable)
    }
}

private val events = mapOf(
    "issue.opened" to "新建 Issue", "issue.closed" to "关闭 Issue", "issue.labeled" to "添加标签",
    "pr.opened" to "新建 PR", "pr.updated" to "更新提交", "pr.reviewRequested" to "请求评审",
    "pr.reviewSubmitted" to "提交评审", "pr.checksFailed" to "检查失败", "pr.merged" to "合并 PR",
    "comment" to "新增评论", "mention" to "提到我", "assigned" to "指派给我",
)

@Composable
internal fun GitHubSettings(model: Workbench) {
    val resource = rememberResource(model, "api/connectors/github/mobile".takeIf { model.connected })
    val grants = resource.data?.objects("grants").orEmpty()
    var selected by remember(model, model.connected) { mutableStateOf<GitHubAccess?>(null) }
    var pending by remember(model) { mutableStateOf(false) }
    RecordList {
        if (!model.connected) Text("连接工作区后查看 GitHub 授权。")
        else {
            ResourceFeedback(resource)
            if (grants.isEmpty() && !resource.loading && resource.error == null)
                EmptyState("暂无共享仓库", "在桌面端 GitHub 连接器的助手权限中开启设备共享。")
            for (grant in grants) {
                PhoneSection(grant.text("name")) {
                    gitHubAccess(grant).forEachIndexed { index, entry ->
                        if (index != 0) PanelDivider()
                        PhoneRow(entry.repository, detail = if (entry.writable) "读写 · 写入需审批" else "只读",
                            value = "撤销", enabled = !pending) { selected = entry }
                    }
                }
                val history = grant.objects("events")
                if (history.isNotEmpty()) PhoneSection("自动化记录") {
                    history.forEachIndexed { index, event ->
                        if (index != 0) PanelDivider()
                        PhoneRow(event.text("repository") + "#" + event.optInt("number"),
                            detail = events[event.text("event")] ?: event.text("event"), value = statusText(event.text("status")))
                    }
                }
            }
            TextButton(onClick = resource.retry, enabled = !resource.loading, colors = neutralTextColors()) { Text("刷新") }
        }
    }
    selected?.let { entry ->
        AlertDialog(onDismissRequest = { selected = null }, title = { Text("撤销仓库授权？") },
            text = { Text(entry.name + " 将无法再通过此连接器访问 " + entry.repository + "，相关自动化也会停止触发。") },
            dismissButton = { TextButton(onClick = { selected = null }, colors = neutralTextColors()) { Text("取消") } },
            confirmButton = {
                TextButton(onClick = {
                    selected = null
                    pending = true
                    model.mutate("api/connectors/github/mobile/revoke", entry.removal(), done = { pending = false })
                }, colors = neutralTextColors()) { Text("撤销") }
            })
    }
}
