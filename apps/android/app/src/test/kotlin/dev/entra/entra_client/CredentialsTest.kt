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
    @Test fun doesNotClaimV2ForLegacyWrites() {
        var version: String? = null
        val client = okhttp3.OkHttpClient.Builder().addInterceptor { chain ->
            if (chain.request().method == "GET") return@addInterceptor okhttp3.Response.Builder()
                .request(chain.request()).protocol(okhttp3.Protocol.HTTP_1_1).code(404).message("legacy")
                .body(okhttp3.ResponseBody.create(null, "")).build()
            version = chain.request().header("X-Entra-Execution")
            throw java.io.IOException("offline")
        }.build()
        var connection = Connection(endpoint("http://127.0.0.1:3192"), "test", client)
        assertThrows(java.io.IOException::class.java) {
            connection.call("api/conversations/main/prompt", json("content" to "test"))
        }
        assertEquals(null, version)
    }
}

class ExecutionCapabilitiesTest {
    @Test fun checksCapabilitiesBeforeSendingAndValidatesReceipt() {
        val paths = mutableListOf<String>()
        var caps = """{"version":1}"""
        var receipt = """{"requestId":"other"}"""
        val client = okhttp3.OkHttpClient.Builder().addInterceptor { chain ->
            val req = chain.request()
            paths.add(req.url.encodedPath)
            val read = req.method == "GET"
            okhttp3.Response.Builder().request(req).protocol(okhttp3.Protocol.HTTP_1_1)
                .code(if (read && !caps.contains("schemaVersion") && req.url.encodedPath.contains("/runtime/")) 404 else if (read) 200 else 202).message("fixture")
                .body(okhttp3.ResponseBody.create(null, if (read) caps else receipt)).build()
        }.build()
        var connection = Connection(endpoint("http://127.0.0.1:3192"), "test", client)
        val run = java.util.UUID.randomUUID().toString()
        fun submit() = connection.call("api/conversations/main/prompt", json("content" to "test", "runId" to run))
        assertThrows(ApiError::class.java) { submit() }
        assertEquals(listOf("/api/runtime/capabilities","/api/execution/capabilities"), paths)
        caps = """{"version":2,"turns":true,"completeResults":true,"messageUnits":16000}"""
        assertThrows(ApiError::class.java) { submit() }
        receipt = json("requestId" to run, "turnId" to java.util.UUID.randomUUID().toString()).toString()
        assertEquals(run, submit().getString("requestId"))
        connection = Connection(endpoint("http://127.0.0.1:3192"), "test", client)
        val before = paths.size
        caps = """{"schemaVersion":41,"privateSubmission":true,"messageUnits":8000}"""
        assertThrows(ApiError::class.java) { submit() }
        receipt = json("runId" to run, "taskId" to java.util.UUID.randomUUID().toString()).toString()
        assertEquals(run, submit().getString("runId"))
        assertEquals(listOf("/api/runtime/capabilities"), paths.drop(before).filter { it.endsWith("capabilities") })
        assertEquals(4, paths.count { it.endsWith("/prompt") })
    }
}
