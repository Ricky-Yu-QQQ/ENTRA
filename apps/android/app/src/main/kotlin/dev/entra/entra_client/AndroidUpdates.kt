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
import org.json.JSONObject

private const val maximumApkSize = 150L * 1024 * 1024
private val updateDigest = Regex("[0-9a-f]{64}")

internal data class UpdateFile(val size: Long, val sha256: String)

internal data class AndroidRelease(val code: Long, val name: String, val apk: UpdateFile, val patch: UpdateFile?)

internal data class AndroidUpdateProbe(val source: Connection, val release: AndroidRelease?, val error: Exception? = null)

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
    val versionCode get() = installed.code()
    val versionName get() = installed.versionName.orEmpty()

    private var releaseSource: Connection? = null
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
        if (sources().isEmpty()) {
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
                    val probes = probeAndroidUpdates(sources()) { source ->
                        val row = source.probe().call("api/android-updates/$packageName/latest").opt("update")
                        when (row) {
                            JSONObject.NULL -> null
                            is JSONObject -> parseRelease(row)
                            else -> throw IOException("Invalid Android update manifest")
                        }
                    }
                    if (stamp != workspace) break
                    val connected = sources()
                    val current = probes.filter { it.source in connected }
                    if (current.isEmpty()) continue
                    val newest = current.newestRelease()
                    when {
                        current.any { it.error == null } -> {
                            if (newest != null || !ready) offer(newest?.release, newest?.source)
                            checked = true
                            checkError = null
                        }
                        current.all { (it.error as? ApiError)?.status == 401 } -> revoked()
                        current.all { (it.error as? ApiError)?.status == 404 } -> {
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

    private fun offer(update: AndroidRelease?, source: Connection?) {
        releaseSource = source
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
        val route = releaseSource?.takeIf { it in sources() }
        if (route == null) {
            installError = R.string.update_download_failed
            check()
            return
        }
        val patch = update.patch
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
                        download(route, "$path/apk", update.apk, target) { progress = it }
                    } else {
                        val file = File.createTempFile("entra-", ".patch", directory).also { delta = it }
                        download(route, "$path/patch/$versionCode", patch, file) { progress = it }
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

    private fun parseRelease(row: JSONObject): AndroidRelease? {
        if (row.getString("applicationId") != packageName) throw UntrustedUpdate()
        val code = row.getLong("versionCode")
        if (code <= versionCode || row.getInt("minSdk") > Build.VERSION.SDK_INT) return null
        if (code > 2_100_000_000L || installed.signer() != row.getString("certificateSha256")) throw UntrustedUpdate()
        val name = row.getString("versionName")
        if (name.isBlank() || name.length > 64 || name.any(Char::isISOControl)) throw UntrustedUpdate()
        val apk = row.updateFile()
        val patch = row.objects("patches").firstOrNull { candidate ->
            candidate.optLong("baseVersionCode") == versionCode && candidate.optString("baseSha256") == installedSha256
        }?.updateFile()?.takeIf { it.size < apk.size }
        return AndroidRelease(code, name, apk, patch)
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

private suspend fun download(route: Connection, path: String, file: UpdateFile, target: File, progress: (Int) -> Unit) {
    val operation = currentCoroutineContext()
    val digest = MessageDigest.getInstance("SHA-256")
    route.updateDownload(path).execute().use { response ->
        if (!response.isSuccessful) throw ApiError(response.code, "Android update download failed")
        val body = response.body ?: throw IOException("Android update body is empty")
        if (body.contentLength() != file.size) throw UntrustedUpdate()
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
