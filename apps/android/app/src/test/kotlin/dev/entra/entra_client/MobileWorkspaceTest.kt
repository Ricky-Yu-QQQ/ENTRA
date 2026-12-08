package dev.entra.entra_client

import java.io.IOException
import java.security.MessageDigest
import java.util.Base64
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MobileWorkspaceTest {
    private fun host(seed: Byte, name: String) = ByteArray(44) { seed }.let { key ->
        MobileHost(MessageDigest.getInstance("SHA-256").digest(key).joinToString("") { "%02x".format(it) },
            name, Base64.getUrlEncoder().withoutPadding().encodeToString(key),
            endpoint("http://$name.example.ts.net:3192"), true)
    }

    @Test fun restoredWorkspaceFindsAnotherGatewayWithoutChangingThePairing() = runBlocking {
        val mac = host(1, "mac")
        val linux = host(2, "linux")
        val credentials = Credentials(mac.endpoint!!, "fixture-token", mac.key, "paired-device")
        val saved = MobileWorkspace.decode(JSONObject(MobileWorkspace(mac.id, mac.id, listOf(linux, mac)).encode().toString()))
        assertFalse(saved.hosts.any(MobileHost::online))
        val tried = mutableListOf<Credentials>()
        val gateway = findWorkspaceGateway(credentials, saved) { candidate ->
            tried += candidate
            if (candidate.key == mac.key) throw IOException("Mac is offline")
            MobileGateway(candidate, Connection(candidate.host, candidate.token, OkHttpClient()), saved.copy(gateway = linux.id))
        }
        assertEquals(listOf(mac.key, linux.key), tried.map(Credentials::key))
        assertEquals(linux.endpoint, gateway.candidate.host)
        assertEquals(credentials.token, gateway.candidate.token)
        assertEquals(credentials.deviceId, gateway.candidate.deviceId)
        assertEquals(mac.id, gateway.directory?.id)
    }

    @Test fun aRejectedGatewayDoesNotDiscardCredentialsWhileAnotherHostIsOffline() = runBlocking {
        val first = host(3, "first")
        val second = host(4, "second")
        val credentials = Credentials(first.endpoint!!, "fixture-token", first.key, "paired-device")
        val known = MobileWorkspace(first.id, first.id, listOf(first, second))
        val someOffline = runCatching {
            findWorkspaceGateway(credentials, known) { candidate ->
                if (candidate.key == second.key) throw IOException("Peer is offline")
                throw ApiError(401, "Credential rejected")
            }
        }.exceptionOrNull()
        assertTrue(someOffline is IOException && someOffline !is ApiError)

        val allRejected = runCatching {
            findWorkspaceGateway(credentials, known) { throw ApiError(401, "Credential rejected") }
        }.exceptionOrNull()
        assertEquals(401, (allRejected as? ApiError)?.status)
    }
}
