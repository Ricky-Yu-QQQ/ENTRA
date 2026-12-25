package dev.entra.entra_client

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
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

private val connectorApps = listOf(
    Triple("github", "GitHub", "代码、Issue、PR 评审与自动化"),
    Triple("gmail", "Gmail", "搜索、阅读和发送 Gmail 邮件"),
)

private val runtimeConnectors = listOf(
    "codex-app-server" to "Codex",
    "grok-acp" to "Grok Build",
)

private val events = mapOf(
    "issue.opened" to "新建 Issue", "issue.closed" to "关闭 Issue", "issue.labeled" to "添加标签",
    "pr.opened" to "新建 PR", "pr.updated" to "更新提交", "pr.reviewRequested" to "请求评审",
    "pr.reviewSubmitted" to "提交评审", "pr.checksFailed" to "检查失败", "pr.merged" to "合并 PR",
    "comment" to "新增评论", "mention" to "提到我", "assigned" to "指派给我",
)

internal fun connectorPermissionSummary(kind: String, access: String, autoApprove: Boolean): String = when {
    kind == "outlook" -> "已停用"
    access != "write" -> "只读"
    kind == "gmail" -> if (autoApprove) "发送邮件 · 免审批" else "发送邮件 · 每次审批"
    else -> if (autoApprove) "读写 · 免审批" else "读写 · 每次审批"
}

internal fun runtimeConnectorPolicyLabel(id: String, disabled: List<String>, ask: List<String>?): String = when {
    id in disabled -> "已关闭"
    ask == null -> "已开启"
    id in ask -> "写入需审批"
    else -> "免审批"
}

@Composable
internal fun ConnectorsScreen(model: Workbench) {
    val resource = rememberResource(model, "api/connectors/mobile".takeIf { model.connected })
    if (resource.status == 404) {
        GitHubSettings(model)
        return
    }
    val data = resource.data
    var selected by remember(model, model.connected) { mutableStateOf<GitHubAccess?>(null) }
    var pending by remember(model) { mutableStateOf(false) }
    val colors = MaterialTheme.colorScheme

    RecordList {
        if (!model.connected) {
            Text("连接工作区后查看连接器状态。", style = MaterialTheme.typography.bodyMedium, color = colors.onSurfaceVariant)
            return@RecordList
        }
        ResourceFeedback(resource)
        if (data != null) {
            val accounts = data.objects("accounts")
            val grants = data.objects("grants")
            val nativeDisabled = data.strings("nativeDisabled")
            val nativeAsk = if (data.has("nativeAsk")) data.strings("nativeAsk") else null
            val deliveries = data.optJSONObject("github")?.objects("deliveries").orEmpty()
            val rulesCount = data.optJSONObject("github")?.optInt("rulesCount") ?: 0

            // Older daemons may still advertise a writable grant for this account.
            val retired = accounts.filter { it.text("kind") == "outlook" }
            if (retired.isNotEmpty()) {
                PhoneSection("Outlook · 已停用") {
                    retired.forEachIndexed { index, account ->
                        if (index > 0) PanelDivider()
                        PhoneRow(
                            account.string("nickname") ?: account.text("label"),
                            detail = "请在桌面端「连接器」中前往 Microsoft 撤权，并在各主机断开旧账号。",
                        )
                    }
                }
            }

            for ((kind, title, subtitle) in connectorApps) {
                val appAccounts = accounts.filter { it.text("kind") == kind }
                val connectedCount = appAccounts.count { !it.optBoolean("needsSignIn") }
                val sectionHeader = when {
                    appAccounts.isEmpty() -> "$title · 未连接"
                    connectedCount > 0 -> "$title · 已连接 $connectedCount 个账号"
                    else -> "$title · 需要重新登录"
                }
                PhoneSection(sectionHeader) {
                    if (appAccounts.isEmpty()) {
                        PhoneRow("未连接账号", detail = subtitle)
                    } else {
                        appAccounts.forEachIndexed { accountIndex, account ->
                            if (accountIndex > 0) PanelDivider()
                            val accountId = account.text("id")
                            val displayName = account.string("nickname") ?: account.text("label")
                            val needsSignIn = account.optBoolean("needsSignIn")
                            val canWrite = account.optBoolean("canWrite")
                            val accessDesc = when {
                                needsSignIn -> "需要重新登录"
                                kind == "gmail" -> if (canWrite) "可读取和发送邮件" else "只读"
                                else -> if (canWrite) "可读写" else "只读 · 重新授权可开启写入"
                            }
                            val detail = listOfNotNull(
                                account.text("label").takeIf { account.string("nickname") != null },
                                accessDesc,
                            ).joinToString(" · ")
                            PhoneRow(displayName, detail = detail)

                            val accountGrants = grants.filter { it.text("connectionId") == accountId }
                            if (accountGrants.isEmpty()) {
                                PhoneRow("尚未授权 Bot", compact = true, enabled = false)
                            }
                            for (grant in accountGrants) {
                                PanelDivider()
                                val agentName = grant.string("agentName") ?: grant.string("name") ?: grant.text("agentId")
                                val access = grant.text("access")
                                val autoApprove = grant.optBoolean("autoApproveWrites")
                                val repos = grant.strings("repositories")
                                val writeRepos = if (grant.has("writeRepositories")) grant.strings("writeRepositories") else repos
                                val revocable = kind == "github" && grant.optBoolean("mobileRevocable")
                                val tags = buildList {
                                    add(connectorPermissionSummary(kind, access, autoApprove))
                                    if (grant.string("githubMobile") == "manage") add("已共享给配对设备")
                                    if (grant.string("githubIdentity") == "bot") add("GitHub App [bot]")
                                }
                                if (revocable && repos.isNotEmpty()) {
                                    Text(
                                        "$agentName · ${tags.joinToString(" · ")}",
                                        Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = colors.onSurfaceVariant,
                                    )
                                    val entries = gitHubAccess(JSONObject(grant.toString()).put("name", agentName))
                                    for (entry in entries) {
                                        PhoneRow(
                                            entry.repository,
                                            detail = if (entry.writable) "读写 · 写入需审批" else "只读",
                                            value = "撤销",
                                            compact = true,
                                            enabled = !pending,
                                        ) { selected = entry }
                                    }
                                } else {
                                    val detailParts = buildList {
                                        addAll(tags)
                                        if (repos.isNotEmpty()) add(repos.joinToString(", "))
                                        if (writeRepos.isNotEmpty() && access == "write" && writeRepos != repos) {
                                            add("可写：${writeRepos.joinToString(", ")}")
                                        }
                                    }
                                    PhoneRow(agentName, detail = detailParts.joinToString(" · "), compact = true)
                                }
                            }

                            if (kind == "github") {
                                val relatedEvents = deliveries.filter { it.text("connectionId") == accountId }
                                if (relatedEvents.isNotEmpty()) {
                                    PanelDivider()
                                    Text(
                                        if (rulesCount > 0) "自动化记录（$rulesCount 条规则）" else "自动化记录",
                                        Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = colors.onSurfaceVariant,
                                    )
                                    relatedEvents.take(10).forEachIndexed { idx, event ->
                                        if (idx > 0) PanelDivider()
                                        PhoneRow(
                                            event.text("repository") + "#" + event.optInt("number"),
                                            detail = events[event.text("event")] ?: event.text("event"),
                                            value = event.string("status")?.let(::statusText),
                                            compact = true,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }

            PhoneSection("运行时自带连接器") {
                runtimeConnectors.forEachIndexed { index, (id, name) ->
                    if (index > 0) PanelDivider()
                    PhoneRow(
                        name,
                        value = runtimeConnectorPolicyLabel(id, nativeDisabled, nativeAsk),
                        leading = { RuntimeBadge(id) },
                        compact = true,
                    )
                }
            }

            Text(
                "连接新账号、配置 OAuth 与修改授权策略请在桌面端「连接器」中进行。",
                Modifier.padding(horizontal = 4.dp),
                style = MaterialTheme.typography.bodySmall,
                color = colors.onSurfaceVariant,
            )
        }
        TextButton(onClick = resource.retry, enabled = !resource.loading, colors = neutralTextColors()) {
            Text("刷新")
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
                    model.mutate("api/connectors/github/mobile/revoke", entry.removal(), done = { pending = false }) {
                        resource.retry()
                    }
                }, colors = neutralTextColors()) { Text("撤销") }
            })
    }
}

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
