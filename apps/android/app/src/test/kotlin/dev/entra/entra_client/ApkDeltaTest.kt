package dev.entra.entra_client

import java.io.DataOutputStream
import java.io.File
import java.io.IOException
import java.util.zip.GZIPOutputStream
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertThrows
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ApkDeltaTest {
    @get:Rule val temp = TemporaryFolder()

    @Test fun reconstructsCopiedAndChangedBytes() {
        val base = temp.newFile().apply { writeText("unmodified data") }
        val patch = patch {
            writeInt(-4)
            writeBytes("new ")
            writeInt(4)
            writeInt(11)
            writeInt(-1)
            writeBytes("!")
        }
        val result = temp.newFile()
        applyApkDelta(base, patch, result, 9)
        assertArrayEquals("new data!".encodeToByteArray(), result.readBytes())
    }

    @Test fun rejectsOverrunsAndTrailingCommands() {
        val base = temp.newFile().apply { writeText("base") }
        val result = temp.newFile()
        val invalid = listOf(
            patch { writeInt(Int.MIN_VALUE) },
            patch { writeInt(4); writeInt(1) },
            patch { writeInt(4); writeInt(0); writeInt(-1); writeByte(0) },
            patch { writeInt(-4); writeBytes("x") },
        )
        for (file in invalid) assertThrows(IOException::class.java) { applyApkDelta(base, file, result, 4) }
    }

    private fun patch(commands: DataOutputStream.() -> Unit): File = temp.newFile().apply {
        DataOutputStream(GZIPOutputStream(outputStream())).use {
            it.write(byteArrayOf(69, 78, 84, 82, 65, 49, 0, 0))
            it.commands()
        }
    }
}
