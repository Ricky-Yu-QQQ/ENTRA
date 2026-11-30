package dev.entra.entra_client

import android.content.Context
import android.system.Os
import android.util.AtomicFile
import java.io.File
import java.io.FileNotFoundException

internal object DeviceCredentialsFile {
    private fun file(context: Context) =
        AtomicFile(File(context.noBackupFilesDir, "entra-device-credentials.json"))

    @Synchronized
    fun read(context: Context): String? {
        val credentials = file(context)
        return try {
            credentials.readFully().toString(Charsets.UTF_8)
        } catch (error: FileNotFoundException) {
            if (credentials.baseFile.exists()) throw error
            null
        }
    }

    @Synchronized
    fun write(context: Context, contents: String) {
        val credentials = file(context)
        val output = credentials.startWrite()
        try {
            Os.fchmod(output.fd, 0x180) // 0600
            output.write(contents.toByteArray(Charsets.UTF_8))
            credentials.finishWrite(output)
        } catch (error: Exception) {
            credentials.failWrite(output)
            throw error
        }
    }

    @Synchronized
    fun clear(context: Context) {
        val credentials = file(context)
        credentials.delete()
        check(!credentials.baseFile.exists())
    }
}
