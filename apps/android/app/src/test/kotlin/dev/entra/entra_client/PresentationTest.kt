package dev.entra.entra_client

import org.junit.Assert.*
import org.junit.Test

class PresentationTest {
    @Test fun usageLevelsSeparateInactiveDaysAndCapAtFour() {
        assertEquals(listOf(0, 1, 1, 2, 3, 4), listOf(0L, 1L, 25L, 50L, 75L, 100L).map { usageLevel(it, 100L) })
        assertEquals(0, usageLevel(0, 0))
    }

    @Test fun sendOnlyHighlightsActionableOrPendingStates() {
        assertFalse(sendHighlighted(false, false, false))
        assertTrue(sendHighlighted(true, false, false))
        assertTrue(sendHighlighted(false, true, false))
        assertTrue(sendHighlighted(false, false, true))
    }

    @Test fun channelTitlePreservesExplicitNameAndBoundsFallback() {
        assertEquals("读书", channelTitle(" 读书 ", listOf("甲")))
        assertEquals("甲、乙", channelTitle(" ", listOf("甲", "乙")))
        assertTrue(channelTitle("", List(32) { "甲".repeat(24) }).length <= 160)
    }

    @Test fun usageCalendarUsesExclusiveUtcEndAndCountsLeapDay() {
        val days = usageCalendar("2024-03-01", mapOf("2024-02-29" to 9L, "2024-03-01" to 10L))
        assertEquals(365, days.size)
        assertEquals(9L, days.last())
        assertEquals(9L, days.sum())
        assertTrue(usageCalendar("invalid", emptyMap()).isEmpty())
    }
}
