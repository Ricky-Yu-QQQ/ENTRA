package dev.entra.entra_client
import org.junit.Test
import org.junit.Assert.*

class AutomaticWakeTest {
    @Test fun limitsAndControls() {
        listOf("0","1025","1.5","").forEach { assertNull(wakeLimit(it)) }
        assertEquals(1,wakeLimit("1"))
        assertEquals(1024,wakeLimit("1024"))
        val row=json("chain" to "a","cycle" to 2)
        val control=wakeControl(row,"continue","key")
        assertEquals("a",control.getString("chain"))
        assertEquals(2,control.getInt("cycle"))
        assertEquals("key",control.getString("requestId"))
    }
}
