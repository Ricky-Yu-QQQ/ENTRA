package dev.entra.entra_client

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

class ChatUsageTest {
    @Test fun reviewUsageKeepsBothSourcesAndMissingCounts() {
        val review = JSONObject("""{"id":"r","wakeInputs":2,"sources":[{"taskId":"a"},{"dispatchId":"b"}],"input":0}""")
        val text = taskRunUsage(review)
        assertEquals(true, text.contains("来源 a、b"))
        assertEquals(true, text.contains("0 / — / —"))
        assertEquals(true, text.contains("唤醒输入 2"))
    }

    @Test fun contextChangesIndependentlyOfTotals() {
        val data = JSONObject("""{"contextUsed":8700,"contextWindow":10000,"inputTokens":12000,"outputTokens":400,"cachedInputTokens":9000}""")
        val rows = chatUsageRows(data).toMap()
        assertEquals("87.0%", rows["上下文占用"])
        assertEquals("8,700 / 10,000", rows["最近一次 / 窗口"])
        assertEquals("12,400", rows["会话累计"])
        assertEquals("3,000", rows["非缓存输入"])
        assertEquals("75.0%", rows["缓存命中率"])
        val next = chatUsageRows(data.put("contextUsed", 1500)).toMap()
        assertEquals("15.0%", next["上下文占用"])
        assertEquals(rows["会话累计"], next["会话累计"])
    }

    @Test fun missingOrIncompatibleCountsAreUnknown() {
        val data = JSONObject("""{"contextUsed":0,"contextWindow":0,"inputTokens":10,"cachedInputTokens":11}""")
        assertEquals("—", chatUsageRows(data).toMap()["上下文占用"])
        assertEquals("—", chatUsageRows(data).toMap()["非缓存输入"])
        data.put("cachedInputTokens", 5).put("cacheHitUnavailable", true)
        assertEquals("—", chatUsageRows(data).toMap()["缓存命中率"])
        assertEquals("—", chatUsageRows(JSONObject()).toMap()["会话累计"])
    }
}
