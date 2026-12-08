package dev.entra.entra_client

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class StartupDiagnosticsTest {
    @Test fun reportsNestedStartupFailuresWithoutExceptionMessages() {
        val cause = UnsatisfiedLinkError("https://example.test/invite?code=private-code")
        val error = IllegalStateException("Bearer private-token", cause)
        val report = startupStack(error)

        assertTrue(report.contains("java.lang.IllegalStateException"))
        assertTrue(report.contains("Caused by: java.lang.UnsatisfiedLinkError"))
        assertTrue(report.contains("StartupDiagnosticsTest.kt"))
        assertFalse(report.contains("private-code"))
        assertFalse(report.contains("private-token"))
    }
}
