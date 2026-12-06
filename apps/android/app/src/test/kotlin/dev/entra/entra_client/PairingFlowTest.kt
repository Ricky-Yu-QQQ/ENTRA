package dev.entra.entra_client

import java.time.Instant
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class PairingFlowTest {
    private val start = Instant.parse("2026-12-06T08:00:00Z")
    private val login = "https://login.tailscale.com/a/fixture-example"
    private val code = "A".repeat(43)

    private fun qr(expiresAt: Instant = start.plusSeconds(300)) = json(
        "version" to 1, "tailnetEndpoint" to "entra.example.ts.net:3192",
        "pairCode" to code, "serverPubKey" to "B".repeat(59), "expiresAt" to expiresAt.toString(),
    )

    @Test fun continuesTheSameRequestAfterLoginAndApproval() = runBlocking {
        val request = PairingRequest.parse(qr().toString(), "", start)
        val states = ArrayDeque(listOf(
            TailnetStatus("Starting", null),
            TailnetStatus.decode("""{"state":"NeedsLogin","loginUrl":"$login"}"""),
            TailnetStatus.decode("""{"state":"NeedsLogin","login":"$login"}"""),
            TailnetStatus("NeedsMachineAuth", null),
            TailnetStatus("Running", null),
        ))
        var time = start
        var statusChecks = 0
        val changes = mutableListOf<PairingProgress>()
        waitForTailnet(request, {
            if (statusChecks++ == 2) throw java.io.IOException("Test network change")
            states.removeFirst()
        }, { changes.add(it) },
            now = { time }, pause = { time = time.plusMillis(it) })

        assertEquals(listOf(PairingProgress.Login(tailscaleLoginUrl(login)!!), PairingProgress.Approval), changes)
        assertEquals(code, request.code)
        assertEquals("entra.example.ts.net", request.host.host)
        assertEquals(start.plusSeconds(5), time)
    }

    @Test fun alreadyConnectedSkipsTheBrowser() = runBlocking {
        val request = PairingRequest.parse(code, "entra.example.ts.net", start)
        var waited = false
        waitForTailnet(request, { TailnetStatus("Running", null) },
            update = { error("Already connected, no login or approval expected") }, now = { start }, pause = { waited = true })
        assertFalse(waited)
    }

    @Test fun anExpiredCodeNeverContinuesFromLoginToRedemption() {
        val request = PairingRequest.parse(qr(start.plusSeconds(2)).toString(), "", start)
        var time = start
        var nativeChecks = 0
        val failure = assertThrows(IllegalArgumentException::class.java) {
            runBlocking {
                waitForTailnet(request, {
                    nativeChecks++
                    TailnetStatus("NeedsLogin", tailscaleLoginUrl(login))
                }, update = {}, now = { time }, pause = { time = time.plusMillis(it) })
            }
        }
        assertEquals("配对码已过期，请在桌面端生成新的二维码", failure.message)
        assertEquals(2, nativeChecks)
    }

    @Test fun rejectsUntrustedLoginLinksAndInvalidPairingInput() {
        assertNull(tailscaleLoginUrl("https://other.example/a/test"))
        assertNull(tailscaleLoginUrl("http://login.tailscale.com/a/test"))
        assertNull(tailscaleLoginUrl("https://account@login.tailscale.com/a/test"))
        assertNull(tailscaleLoginUrl("https://login.tailscale.com/login"))
        assertThrows(IllegalArgumentException::class.java) {
            PairingRequest.parse(qr().put("version", 2).toString(), "", start)
        }
        assertThrows(IllegalArgumentException::class.java) {
            PairingRequest.parse(qr().put("pairCode", "invalid").toString(), "", start)
        }
        assertThrows(IllegalArgumentException::class.java) {
            PairingRequest.parse(qr(start).toString(), "", start)
        }
    }
}
