package dev.entra.entra_client

import kotlinx.coroutines.runBlocking
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class AndroidUpdateSourcesTest {
    private fun source(name: String) = Connection(endpoint("http://$name.example.ts.net:3192"), "fixture-token", OkHttpClient())

    private fun release(code: Long, patch: UpdateFile? = null, downloadUrl: String? = null) =
        AndroidRelease(code, "1.3.$code", UpdateFile(100, "0".repeat(64)), patch, downloadUrl?.toHttpUrl())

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

    @Test fun validatesTrustedGitHubUpdateUrlsAndRedirectHosts() {
        assertTrue(isTrustedGitHubManifestUrl(GITHUB_ANDROID_MANIFEST_URL.toHttpUrl()))
        assertTrue(isTrustedGitHubManifestUrl("https://github.com/Ricky-Yu-QQQ/ENTRA/releases/download/v1.3.23/android-latest.json".toHttpUrl()))
        assertFalse(isTrustedGitHubManifestUrl("http://github.com/Ricky-Yu-QQQ/ENTRA/releases/latest/download/android-latest.json".toHttpUrl()))
        assertFalse(isTrustedGitHubManifestUrl("https://github.com/evil/ENTRA/releases/latest/download/android-latest.json".toHttpUrl()))

        assertTrue(isTrustedGitHubApkUrl("https://github.com/Ricky-Yu-QQQ/ENTRA/releases/download/v1.3.23/ENTRA-1.3.23-Android-arm64.apk".toHttpUrl()))
        assertFalse(isTrustedGitHubApkUrl("https://github.com/Ricky-Yu-QQQ/ENTRA/releases/download/v1.3.23/ENTRA.zip".toHttpUrl()))
        assertFalse(isTrustedGitHubApkUrl("https://github.com/Ricky-Yu-QQQ/ENTRA/releases/download/v1.3.23/../ENTRA.apk".toHttpUrl()))
        assertFalse(isTrustedGitHubApkUrl("https://evil.example/Ricky-Yu-QQQ/ENTRA/releases/download/v1.3.23/ENTRA.apk".toHttpUrl()))

        assertTrue(isTrustedGitHubRedirectHost("https://github.com/x".toHttpUrl()))
        assertTrue(isTrustedGitHubRedirectHost("https://objects.githubusercontent.com/github-production-release-asset/1".toHttpUrl()))
        assertFalse(isTrustedGitHubRedirectHost("http://objects.githubusercontent.com/x".toHttpUrl()))
        assertFalse(isTrustedGitHubRedirectHost("https://notgithubusercontent.com/x".toHttpUrl()))
    }

    @Test fun selectsNewestAcrossGitHubAndDaemonAndPrefersDifferentialPatchOnTie() {
        val daemon = UpdateOrigin.Daemon(source("mac"))
        val apkUrl = "https://github.com/Ricky-Yu-QQQ/ENTRA/releases/download/v1.3.23/ENTRA-1.3.23-Android-arm64.apk"

        val githubNewer = listOf(
            AndroidUpdateCandidate(daemon, release(10322)),
            AndroidUpdateCandidate(UpdateOrigin.GitHub, release(10323, downloadUrl = apkUrl)),
        ).selectBestUpdate()
        assertEquals(UpdateOrigin.GitHub, githubNewer?.origin)

        val patchWinsTie = listOf(
            AndroidUpdateCandidate(UpdateOrigin.GitHub, release(10323, downloadUrl = apkUrl)),
            AndroidUpdateCandidate(daemon, release(10323, patch = UpdateFile(20, "1".repeat(64)))),
        ).selectBestUpdate()
        assertEquals(daemon, patchWinsTie?.origin)

        val survivesPeerFailure = listOf(
            AndroidUpdateCandidate(daemon, null, ApiError(401, "Rejected")),
            AndroidUpdateCandidate(UpdateOrigin.GitHub, release(10323, downloadUrl = apkUrl)),
        ).selectBestUpdate()
        assertEquals(UpdateOrigin.GitHub, survivesPeerFailure?.origin)
    }

    @Test fun detectsAllDaemonsRevokedEvenWhenGitHubSucceeds() {
        val daemonA = UpdateOrigin.Daemon(source("mac"))
        val daemonB = UpdateOrigin.Daemon(source("linux"))
        val apkUrl = "https://github.com/Ricky-Yu-QQQ/ENTRA/releases/download/v1.3.23/ENTRA-1.3.23-Android-arm64.apk"

        assertTrue(allDaemonsRevoked(listOf(
            AndroidUpdateCandidate(daemonA, null, ApiError(401, "Rejected")),
            AndroidUpdateCandidate(daemonB, null, ApiError(401, "Rejected")),
            AndroidUpdateCandidate(UpdateOrigin.GitHub, release(10323, downloadUrl = apkUrl)),
        )))
        assertFalse(allDaemonsRevoked(listOf(
            AndroidUpdateCandidate(daemonA, null, ApiError(401, "Rejected")),
            AndroidUpdateCandidate(daemonB, release(10322)),
            AndroidUpdateCandidate(UpdateOrigin.GitHub, release(10323, downloadUrl = apkUrl)),
        )))
        assertFalse(allDaemonsRevoked(listOf(
            AndroidUpdateCandidate(daemonA, null, ApiError(401, "Rejected")),
            AndroidUpdateCandidate(daemonB, null, ApiError(503, "Offline")),
            AndroidUpdateCandidate(UpdateOrigin.GitHub, release(10323, downloadUrl = apkUrl)),
        )))
        assertFalse(allDaemonsRevoked(listOf(
            AndroidUpdateCandidate(UpdateOrigin.GitHub, release(10323, downloadUrl = apkUrl)),
        )))
    }
}
