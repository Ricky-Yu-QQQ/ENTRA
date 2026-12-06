package dev.entra.entra_client

import java.io.DataInputStream
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.security.MessageDigest
import java.util.zip.GZIPInputStream
import kotlin.math.abs

private val deltaMagic = byteArrayOf(69, 78, 84, 82, 65, 49, 0, 0) // ENTRA1

internal fun applyApkDelta(base: File, patch: File, result: File, size: Long, checkActive: () -> Unit = {}) {
    RandomAccessFile(base, "r").use { source ->
        val baseSize = source.length()
        DataInputStream(GZIPInputStream(patch.inputStream().buffered())).use { delta ->
            val magic = ByteArray(deltaMagic.size).also(delta::readFully)
            if (!magic.contentEquals(deltaMagic)) throw IOException("Invalid Android patch format")
            result.outputStream().buffered().use { output ->
                val buffer = ByteArray(64 * 1024)
                var remaining = size
                while (remaining > 0) {
                    val command = delta.readInt()
                    var length = abs(command.toLong())
                    if (length == 0L || length > remaining) throw IOException("Invalid Android patch length")
                    remaining -= length
                    if (command > 0) {
                        val offset = delta.readInt().toLong()
                        if (offset < 0 || offset + length > baseSize) throw IOException("Invalid Android patch offset")
                        source.seek(offset)
                    }
                    while (length > 0) {
                        checkActive()
                        val count = minOf(length, buffer.size.toLong()).toInt()
                        if (command > 0) source.readFully(buffer, 0, count) else delta.readFully(buffer, 0, count)
                        output.write(buffer, 0, count)
                        length -= count
                    }
                }
                if (delta.read() != -1) throw IOException("Unexpected Android patch data")
            }
        }
    }
}

internal fun ByteArray.hex() = joinToString("") { "%02x".format(it) }

internal fun fileSha256(file: File): String {
    val digest = MessageDigest.getInstance("SHA-256")
    file.inputStream().use { input ->
        val buffer = ByteArray(64 * 1024)
        while (true) {
            val length = input.read(buffer)
            if (length < 0) break
            digest.update(buffer, 0, length)
        }
    }
    return digest.digest().hex()
}
