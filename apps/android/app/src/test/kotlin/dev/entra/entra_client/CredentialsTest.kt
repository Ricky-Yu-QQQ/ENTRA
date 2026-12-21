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

class ExecutionNegotiationTest {
    @Test fun declaresVersionForPrivateWrites() {
        var version: String? = null
        val client = okhttp3.OkHttpClient.Builder().addInterceptor { chain ->
            version = chain.request().header("X-Entra-Execution")
            throw java.io.IOException("offline")
        }.build()
        val connection = Connection(endpoint("http://127.0.0.1:3192"), "test", client)
        assertThrows(java.io.IOException::class.java) {
            connection.call("api/conversations/main/prompt", json("content" to "test"))
        }
        assertEquals("2", version)
    }
}
