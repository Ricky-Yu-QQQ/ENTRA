package dev.entra.entra_client

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import android.provider.OpenableColumns
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

private const val maxAttachmentBytes = 64 * 1024

@Composable
internal fun TextAttachmentDialog(initial: DraftAttachment?, close: () -> Unit, attach: (DraftAttachment) -> Unit) {
    var name by rememberSaveable { mutableStateOf(initial?.name.orEmpty()) }
    var text by rememberSaveable { mutableStateOf(initial?.text.orEmpty()) }
    var error by remember { mutableStateOf<String?>(null) }
    var loading by remember { mutableStateOf(false) }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) scope.launch {
            loading = true
            error = null
            try {
                val attachment = withContext(Dispatchers.IO) {
                    val resolver = context.contentResolver
                    val filename = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
                        if (cursor.moveToFirst()) cursor.getString(0) else null
                    } ?: "attachment.txt"
                    resolver.openInputStream(uri)?.use { stream ->
                        val bytes = ByteArray(maxAttachmentBytes + 1)
                        var count = 0
                        while (count < bytes.size) {
                            val read = stream.read(bytes, count, bytes.size - count)
                            if (read < 0) break
                            count += read
                        }
                        require(count <= maxAttachmentBytes)
                        val content = bytes.decodeToString(endIndex = count, throwOnInvalidSequence = true)
                        require('\u0000' !in content)
                        DraftAttachment(filename, content)
                    } ?: error("Missing attachment stream")
                }
                name = attachment.name
                text = attachment.text
            } catch (failure: Exception) {
                if (failure is CancellationException) throw failure
                error = "请选择不超过 64 KB 的 UTF-8 文本文件。"
            } finally {
                loading = false
            }
        }
    }
    AlertDialog(shape = androidx.compose.foundation.shape.RoundedCornerShape(18.dp),
        onDismissRequest = close, title = { Text("添加文本附件") },
        text = {
            Column(Modifier.heightIn(max = 360.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton({ picker.launch(arrayOf("*/*")) }, enabled = !loading, colors = neutralOutlineColors()) { Text("选择文件") }
                OutlinedTextField(name, { name = it }, Modifier.fillMaxWidth(), shape = androidx.compose.foundation.shape.RoundedCornerShape(14.dp), label = { Text("附件名称") }, singleLine = true)
                OutlinedTextField(text, { text = it }, Modifier.fillMaxWidth(), shape = androidx.compose.foundation.shape.RoundedCornerShape(14.dp), label = { Text("内容") }, minLines = 3, maxLines = 7)
                error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            }
        },
        dismissButton = { TextButton(close, colors = neutralTextColors()) { Text("取消") } },
        confirmButton = {
            TextButton({
                if (text.encodeToByteArray().size > maxAttachmentBytes || '\u0000' in text) error = "文本附件不能超过 64 KB。"
                else attach(DraftAttachment(name.trim(), text))
            }, enabled = !loading && name.isNotBlank() && text.isNotBlank(), colors = neutralTextColors()) { Text("添加") }
        },
    )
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
