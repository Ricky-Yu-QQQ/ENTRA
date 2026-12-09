package dev.entra.entra_client

import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Test

class AndroidUpdateSourcesTest {
    private fun source(name: String) = Connection(endpoint("http://$name.example.ts.net:3192"), "fixture-token", OkHttpClient())

    private fun release(code: Long) = AndroidRelease(code, "1.3.$code", UpdateFile(100, "0".repeat(64)), null)

    @Test fun usesThePublishingPeerWhenTheGatewayHasNoUpdate() = runBlocking {
        val linuxGateway = source("linux")
        val publishingMac = source("mac")
        val published = release(9)

        val result = probeAndroidUpdates(listOf(linuxGateway, publishingMac)) { source ->
            if (source === publishingMac) published else null
        }.newestRelease()

        assertEquals(published, result?.release)
        assertSame(publishingMac, result?.source)
    }

    @Test fun selectsTheNewestReleaseAmongReachablePeers() = runBlocking {
        val gateway = source("gateway")
        val older = source("older")
        val newest = source("newest")
        val latest = release(9)

        val results = probeAndroidUpdates(listOf(gateway, older, newest)) { source ->
            when (source) {
                gateway -> throw ApiError(401, "Fixture gateway rejected the token")
                older -> release(8)
                else -> latest
            }
        }

        assertEquals(401, (results.first().error as? ApiError)?.status)
        assertEquals(latest, results.newestRelease()?.release)
        assertSame(newest, results.newestRelease()?.source)
    }
}
