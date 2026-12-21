package dev.entra.entra_client

import android.content.ContentResolver
import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import java.util.Base64
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

internal fun validateAttachmentLimits(existingSizes: List<Long>, incomingSize: Long): String? = when {
    existingSizes.size >= MAX_CHAT_ATTACHMENTS -> "一条消息最多添加 $MAX_CHAT_ATTACHMENTS 个附件"
    incomingSize <= 0L -> "附件内容为空"
    incomingSize > MAX_CHAT_ATTACHMENT_BYTES -> "单个附件不能超过 4 MiB"
    existingSizes.sum() + incomingSize > MAX_CHAT_ATTACHMENT_TOTAL_BYTES -> "附件总大小不能超过 6 MiB"
    else -> null
}

internal fun encodeDraftAttachment(name: String, mimeType: String?, bytes: ByteArray): DraftAttachment = DraftAttachment(
    id = UUID.randomUUID().toString(),
    name = sanitizeAttachmentName(name),
    mimeType = normalizeAttachmentMime(mimeType),
    bytesBase64 = Base64.getEncoder().encodeToString(bytes),
    sizeBytes = bytes.size.toLong(),
)

private fun readDraftAttachment(resolver: ContentResolver, uri: Uri, existingSizes: List<Long>): Result<DraftAttachment> = runCatching {
    val filename = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst()) cursor.getString(0) else null
    } ?: "attachment"
    val mimeType = resolver.getType(uri)
    val bytes = resolver.openInputStream(uri)?.use { stream ->
        val buffer = java.io.ByteArrayOutputStream()
        val chunk = ByteArray(16 * 1024)
        var total = 0
        while (true) {
            val read = stream.read(chunk)
            if (read < 0) break
            total += read
            if (total > MAX_CHAT_ATTACHMENT_BYTES) throw IllegalArgumentException("单个附件不能超过 4 MiB")
            buffer.write(chunk, 0, read)
        }
        buffer.toByteArray()
    } ?: throw IllegalArgumentException("无法读取所选文件")
    validateAttachmentLimits(existingSizes, bytes.size.toLong())?.let { throw IllegalArgumentException(it) }
    encodeDraftAttachment(filename, mimeType, bytes)
}

@Composable
internal fun AttachmentPickerSheet(
    existing: List<DraftAttachment>,
    close: () -> Unit,
    add: (List<DraftAttachment>) -> Unit,
) {
    var pasteMode by rememberSaveable { mutableStateOf(false) }
    var name by rememberSaveable { mutableStateOf("note.txt") }
    var text by rememberSaveable { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var loading by remember { mutableStateOf(false) }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    val importUris: (List<Uri>) -> Unit = { uris ->
        if (uris.isNotEmpty()) scope.launch {
            loading = true
            error = null
            try {
                val (accepted, failure) = withContext(Dispatchers.IO) {
                    val sizes = existing.map(DraftAttachment::sizeBytes).toMutableList()
                    val loaded = mutableListOf<DraftAttachment>()
                    var firstError: String? = null
                    for (uri in uris) {
                        val result = readDraftAttachment(context.contentResolver, uri, sizes)
                        result.onSuccess { attachment ->
                            loaded.add(attachment)
                            sizes.add(attachment.sizeBytes)
                        }.onFailure { err ->
                            if (firstError == null) firstError = err.message ?: "无法读取附件"
                        }
                    }
                    loaded to firstError
                }
                if (accepted.isNotEmpty()) add(accepted)
                if (failure != null) error = failure else close()
            } catch (failure: Exception) {
                if (failure is CancellationException) throw failure
                error = failure.message ?: "无法读取附件"
            } finally {
                loading = false
            }
        }
    }

    val imagePicker = rememberLauncherForActivityResult(ActivityResultContracts.GetMultipleContents(), importUris)
    val filePicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments(), importUris)

    if (pasteMode) {
        AlertDialog(
            shape = RoundedCornerShape(18.dp),
            onDismissRequest = { if (!loading) pasteMode = false },
            title = { Text("粘贴文本附件") },
            text = {
                Column(Modifier.heightIn(max = 360.dp).verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(name, { name = it }, Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(14.dp), label = { Text("附件名称") }, singleLine = true)
                    OutlinedTextField(text, { text = it }, Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(14.dp), label = { Text("内容") }, minLines = 3, maxLines = 8)
                    error?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
                }
            },
            dismissButton = {
                TextButton({ pasteMode = false; error = null }, enabled = !loading, colors = neutralTextColors()) { Text("返回") }
            },
            confirmButton = {
                TextButton({
                    val raw = text.encodeToByteArray()
                    val problem = validateAttachmentLimits(existing.map(DraftAttachment::sizeBytes), raw.size.toLong())
                    if (problem != null) error = problem
                    else {
                        add(listOf(encodeDraftAttachment(name.trim().ifBlank { "note.txt" }, "text/plain", raw)))
                        close()
                    }
                }, enabled = !loading && text.isNotBlank(), colors = neutralTextColors()) { Text("添加") }
            },
        )
        return
    }

    val usedBytes = existing.sumOf(DraftAttachment::sizeBytes)
    Sheet("添加附件", { if (!loading) close() }) {
        Text(
            "已添加 ${existing.size} / $MAX_CHAT_ATTACHMENTS · ${formatAttachmentSize(usedBytes)} / 6 MiB（单个不超过 4 MiB）",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        PhoneCard {
            PhoneRow("选择图片", detail = "支持多选", icon = R.drawable.kubai_grid, enabled = !loading) {
                imagePicker.launch("image/*")
            }
            PanelDivider()
            PhoneRow("选择文件", detail = "支持文档、代码和文本多选", icon = R.drawable.kubai_folder, enabled = !loading) {
                filePicker.launch(arrayOf("*/*"))
            }
            PanelDivider()
            PhoneRow("粘贴文本附件", detail = "保存为 UTF-8 .txt 文件发送", icon = R.drawable.kubai_clipboard_paste, enabled = !loading) {
                error = null
                pasteMode = true
            }
        }
        if (loading) Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.Center) {
            CircularProgressIndicator()
        }
        error?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
    }
}

@Composable
internal fun ChatSkillSheet(model: Workbench, agentId: String?, close: () -> Unit, select: (String) -> Unit) {
    val skills = rememberResource(model, agentId?.let { "api/agents/$it/skills" })
    Sheet("选择技能", close) {
        ResourceFeedback(skills)
        val rows = skills.data?.objects("skills").orEmpty().filter {
            agentId in it.strings("installedAgentIds") || it.text("validationStatus") == "verified"
        }
        if (skills.data != null && rows.isEmpty()) Text("暂无可用技能")
        for (skill in rows) {
            val slug = skill.text("slug")
            if (slug.isNotBlank()) TextButton({ select(slug) }, colors = neutralTextColors()) { Text(skill.text("name").ifBlank { slug }) }
        }
    }
}
