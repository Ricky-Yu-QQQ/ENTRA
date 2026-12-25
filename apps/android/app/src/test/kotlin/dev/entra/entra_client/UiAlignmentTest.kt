package dev.entra.entra_client

import org.commonmark.ext.gfm.tables.TableBlock
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class UiAlignmentTest {
    private data class FakeGroupRow(val host: String, val id: String, val updated: String, val online: Boolean)

    @Test fun canonicalChannelKeyAndDeduplicationPreferDirectHost() {
        assertEquals("h1" to "c1", canonicalChannelKey("h1", "c1"))
        assertEquals("h1" to "c1", canonicalChannelKey("h2", "h1~c1"))
        val rows = listOf(
            FakeGroupRow("h2", "h1~c1", "2026-12-21T02:00:00Z", true),
            FakeGroupRow("h1", "c1", "2026-12-21T01:00:00Z", true),
            FakeGroupRow("h3", "c2", "2026-12-21T01:00:00Z", false),
            FakeGroupRow("h4", "h3~c2", "2026-12-21T02:00:00Z", true),
        )
        val deduped = deduplicateGroupEntries(rows, { it.host }, { it.id }, { it.updated }, { it.online })
        assertEquals(2, deduped.size)
        assertEquals("h1", deduped[0].host)
        assertEquals("c1", deduped[0].id)
        assertEquals("h3", deduped[1].host)
    }

    @Test fun previewTextStripsInlineAndTruncatedMarkdownWhileKeepingSnakeCase() {
        assertEquals("确认了，最新版本 1.3.22 中...", formatPreviewText("确认了，**最新版本 1.3.22 中..."))
        assertEquals("已合入 foo_bar_baz 报告", formatPreviewText("## 已合入 `foo_bar_baz` [报告](https://example.com)"))
        assertEquals("重要 结论", formatPreviewText("> **重要** *结论*"))
        assertEquals("hello", formatPreviewText("```kt\nhello\n```"))
    }

    @Test fun mentionQueryMatchesAtStartAndAfterSpaceButNotEmail() {
        assertEquals(MentionQuery(0, 1, ""), activeMentionQuery("@", 1))
        assertEquals(MentionQuery(0, 3, "al"), activeMentionQuery("@al", 3))
        assertEquals(MentionQuery(3, 6, "小蓝"), activeMentionQuery("请看 @小蓝", 6))
        assertNull(activeMentionQuery("user@example.com", 16))
        assertNull(activeMentionQuery("@alice done", 11))
    }

    @Test fun markdownTableExtractsRowsAndRendersNewlines() {
        val md = "| 场景 | 耗时 |\n| :--- | ---: |\n| 桌面发送 | 152 ms |\n| 模拟延迟 | 5.09 s |"
        val tableBlock = markdownBlocks(md).single() as TableBlock
        val table = extractMarkdownTable(tableBlock)
        assertEquals(2, table.headers.size)
        assertEquals(2, table.rows.size)
        assertEquals(org.commonmark.ext.gfm.tables.TableCell.Alignment.RIGHT, table.alignments[1])
        val rendered = markdownText(tableBlock, androidx.compose.ui.text.font.FontFamily.Monospace,
            androidx.compose.ui.graphics.Color.Gray, androidx.compose.ui.graphics.Color.Blue)
        val lines = rendered.text.lines()
        assertEquals(3, lines.size)
        assertTrue(lines[0].contains("场景") && lines[0].contains("耗时"))
        assertTrue(lines[1].contains("桌面发送") && lines[1].contains("152 ms"))
        assertTrue(lines[2].contains("模拟延迟") && lines[2].contains("5.09 s"))
    }

    @Test fun usageReportRoundTripsFiltersAndPropagatesUnavailableCacheHit() {
        val rows = listOf(
            UsageRow.fromApi(JSONObject("""{"day":"2026-12-20","agentId":"a","conversationId":"c1","providerId":"codex-app-server","inputTokens":1000,"cachedInputTokens":600,"outputTokens":200,"replies":1}"""), "h1", "Mac"),
            UsageRow.fromApi(JSONObject("""{"day":"2026-11-01","agentId":"b","conversationId":"c2","providerId":"grok-acp","inputTokens":500,"cachedInputTokens":null,"outputTokens":100,"replies":1}"""), "h2", "Linux"),
        )
        val report = UsageReport("2025-12-21", "2026-12-21", rows, listOf("Mac", "Linux"), listOf("Mini"), 123456L)
        val restored = UsageReport.fromJson(report.toJson())!!
        assertEquals(2, restored.rows.size)
        assertEquals(listOf("Mac", "Linux"), restored.includedHosts)
        assertEquals(listOf("Mini"), restored.unavailableHosts)
        val recent = restored.filterDays(30)
        assertEquals(1, recent.size)
        assertEquals("60.0%", aggregateUsageRows(recent).hitRate)
        assertEquals("—", aggregateUsageRows(restored.rows).hitRate)
    }

    @Test fun quotaEntryRoundTripsReadySnapshotsOnly() {
        val ready = JSONObject("""{"status":"ready","account":"me@example.com","windows":[{"pool":"codex","minutes":300,"remainingPercent":80}]}""")
        val entry = QuotaEntry(ready, 999L)
        val restored = QuotaEntry.fromJson(entry.toJson())
        assertNotNull(restored)
        assertEquals("ready", restored?.status)
        assertEquals(999L, restored?.updatedAtMs)
        assertNull(QuotaEntry.fromJson(QuotaEntry(JSONObject("""{"status":"failed"}"""), 10L).toJson()))
    }

    @Test fun connectorLabelsAndTraceActionLabelsMatchDesktop() {
        assertEquals("已停用", connectorPermissionSummary("outlook", "write", true))
        assertEquals("只读", connectorPermissionSummary("github", "read", false))
        assertEquals("读写 · 每次审批", connectorPermissionSummary("github", "write", false))
        assertEquals("发送邮件 · 免审批", connectorPermissionSummary("gmail", "write", true))
        assertEquals("已关闭", runtimeConnectorPolicyLabel("codex-app-server", listOf("codex-app-server"), listOf()))
        assertEquals("写入需审批", runtimeConnectorPolicyLabel("grok-acp", listOf(), listOf("grok-acp")))
        assertEquals("免审批", runtimeConnectorPolicyLabel("grok-acp", listOf(), listOf()))
        assertEquals("已开启", runtimeConnectorPolicyLabel("grok-acp", listOf(), null))
        assertEquals("运行命令", traceActionLabel("commandExecution", "command"))
        assertEquals("读取文件", traceActionLabel("read_file", "tool"))
        assertEquals("运行命令", traceActionLabel("echo hi; ls", "tool"))
        assertEquals("自定义步骤", traceActionLabel("自定义步骤", "commentary"))
    }

    @Test fun traceRefsAttachToFirstSplitPart() {
        val history = json(
            "messages" to JSONArray(listOf(json("id" to "m1", "role" to "assistant", "content" to "AB"))),
            "replyParts" to json("m1" to JSONArray(listOf("A", "B"))),
            "traceRefs" to json("m1" to json("version" to "abc123", "count" to 4)),
        )
        val rows = transcriptMessages(history, group = false)
        assertEquals(TraceRef("abc123", 4), rows[0].traceRef)
        assertNull(rows[1].traceRef)
    }

    @Test fun attachmentLimitsSanitizationAndEncodingMatchServerRules() {
        assertNull(validateAttachmentLimits(emptyList(), 1024L))
        assertNotNull(validateAttachmentLimits(emptyList(), 0L))
        assertNotNull(validateAttachmentLimits(emptyList(), MAX_CHAT_ATTACHMENT_BYTES + 1L))
        assertNotNull(validateAttachmentLimits(listOf(3L * 1024 * 1024, 2L * 1024 * 1024), 2L * 1024 * 1024))
        assertNotNull(validateAttachmentLimits(List(MAX_CHAT_ATTACHMENTS) { 10L }, 10L))
        assertEquals("a_b_c.txt", sanitizeAttachmentName("a/b\nc.txt"))
        assertEquals("attachment", sanitizeAttachmentName("   "))
        assertEquals("image/png", normalizeAttachmentMime("IMAGE/PNG; charset=utf-8"))
        assertEquals("application/octet-stream", normalizeAttachmentMime("not a mime"))
        val draft = encodeDraftAttachment("hello.txt", "text/plain", "hi".encodeToByteArray())
        assertEquals("aGk=", draft.bytesBase64)
        assertEquals(2L, draft.sizeBytes)
        assertFalse(draft.isImage)
        assertEquals("aGk=", draft.toRequestJson().getString("bytes"))
    }

    @Test fun promptFailuresProviderLabelsAndTaskActivitiesMatchDesktop() {
        assertTrue(promptFailureText("grok_quota").contains("402"))
        assertTrue(promptFailureText("routing").contains("路由"))
        assertTrue(promptFailureText("agy_config").contains("Antigravity"))
        assertTrue(promptFailureText("agy_missing").contains("模型列表"))
        assertTrue(promptFailureText("internal").contains("内部错误"))
        assertTrue(promptFailureText("unknown", isAssistant = true).contains("中断"))
        assertTrue(promptFailureText("unknown", isAssistant = false).contains("未收到回复"))
        assertEquals("OpenCode", providerLabel("opencode-acp"))
        assertEquals("Antigravity", providerLabel("antigravity-acp"))
        assertEquals("Dot", providerLabel("external-dot-mcp"))
        assertEquals("派发任务", taskActivityLabel("started"))
        assertEquals("已补充任务信息", taskActivityLabel("started", taskUpdateByUser = true))
        assertEquals("完成任务", taskActivityLabel("completed"))
        assertEquals("已收到结果", taskActivityLabel("completed", delivery = "queued"))
        assertEquals("已收到结果", taskActivityLabel("completed", delivery = "context"))
        assertEquals("完成任务", taskActivityLabel("completed", delivery = "reported"))
        assertEquals("已交付", taskActivityLabel("completed", delivery = "reported", reportId = "message"))
        assertEquals("派发任务", taskActivityLabel("started", delivery = "queued"))
    }

    @Test fun workspaceListsKeepUserChoicesAcrossIndexReloads() {
        fun side(id: String, origin: String?, auto: Boolean?, archived: Boolean = false) = Thread(
            JSONObject().put("id", id).put("agentId", "bot").put("title", id),
            JSONObject().put("kind", "side").put("workspaceOrigin", origin).put("autoArchive", auto)
                .put("archivedAt", if (archived) "2026-12-21" else null),
            cached = true,
        )
        val kept = side("keep", "bot", false)
        val manual = side("manual", "user", false)
        val old = side("old", null, null)
        val temporary = side("scratch", "bot", true)
        val archived = kept.copy(archived = true)
        val others = listOf(temporary, side("done", "bot", true, true), side("unknown", "bot", null),
            kept.copy(botId = "other"), manual.copy(kind = "main"))
        val choices = (others + listOf(manual, old, archived)).listedWorkspaces("bot")
        assertEquals(listOf(manual, old), choices.filterNot(Thread::archived))
        assertEquals(listOf(archived), choices.filter(Thread::archived))
        assertEquals(listOf(kept), (others + kept).listedWorkspaces("bot"))
        assertTrue(temporary.temporary)
    }

    @Test fun threadParsesRuntimeOverrideAndTranscriptParsesRoundTwoFields() {
        val row = JSONObject("""{"id":"t1","agentId":"a1","title":"Side","updatedAt":"2026-12-21T00:00:00Z","workspacePath":"/w","runtimeOverride":{"providerId":"grok-acp","modelName":"grok-3","reasoningEffort":"high"}}""")
        val thread = Thread(row, JSONObject("""{"kind":"side","workspaceOrigin":"bot","autoArchive":false}"""))
        assertEquals(RuntimeOverride("grok-acp", "grok-3", "high"), thread.runtimeOverride)
        assertNull(Thread(JSONObject("""{"id":"t2","agentId":"a1","title":"Main","updatedAt":"","workspacePath":"/w"}"""), null).runtimeOverride)

        val single = parseTranscript(
            JSONObject("""{"queuedPrompts":[{"id":"q1","content":"follow up","status":"queued","steerRunId":"r1","steerUnsupported":false}],"promptFailures":{"m1":"grok_quota"}}"""),
            group = false, merged = emptyList(), nextBefore = null,
        )
        assertEquals(1, single.queuedPrompts.size)
        assertEquals("r1", single.queuedPrompts[0].steerRunId)
        assertEquals("grok_quota", single.promptFailures["m1"])

        val group = parseTranscript(
            JSONObject("""{"failed":[{"prompt":"p1","agentId":"a1","attempts":2}],"retryStates":[{"prompt":"p1","agentId":"a1","state":"running"}],"taskActivities":[{"id":"act1","agentId":"a1","createdAt":"2026-12-21T00:00:00Z","taskId":"tk1","taskTitle":"Check","workspaceActivity":"started","workspaceId":"ws1"}],"runs":{"r1":{},"r2":{}}}"""),
            group = true, merged = emptyList(), nextBefore = null,
        )
        assertEquals(1, group.channelFailures.size)
        assertEquals(2, group.channelFailures[0].attempts)
        assertEquals("running", group.channelRetryStates[0].state)
        assertEquals("ws1", group.channelTaskActivities[0].workspaceId)
        assertEquals(2, group.channelRunsCount)
    }
}
