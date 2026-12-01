package dev.entra.entra_client

import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import java.io.ByteArrayOutputStream
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import io.flutter.plugin.common.StandardMethodCodec

class MainActivity : FlutterActivity() {
    private var tailnetSession: TailnetSession? = null
    private var tailnetChannel: MethodChannel? = null
    private var credentialsChannel: MethodChannel? = null
    private var scannerChannel: MethodChannel? = null
    private var workspaceChannel: MethodChannel? = null
    private var pendingFile: MethodChannel.Result? = null
    private val attachmentRequestCode = 4189
    private var pendingScan: MethodChannel.Result? = null

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        val messenger = flutterEngine.dartExecutor.binaryMessenger
        val context = applicationContext
        val session = TailnetSession()
        tailnetSession = session
        tailnetChannel = MethodChannel(messenger, "dev.entra.client/tailnet").apply {
            setMethodCallHandler { call, result ->
                session.execute {
                    try {
                        when (call.method) {
                            "open", "status" -> result.success(session.status(context))
                            "startProxy", "probe" -> {
                                val host = requireNotNull(call.argument<String>("host"))
                                val port = requireNotNull(call.argument<Int>("port"))
                                require(host.isNotBlank() && port in 1..65535) { "Invalid Tailnet destination" }
                                val value = if (call.method == "startProxy") {
                                    session.startProxy(context, host, port)
                                } else {
                                    session.probe(context, host, port)
                                }
                                result.success(value)
                            }
                            "stopProxy", "logout", "close" -> {
                                when (call.method) {
                                    "stopProxy" -> session.stopProxy()
                                    "logout" -> session.logout()
                                    else -> session.close()
                                }
                                result.success(null)
                            }
                            "openLogin" -> {
                                val uri = Uri.parse(requireNotNull(call.argument<String>("url")))
                                require(uri.scheme == "https" && !uri.host.isNullOrBlank()) { "Invalid Tailscale login URL" }
                                context.startActivity(Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                                result.success(null)
                            }
                            else -> result.notImplemented()
                        }
                    } catch (error: LinkageError) {
                        result.error("tailnet_unavailable", "The bundled Tailnet bridge requires an ARM64 Android device.", null)
                    } catch (error: Exception) {
                        result.error("tailnet", error.message ?: "Tailnet operation failed", null)
                    }
                }
            }
        }
        credentialsChannel = MethodChannel(
            messenger,
            "dev.entra.client/credentials",
            StandardMethodCodec.INSTANCE,
            messenger.makeBackgroundTaskQueue(),
        ).apply {
            setMethodCallHandler { call, result ->
                try {
                    when (call.method) {
                        "read" -> result.success(DeviceCredentialsFile.read(context))
                        "write" -> result.success(
                            DeviceCredentialsFile.write(context, requireNotNull(call.arguments<String>())),
                        )
                        "clear" -> result.success(DeviceCredentialsFile.clear(context))
                        else -> result.notImplemented()
                    }
                } catch (_: Exception) {
                    result.error("credentials", "Could not access device credentials.", null)
                }
            }
        }
        workspaceChannel = MethodChannel(messenger, "dev.entra.client/workspace").apply {
            setMethodCallHandler { call, result ->
                val preferences = context.getSharedPreferences("entra-workspace", MODE_PRIVATE)
                when (call.method) {
                    "readPreferences" -> result.success(preferences.getString("preferences", null))
                    "writePreferences" -> {
                        val value = call.arguments<String>()
                        if (value == null) {
                            result.error("preferences", "Missing preferences.", null)
                        } else {
                            preferences.edit().putString("preferences", value).apply()
                            result.success(null)
                        }
                    }
                    "pickTextFile" -> pickTextFile(result)
                    else -> result.notImplemented()
                }
            }
        }
        scannerChannel = MethodChannel(messenger, "dev.entra.client/pairing_scanner").apply {
            setMethodCallHandler { call, result ->
                if (call.method == "scan") scanPairingQr(result) else result.notImplemented()
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun pickTextFile(result: MethodChannel.Result) {
        if (pendingFile != null) {
            result.error("attachment", "A file picker is already open.", null)
            return
        }
        pendingFile = result
        try {
            val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "*/*"
                putExtra(Intent.EXTRA_MIME_TYPES, arrayOf("text/*", "application/json", "application/yaml"))
            }
            startActivityForResult(intent, attachmentRequestCode)
        } catch (_: Exception) {
            pendingFile = null
            result.error("attachment", "Could not open the file picker.", null)
        }
    }

    @Deprecated("Required by FlutterActivity activity result forwarding")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != attachmentRequestCode) return
        val result = pendingFile ?: return
        pendingFile = null
        val uri = data?.data
        if (resultCode != RESULT_OK || uri == null) {
            result.success(null)
            return
        }
        Thread {
            try {
                val name = contentResolver.query(
                    uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null,
                )?.use { cursor ->
                    if (cursor.moveToFirst()) cursor.getString(0) else null
                } ?: "attachment.txt"
                val bytes = requireNotNull(contentResolver.openInputStream(uri)).use { stream ->
                    val buffer = ByteArray(4096)
                    val output = ByteArrayOutputStream()
                    while (true) {
                        val count = stream.read(buffer)
                        if (count < 0) break
                        require(output.size() + count <= 64 * 1024) { "Attachment is too large" }
                        output.write(buffer, 0, count)
                    }
                    output.toByteArray()
                }
                runOnUiThread { result.success(mapOf("name" to name, "bytes" to bytes)) }
            } catch (_: Exception) {
                runOnUiThread { result.error("attachment", "Could not read text attachment.", null) }
            }
        }.start()
    }

    private fun scanPairingQr(result: MethodChannel.Result) {
        if (pendingScan != null) {
            result.error("scanner_busy", "A QR scan is already in progress.", null)
            return
        }
        pendingScan = result
        fun finish(reply: () -> Unit) {
            if (pendingScan === result) {
                pendingScan = null
                reply()
            }
        }
        val options = GmsBarcodeScannerOptions.Builder()
            .setBarcodeFormats(Barcode.FORMAT_QR_CODE)
            .enableAutoZoom()
            .build()
        try {
            GmsBarcodeScanning.getClient(this, options).startScan()
                .addOnSuccessListener { barcode -> finish { result.success(barcode.rawValue) } }
                .addOnCanceledListener { finish { result.success(null) } }
                .addOnFailureListener {
                    finish { result.error("scanner", "Camera scanning is unavailable.", null) }
                }
        } catch (_: Exception) {
            finish { result.error("scanner", "Camera scanning is unavailable.", null) }
        }
    }

    override fun cleanUpFlutterEngine(flutterEngine: FlutterEngine) {
        releaseEngineResources()
        super.cleanUpFlutterEngine(flutterEngine)
    }

    override fun onDestroy() {
        releaseEngineResources()
        super.onDestroy()
    }

    private fun releaseEngineResources() {
        tailnetChannel?.setMethodCallHandler(null)
        tailnetChannel = null
        tailnetSession?.dispose()
        tailnetSession = null
        credentialsChannel?.setMethodCallHandler(null)
        credentialsChannel = null
        scannerChannel?.setMethodCallHandler(null)
        scannerChannel = null
        workspaceChannel?.setMethodCallHandler(null)
        workspaceChannel = null
        pendingFile?.success(null)
        pendingFile = null
        pendingScan?.success(null)
        pendingScan = null
    }
}
