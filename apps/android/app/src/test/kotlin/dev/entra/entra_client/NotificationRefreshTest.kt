package dev.entra.entra_client

import org.json.JSONObject
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NotificationRefreshTest {
    @Test fun ignoresUnrelatedUpdatesAndStaleReceipts() {
        val latest = JSONObject("""{"messageId":"new","version":1,"read":false}""")
        val receipt = JSONObject("""{"notification":{"messageId":"new","version":2}}""")
        assertFalse(needsNotificationRefresh(JSONObject(), latest))
        assertFalse(needsNotificationRefresh(receipt, latest.put("messageId","other")))
        assertTrue(needsNotificationRefresh(receipt, latest.put("messageId","new")))
        assertFalse(needsNotificationRefresh(receipt, latest.put("version",2)))
    }
}
