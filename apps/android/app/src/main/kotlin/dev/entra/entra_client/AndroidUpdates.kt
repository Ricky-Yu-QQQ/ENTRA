package dev.entra.entra_client

import android.app.Application
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject

internal const val RELEASE_APPLICATION_ID = "dev.entra.entra_client"
internal const val GITHUB_ANDROID_MANIFEST_URL = "https://github.com/Ricky-Yu-QQQ/ENTRA/releases/latest/download/android-latest.json"
private const val GITHUB_REPOSITORY_PATH = "/Ricky-Yu-QQQ/ENTRA/releases/"
private val githubApkPathPattern = Regex("^/Ricky-Yu-QQQ/ENTRA/releases/download/v\\d+\\.\\d+\\.\\d+/[A-Za-z0-9._%-]+\\.apk$")
private val githubVersionedManifestPattern = Regex("^/Ricky-Yu-QQQ/ENTRA/releases/download/v\\d+\\.\\d+\\.\\d+/android-latest\\.json$")
private const val maximumApkSize = 150L * 1024 * 1024
private val updateDigest = Regex("[0-9a-f]{64}")

internal data class UpdateFile(val size: Long, val sha256: String)

internal data class AndroidRelease(
    val code: Long,
    val name: String,
    val apk: UpdateFile,
    val patch: UpdateFile?,
    val downloadUrl: HttpUrl? = null,
) {
    val fromGitHub: Boolean get() = downloadUrl != null
}

internal sealed interface UpdateOrigin {
    data class Daemon(val connection: Connection) : UpdateOrigin
    data object GitHub : UpdateOrigin
}

internal data class AndroidUpdateCandidate(
    val origin: UpdateOrigin,
    val release: AndroidRelease?,
    val error: Exception? = null,
)

internal data class AndroidUpdateProbe(val source: Connection, val release: AndroidRelease?, val error: Exception? = null)

internal fun isTrustedGitHubManifestUrl(url: HttpUrl): Boolean =
    url.scheme == "https" && url.host == "github.com" && (
        url.encodedPath == "${GITHUB_REPOSITORY_PATH}latest/download/android-latest.json" ||
            githubVersionedManifestPattern.matches(url.encodedPath)
        )

internal fun isTrustedGitHubApkUrl(url: HttpUrl): Boolean =
    url.scheme == "https" && url.host == "github.com" && githubApkPathPattern.matches(url.encodedPath)

internal fun isTrustedGitHubRedirectHost(url: HttpUrl): Boolean {
    if (url.scheme != "https") return false
    val host = url.host.lowercase()
    return host == "github.com" || host == "githubusercontent.com" || host.endsWith(".githubusercontent.com")
}

internal suspend fun probeAndroidUpdates(
    sources: List<Connection>,
    read: (Connection) -> AndroidRelease?,
): List<AndroidUpdateProbe> = coroutineScope {
    sources.map { source ->
        async(Dispatchers.IO) {
            try {
                AndroidUpdateProbe(source, read(source))
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                AndroidUpdateProbe(source, null, error)
            }
        }
    }.awaitAll()
}

internal fun List<AndroidUpdateProbe>.newestRelease(): AndroidUpdateProbe? =
    filter { it.release != null }.maxByOrNull { checkNotNull(it.release).code }

internal suspend fun probeUpdateOrigins(
    origins: List<UpdateOrigin>,
    read: (UpdateOrigin) -> AndroidRelease?,
): List<AndroidUpdateCandidate> = coroutineScope {
    origins.map { origin ->
        async(Dispatchers.IO) {
            try {
                AndroidUpdateCandidate(origin, read(origin))
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                AndroidUpdateCandidate(origin, null, error)
            }
        }
    }.awaitAll()
}

internal fun List<AndroidUpdateCandidate>.selectBestUpdate(): AndroidUpdateCandidate? =
    filter { it.release != null }.maxWithOrNull(
        compareBy<AndroidUpdateCandidate> { checkNotNull(it.release).code }
            .thenBy { if (checkNotNull(it.release).patch != null) 1 else 0 },
    )

internal fun allDaemonsRevoked(probes: List<AndroidUpdateCandidate>): Boolean {
    val daemonProbes = probes.filter { it.origin is UpdateOrigin.Daemon }
    return daemonProbes.isNotEmpty() && daemonProbes.all { (it.error as? ApiError)?.status == 401 }
}

private fun buildGitHubHttpClient(readTimeoutSeconds: Long): OkHttpClient = OkHttpClient.Builder()
    .connectTimeout(15, TimeUnit.SECONDS)
    .readTimeout(readTimeoutSeconds, TimeUnit.SECONDS)
    .followRedirects(true)
    .followSslRedirects(false)
    .addNetworkInterceptor { chain ->
        val req = chain.request()
        if (!isTrustedGitHubRedirectHost(req.url)) throw UntrustedUpdate()
        chain.proceed(req)
    }
    .build()

internal class AndroidUpdates(
    private val app: Application,
    private val scope: CoroutineScope,
    private val sources: () -> List<Connection>,
    private val revoked: () -> Unit,
) {
    private val packageName = app.packageName
    private val installed: PackageInfo by lazy { app.packageManager.getPackageInfo(packageName, signingFlags()) }
    private val installedApk by lazy { File(app.applicationInfo.sourceDir) }
    private val installedSha256 by lazy { fileSha256(installedApk) }
    private val githubClient by lazy { buildGitHubHttpClient(30) }
    private val githubDownloadClient by lazy { githubClient.newBuilder().readTimeout(300, TimeUnit.SECONDS).build() }
    val versionCode get() = installed.code()
    val versionName get() = installed.versionName.orEmpty()

    private var releaseOrigin: UpdateOrigin? = null
    private var workspace = 0
    private var checkJob: Job? = null
    private var checkAgain = false
    private var downloadJob: Job? = null
    private var prepared: File? = null
    private var permission: File? = null

    var release by mutableStateOf<AndroidRelease?>(null)
        private set
    var checking by mutableStateOf(false)
        private set
    var checked by mutableStateOf(false)
        private set
    var checkError by mutableStateOf<Int?>(null)
        private set
    var installError by mutableStateOf<Int?>(null)
        private set
    var progress by mutableStateOf<Int?>(null)
        private set
    var rebuilding by mutableStateOf(false)
        private set
    var ready by mutableStateOf(false)
        private set
    var installRequest by mutableStateOf<File?>(null)
        private set
    var announced by mutableStateOf<Long?>(null)
        private set

    fun clear() {
        workspace++
        checkJob?.cancel()
        checkJob = null
        checkAgain = false
        checking = false
        checked = false
        checkError = null
        announced = null
        offer(null, null)
    }

    fun announce(code: Long) { announced = code }

    fun publication(applicationId: String, version: Long) {
        if (applicationId == packageName && version > (release?.code ?: versionCode)) check()
    }

    fun check(manual: Boolean = false) {
        val gitHubEnabled = packageName == RELEASE_APPLICATION_ID
        val initialSources = sources()
        if (initialSources.isEmpty() && !gitHubEnabled) {
            if (manual) checkError = R.string.update_check_failed
            return
        }
        if (checkJob?.isActive == true) {
            checkAgain = true
            return
        }
        val stamp = workspace
        checkJob = scope.launch {
            checking = true
            checkError = null
            try {
                do {
                    checkAgain = false
                    val origins = sources().map(UpdateOrigin::Daemon) +
                        if (gitHubEnabled) listOf(UpdateOrigin.GitHub) else emptyList()
                    if (origins.isEmpty()) break
                    val probes = probeUpdateOrigins(origins) { origin ->
                        when (origin) {
                            is UpdateOrigin.Daemon -> {
                                val row = origin.connection.probe().call("api/android-updates/$packageName/latest").opt("update")
                                when (row) {
                                    JSONObject.NULL -> null
                                    is JSONObject -> parseRelease(row, fromGitHub = false)
                                    else -> throw IOException("Invalid Android update manifest")
                                }
                            }
                            UpdateOrigin.GitHub -> fetchGitHubRelease()
                        }
                    }
                    if (stamp != workspace) break
                    val connected = sources()
                    val current = probes.filter { it.origin is UpdateOrigin.GitHub || (it.origin is UpdateOrigin.Daemon && it.origin.connection in connected) }
                    if (current.isEmpty()) continue
                    val daemonProbes = current.filter { it.origin is UpdateOrigin.Daemon }
                    val daemonsRevoked = allDaemonsRevoked(current)
                    if (daemonsRevoked) {
                        revoked()
                        if (stamp != workspace) break
                    }
                    val best = current.selectBestUpdate()
                    when {
                        current.any { it.error == null } -> {
                            if (best != null || !ready) offer(best?.release, best?.origin)
                            checked = true
                            checkError = null
                        }
                        daemonsRevoked -> Unit
                        daemonProbes.isNotEmpty() && daemonProbes.size == current.size && daemonProbes.all { (it.error as? ApiError)?.status == 404 } -> {
                            if (!ready) offer(null, null)
                            checkError = R.string.update_unavailable
                        }
                        current.any { it.error is UntrustedUpdate } -> checkError = R.string.update_verification_failed
                        else -> checkError = R.string.update_check_failed
                    }
                } while (checkAgain && stamp == workspace)
            } finally {
                if (stamp == workspace) checking = false
            }
        }
    }

    private fun fetchGitHubRelease(): AndroidRelease? {
        val manifestUrl = GITHUB_ANDROID_MANIFEST_URL.toHttpUrlOrNull()
            ?.takeIf(::isTrustedGitHubManifestUrl)
            ?: throw UntrustedUpdate()
        val request = Request.Builder().url(manifestUrl).header("Accept", "application/json").build()
        githubClient.newCall(request).execute().use { response ->
            if (response.code == 404) return null
            if (!response.isSuccessful) throw ApiError(response.code, "GitHub Android update check failed")
            val text = response.body?.string() ?: throw IOException("Empty GitHub Android update manifest")
            return parseRelease(JSONObject(text), fromGitHub = true)
        }
    }

    private fun offer(update: AndroidRelease?, origin: UpdateOrigin?) {
        releaseOrigin = origin
        if (release == update) return
        downloadJob?.cancel()
        downloadJob = null
        progress = null
        rebuilding = false
        prepared?.delete()
        prepared = null
        permission = null
        installRequest = null
        ready = false
        installError = null
        release = update
    }

    fun download() {
        val update = release ?: return
        if (progress != null) return
        if (ready) {
            installError = null
            installRequest = prepared
            return
        }
        val origin = releaseOrigin
        val callFactory: ((String) -> Call)? = when (origin) {
            UpdateOrigin.GitHub -> {
                val url = update.downloadUrl?.takeIf(::isTrustedGitHubApkUrl)
                if (url == null) {
                    installError = R.string.update_verification_failed
                    return
                }
                { githubDownloadClient.newCall(Request.Builder().url(url).header("Accept", "application/octet-stream").build()) }
            }
            is UpdateOrigin.Daemon -> {
                val route = origin.connection.takeIf { it in sources() }
                if (route == null) {
                    installError = R.string.update_download_failed
                    check()
                    return
                }
                { path -> route.updateDownload(path) }
            }
            null -> null
        }
        if (callFactory == null) {
            installError = R.string.update_download_failed
            check()
            return
        }
        val patch = if (origin is UpdateOrigin.Daemon) update.patch else null
        val directory = File(app.cacheDir, "android-updates")
        val path = "api/android-updates/$packageName/${update.code}"
        val stamp = workspace
        installError = null
        progress = 0
        downloadJob = scope.launch {
            var apk: File? = null
            var delta: File? = null
            try {
                withContext(Dispatchers.IO) {
                    directory.mkdirs()
                    val cutoff = System.currentTimeMillis() - 86_400_000L
                    directory.listFiles()?.filter { it.lastModified() < cutoff }?.forEach(File::delete)
                    val target = File.createTempFile("entra-", ".apk", directory).also { apk = it }
                    if (patch == null) {
                        downloadStream(callFactory("$path/apk"), update.apk, target) { progress = it }
                    } else {
                        val file = File.createTempFile("entra-", ".patch", directory).also { delta = it }
                        downloadStream(callFactory("$path/patch/$versionCode"), patch, file) { progress = it }
                        withContext(Dispatchers.Main) { rebuilding = true }
                        val operation = currentCoroutineContext()
                        applyApkDelta(installedApk, file, target, update.apk.size) { operation.ensureActive() }
                    }
                    verifyApk(target, update)
                }
                if (stamp == workspace && release == update) {
                    prepared = apk
                    ready = true
                    installRequest = apk
                }
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                if (stamp == workspace && release == update) {
                    when {
                        error is ApiError && error.status == 401 -> {
                            installError = R.string.update_download_failed
                            check()
                        }
                        error is UntrustedUpdate || rebuilding -> installError = R.string.update_verification_failed
                        else -> installError = R.string.update_download_failed
                    }
                }
            } finally {
                delta?.delete()
                if (apk != prepared) apk?.delete()
                if (stamp == workspace && release == update) {
                    progress = null
                    rebuilding = false
                }
            }
        }
    }

    fun claimInstall(): File? {
        val file = installRequest
        installRequest = null
        return file?.takeIf { it == prepared && it.isFile }
    }

    fun requestPermission(file: File) { permission = file }

    fun permissionResult(allowed: Boolean) {
        val file = permission
        permission = null
        if (file == null || file != prepared) return
        if (allowed) installRequest = file else installError = R.string.update_permission_required
    }

    fun installIncomplete() { if (ready) installError = R.string.update_install_incomplete }

    private fun parseRelease(row: JSONObject, fromGitHub: Boolean): AndroidRelease? {
        if (row.getString("applicationId") != packageName) {
            if (fromGitHub) return null else throw UntrustedUpdate()
        }
        val code = row.getLong("versionCode")
        if (code <= versionCode || row.getInt("minSdk") > Build.VERSION.SDK_INT) return null
        if (code > 2_100_000_000L || installed.signer() != row.getString("certificateSha256")) throw UntrustedUpdate()
        val name = row.getString("versionName")
        if (name.isBlank() || name.length > 64 || name.any(Char::isISOControl)) throw UntrustedUpdate()
        val apk = row.updateFile()
        val downloadUrl = if (fromGitHub) {
            row.string("url")?.toHttpUrlOrNull()?.takeIf(::isTrustedGitHubApkUrl) ?: throw UntrustedUpdate()
        } else null
        val patch = if (fromGitHub) null else row.objects("patches").firstOrNull { candidate ->
            candidate.optLong("baseVersionCode") == versionCode && candidate.optString("baseSha256") == installedSha256
        }?.updateFile()?.takeIf { it.size < apk.size }
        return AndroidRelease(code, name, apk, patch, downloadUrl)
    }

    private fun verifyApk(file: File, update: AndroidRelease) {
        if (file.length() != update.apk.size || fileSha256(file) != update.apk.sha256) throw UntrustedUpdate()
        val candidate = app.packageManager.getPackageArchiveInfo(file.path, signingFlags())
        if (candidate == null || candidate.packageName != packageName || candidate.code() != update.code ||
            candidate.versionName != update.name || candidate.signer() == null || candidate.signer() != installed.signer()
        ) throw UntrustedUpdate()
    }
}

private class UntrustedUpdate : IOException("Android update did not pass verification")

private fun JSONObject.updateFile(): UpdateFile {
    val size = getLong("size")
    val sha256 = getString("sha256")
    if (size !in 1..maximumApkSize || !updateDigest.matches(sha256)) throw UntrustedUpdate()
    return UpdateFile(size, sha256)
}

private suspend fun downloadStream(call: Call, file: UpdateFile, target: File, progress: (Int) -> Unit) {
    val operation = currentCoroutineContext()
    val digest = MessageDigest.getInstance("SHA-256")
    call.execute().use { response ->
        if (!response.isSuccessful) throw ApiError(response.code, "Android update download failed")
        val body = response.body ?: throw IOException("Android update body is empty")
        val declared = body.contentLength()
        if (declared >= 0 && declared != file.size) throw UntrustedUpdate()
        body.byteStream().use { input ->
            target.outputStream().buffered().use { output ->
                val buffer = ByteArray(64 * 1024)
                var received = 0L
                var previous = -1
                while (true) {
                    operation.ensureActive()
                    val count = input.read(buffer)
                    if (count < 0) break
                    received += count
                    if (received > file.size) throw UntrustedUpdate()
                    digest.update(buffer, 0, count)
                    output.write(buffer, 0, count)
                    val percent = (100 * received / file.size).toInt()
                    if (percent != previous) {
                        withContext(Dispatchers.Main) { progress(percent) }
                        previous = percent
                    }
                }
                if (received != file.size || digest.digest().hex() != file.sha256) throw UntrustedUpdate()
            }
        }
    }
}

@Suppress("DEPRECATION")
private fun signingFlags() = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES

@Suppress("DEPRECATION")
private fun PackageInfo.code() = if (Build.VERSION.SDK_INT >= 28) longVersionCode else versionCode.toLong()

@Suppress("DEPRECATION")
private fun PackageInfo.signer(): String? {
    val certs = if (Build.VERSION.SDK_INT >= 28) signingInfo?.apkContentsSigners else signatures
    return certs?.singleOrNull()?.let { MessageDigest.getInstance("SHA-256").digest(it.toByteArray()).hex() }
}
