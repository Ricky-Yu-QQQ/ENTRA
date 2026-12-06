package dev.entra.entra_client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class CredentialsTest {
    @Test fun restoresTheFlutterPairingWithoutUsingItsEphemeralProxyPort() {
        val old = json(
            "baseUrl" to "http://127.0.0.1:54321/",
            "tailnetEndpoint" to "http://entra.example.ts.net:3192/workspace",
            "deviceToken" to "fixture-device-token",
            "serverPubKey" to "fixture-key",
            "deviceId" to "fixture-device",
        )
        val restored = Credentials.decode(old.toString())
        assertEquals("http://entra.example.ts.net:3192/workspace", restored.host.toString())
        assertEquals("fixture-device-token", restored.token)
        assertEquals("fixture-device", restored.deviceId)
        assertEquals(restored, Credentials.decode(restored.encode()))
    }

    @Test fun restoresTheDaemonPortForBareTailnetNames() {
        assertEquals("http://entra.example.ts.net:3192/", endpoint("entra.example.ts.net").toString())
        assertEquals("https://entra.example.ts.net/", endpoint("https://entra.example.ts.net").toString())
    }

    @Test fun rejectsEndpointsWithEmbeddedCredentialsOrQueryParameters() {
        assertThrows(IllegalArgumentException::class.java) { endpoint("https://user@entra.example.ts.net") }
        assertThrows(IllegalArgumentException::class.java) { endpoint("https://entra.example.ts.net/?arg=1") }
    }
}
