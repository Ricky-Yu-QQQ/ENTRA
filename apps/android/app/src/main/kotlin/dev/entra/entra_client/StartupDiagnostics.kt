package dev.entra.entra_client

import android.app.ActivityManager
import android.app.Application
import android.app.ApplicationExitInfo
import android.os.Build
import android.system.Os
import android.system.OsConstants
import android.util.AtomicFile
import androidx.annotation.RequiresApi
import androidx.core.content.edit
import androidx.core.content.pm.PackageInfoCompat
import java.io.File
import java.io.IOException
import java.time.Instant
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

class EntraApplication : Application() {
    internal lateinit var startupDiagnostics: StartupDiagnostics
        private set

    override fun onCreate() {
        super.onCreate()
        startupDiagnostics = StartupDiagnostics(this)
        val previous = java.lang.Thread.getDefaultUncaughtExceptionHandler() ?: return
        java.lang.Thread.setDefaultUncaughtExceptionHandler { thread, error ->
            try {
                startupDiagnostics.record("Uncaught exception", error, showRecovery = false)
            } finally {
                previous.uncaughtException(thread, error)
            }
        }
    }
}

internal class StartupDiagnostics(private val app: Application) {
    private val reportFile = AtomicFile(File(app.noBackupFilesDir, "startup-failure.txt"))
    private val preferences = app.getSharedPreferences("startup-diagnostics", 0)
    private val current = MutableStateFlow<String?>(null)
    val failure = current.asStateFlow()

    init {
        val saved = runCatching { reportFile.readFully().decodeToString().take(REPORT_LIMIT) }.getOrNull()
        current.value = saved ?: if (Build.VERSION.SDK_INT >= 30) systemReport()?.also(::save) else null
    }

    @Synchronized
    fun record(stage: String, error: Throwable, showRecovery: Boolean = true) {
        if (current.value != null) return
        val report = (header(System.currentTimeMillis()) + "\nStage: $stage\n" + startupStack(error)).take(REPORT_LIMIT)
        save(report)
        if (showRecovery) current.value = report
    }

    private fun save(report: String) {
        // Keep the report available in memory even if the device cannot write to disk.
        runCatching {
            val output = reportFile.startWrite()
            try {
                output.write(report.encodeToByteArray())
                reportFile.finishWrite(output)
            } catch (failure: IOException) {
                reportFile.failWrite(output)
                throw failure
            }
        }
    }

    @Synchronized
    fun retry() {
        preferences.edit(commit = true) { putLong("acknowledgedAt", System.currentTimeMillis()) }
        reportFile.delete()
        current.value = null
    }

    @RequiresApi(30)
    private fun systemReport(): String? = runCatching {
        val exit = app.getSystemService(ActivityManager::class.java)
            ?.getHistoricalProcessExitReasons(app.packageName, 0, 8)
            ?.firstOrNull { it.processName == app.packageName }
            ?: return null
        if (exit.timestamp <= preferences.getLong("acknowledgedAt", 0)) return null
        val reason = when (exit.reason) {
            ApplicationExitInfo.REASON_CRASH -> "Managed crash"
            ApplicationExitInfo.REASON_CRASH_NATIVE -> "Native crash"
            ApplicationExitInfo.REASON_ANR -> "Application not responding"
            ApplicationExitInfo.REASON_INITIALIZATION_FAILURE -> "Initialization failure"
            ApplicationExitInfo.REASON_EXIT_SELF -> if (exit.status != 0) "Unexpected process exit" else return null
            ApplicationExitInfo.REASON_SIGNALED -> when (exit.status) {
                OsConstants.SIGABRT, OsConstants.SIGBUS, OsConstants.SIGILL, OsConstants.SIGSEGV -> "Fatal signal"
                else -> return null
            }
            else -> return null
        }
        header(exit.timestamp) + "\nAndroid process exit: $reason (${exit.reason})\nStatus: ${exit.status}"
    }.getOrNull()

    @Suppress("DEPRECATION")
    private fun header(time: Long): String {
        val version = app.packageManager.getPackageInfo(app.packageName, 0)
        val pageSize = Os.sysconf(OsConstants._SC_PAGESIZE)
        return "Installed ENTRA ${version.versionName} (${PackageInfoCompat.getLongVersionCode(version)})\n" +
            "Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT}), " +
            "${Build.SUPPORTED_ABIS.firstOrNull().orEmpty()}, $pageSize-byte pages\n" +
            Instant.ofEpochMilli(time).toString()
    }
}

private const val REPORT_LIMIT = 12_000

internal fun startupStack(error: Throwable): String = buildString {
    // Exception messages and native tombstones can contain invitation URLs and device credentials.
    generateSequence(error) { it.cause }.take(5).forEachIndexed { index, cause ->
        if (index > 0) append("Caused by: ")
        appendLine(cause.javaClass.name)
        cause.stackTrace.take(20).forEach { appendLine("    at $it") }
    }
}
