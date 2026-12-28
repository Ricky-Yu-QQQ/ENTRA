package dev.entra.entra_client

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import java.io.File
import java.security.KeyStore
import java.security.MessageDigest
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

internal data class CachedHost(val pairing: String, val host: String)

internal class WorkspaceCache(noBackupFilesDir: File) {
    private val root = File(noBackupFilesDir, "workspace-cache-v1")
    private var pairing: String? = null
    private val key by lazy(::cacheKey)

    suspend fun activate(pairing: String?) = onDisk {
        this.pairing = pairing
        root.listFiles()?.filter { it.name != pairing }?.forEach { it.deleteRecursively() }
    }

    suspend fun read(host: CachedHost, chat: ChatKey? = null): JSONObject? = readEntry(host, chat)

    suspend fun readNamed(host: CachedHost, name: String): JSONObject? = readEntry(host, name = name)

    private suspend fun readEntry(host: CachedHost, chat: ChatKey? = null, name: String? = null): JSONObject? = onDisk {
        val file = file(host, chat, name) ?: return@onDisk null
        if (!file.baseFile.isFile || file.baseFile.length() > MAX_ENTRY_BYTES) return@onDisk null
        val bytes = file.readFully()
        if (bytes.size <= IV_BYTES) return@onDisk null
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes, 0, IV_BYTES))
        cipher.updateAAD(binding(file))
        val value = JSONObject(cipher.doFinal(bytes, IV_BYTES, bytes.size - IV_BYTES).decodeToString())
        file.baseFile.setLastModified(System.currentTimeMillis())
        value
    }

    suspend fun write(host: CachedHost, value: JSONObject): Boolean = writeEntry(host) { value }

    suspend fun writeNamed(host: CachedHost, name: String, value: JSONObject): Boolean =
        writeEntry(host, name = name) { value }

    suspend fun writeTranscript(host: CachedHost, chat: ChatKey, transcript: Transcript): Boolean =
        writeEntry(host, chat, value = transcript::cacheSnapshot)

    private suspend fun writeEntry(
        host: CachedHost, chat: ChatKey? = null, name: String? = null, value: () -> JSONObject,
    ): Boolean = onDisk {
        val file = file(host, chat, name) ?: return@onDisk false
        val plain = value().toString().encodeToByteArray()
        if (plain.size + IV_BYTES + 16 > MAX_ENTRY_BYTES) return@onDisk false
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key)
        check(cipher.iv.size == IV_BYTES)
        cipher.updateAAD(binding(file))
        val output = file.startWrite()
        try {
            output.write(cipher.iv)
            output.write(cipher.doFinal(plain))
            file.finishWrite(output)
        } catch (error: Exception) {
            file.failWrite(output)
            throw error
        }
        trim(File(root, host.pairing))
        true
    } ?: false

    suspend fun remove(host: CachedHost, chat: ChatKey? = null) = onDisk {
        val file = file(host, chat) ?: return@onDisk
        if (chat == null) file.baseFile.parentFile?.deleteRecursively() else file.delete()
    }

    private fun file(host: CachedHost, chat: ChatKey?, name: String? = null): AtomicFile? {
        if (host.pairing != pairing) return null
        val ownerDir = File(File(root, host.pairing), cacheId(host.host))
        // The relative path is authenticated with the ciphertext. Preserve existing filenames.
        val entry = when {
            name != null -> "meta-${cacheId(name)}"
            chat != null -> "chat-" + cacheId("${chat.group}|${chat.id}")
            else -> "index"
        }
        return AtomicFile(File(ownerDir, "$entry.bin"))
    }

    private fun binding(file: AtomicFile) = file.baseFile.relativeTo(root).path.encodeToByteArray()

    private fun trim(directory: File) {
        val entries = directory.walkTopDown().filter { it.isFile && it.extension == "bin" }.toList()
        var total = entries.sumOf(File::length)
        if (total <= MAX_CACHE_BYTES) return
        // Keep the list and usage/quota snapshots available when older message pages are evicted.
        for (entry in entries.sortedWith(compareBy<File> { it.name == "index.bin" }.thenBy { it.name.startsWith("meta-") }.thenBy(File::lastModified))) {
            if (total <= MAX_CACHE_BYTES) break
            total -= entry.length()
            AtomicFile(entry).delete()
        }
    }

    private suspend fun <T> onDisk(action: () -> T): T? = withContext(Dispatchers.IO) {
        diskLock.withLock { runCatching(action).getOrNull() }
    }

    private companion object {
        val diskLock = Mutex()
        const val MAX_CACHE_BYTES = 32L * 1024 * 1024
        const val IV_BYTES = 12
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val KEY_ALIAS = "entra.workspace-cache.v1"

        fun cacheKey(): SecretKey {
            val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            (store.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
            val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
            generator.init(KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(256)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build())
            return generator.generateKey()
        }
    }
}

private const val MAX_ENTRY_BYTES = 4 * 1024 * 1024

internal fun cacheId(value: String) = MessageDigest.getInstance("SHA-256").digest(value.encodeToByteArray())
    .joinToString("") { "%02x".format(it) }

internal fun Transcript.cacheSnapshot(): JSONObject {
    val rows = ArrayDeque<JSONObject>()
    var remaining = MAX_ENTRY_BYTES - 256
    for (message in messages.asReversed()) {
        val row = message.cacheRow()
        remaining -= row.toString().encodeToByteArray().size + 1
        if (remaining < 0) break
        rows.addFirst(row)
    }
    val oldest = messages.getOrNull(messages.size - rows.size)
    val cursor = if (rows.size < messages.size) oldest?.sequence ?: before else before
    val kept = messages.subList(messages.size - rows.size, messages.size)
    val keptIds = kept.mapTo(HashSet()) { it.id }
    val neededTargets = kept.mapNotNullTo(HashSet()) { it.quote?.target?.id?.takeUnless(keptIds::contains) }
    val mergedTargets = replyTargets.toMutableMap()
    if (rows.size < messages.size) {
        for (trimmed in messages.subList(0, messages.size - rows.size)) {
            if (trimmed.id in neededTargets) mergedTargets[trimmed.id] = trimmed.toReplyTarget()
        }
    }
    val savedTargets = JSONObject()
    for (id in neededTargets) mergedTargets[id]?.let { savedTargets.put(id, it.toJson()) }
    return json(
        "messages" to JSONArray(rows),
        "before" to cursor,
        "canReplyToParts" to canReplyToParts,
        "replyTargets" to savedTargets.takeIf { it.length() > 0 },
    )
}

private fun Message.cacheRow() = json(
    "id" to id, "content" to content, "role" to role,
    "authorAgentId" to author, "authorName" to authorName, "runId" to run, "createdAt" to createdAt, "seq" to sequence,
    "artifacts" to JSONArray(artifacts), "a2uiSurfaces" to JSONArray(surfaces),
    "partIndex" to partIndex, "replyToMessageId" to quote?.target?.id,
    "replyToPart" to quote?.target?.partIndex?.let { index -> json("index" to index, "content" to quote.content) },
    "assistantInteraction" to assistantInteraction?.takeIf { it.string("approvalId") != null },
)

internal fun JSONObject.cachedTranscript(group: Boolean) = Transcript(
    messages = objects("messages").map { Message(it, group).copy(authorName = it.string("authorName"), partIndex = (it.opt("partIndex") as? Int)) },
    before = (opt("before") as? Number)?.toLong(),
    loaded = true,
    canReplyToParts = optBoolean("canReplyToParts"),
    replyTargets = transcriptReplyTargets(this),
)
