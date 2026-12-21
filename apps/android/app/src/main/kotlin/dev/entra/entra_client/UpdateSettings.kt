package dev.entra.entra_client

import android.text.format.Formatter
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.key
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp

@Composable
internal fun UpdateSettings(model: Workbench) {
    val updates = model.updates
    val hosts = model.rootWorkbench.chatWorkbenches
    val release = updates.release
    val progress = updates.progress
    val context = LocalContext.current
    LaunchedEffect(Unit) { updates.check(manual = true) }
    LaunchedEffect(release?.code) { release?.let { updates.announce(it.code) } }
    RecordList {
        PhoneCard {
            PhoneRow("ENTRA 客户端", detail = stringResource(R.string.update_installed),
                value = stringResource(R.string.update_version, updates.versionName, updates.versionCode))
            if (release != null) {
                val download = release.patch ?: release.apk
                val size = Formatter.formatShortFileSize(context, download.size)
                PanelDivider()
                val sizeLabel = stringResource(if (release.patch == null) R.string.update_full_size else R.string.update_delta_size, size)
                PhoneRow(stringResource(R.string.update_available_version, release.name),
                    detail = if (release.fromGitHub) "GitHub · $sizeLabel" else sizeLabel)
            }
        }
        PhoneSection("工作区守护进程") {
            for ((index, host) in hosts.withIndex()) {
                if (index > 0) PanelDivider()
                key(host.hostKey) {
                    val health = rememberResource(host, "health".takeIf { host.connected })
                    PhoneRow(host.displayHost ?: "工作区主机", detail = "entra-daemon",
                        value = health.data?.string("version")?.let { "v$it" } ?: stringResource(host.workspaceConnection.label),
                        leading = { ConnectionDot(host.connected) })
                }
            }
        }
        val status = when {
            updates.rebuilding -> stringResource(R.string.update_rebuilding)
            progress != null -> stringResource(R.string.update_download_progress, progress)
            updates.checking -> stringResource(R.string.update_checking)
            release == null && updates.checkError == null ->
                stringResource(if (updates.checked) R.string.update_no_release else R.string.update_waiting)
            else -> null
        }
        if (status != null) {
            Column(Modifier.padding(horizontal = 4.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(status, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                if (progress != null) {
                    if (updates.rebuilding) LinearProgressIndicator(Modifier.fillMaxWidth())
                    else LinearProgressIndicator(progress = { progress / 100f }, modifier = Modifier.fillMaxWidth())
                }
            }
        }
        (updates.installError ?: updates.checkError)?.let { error ->
            Text(stringResource(error), Modifier.padding(horizontal = 4.dp), color = MaterialTheme.colorScheme.error,
                style = MaterialTheme.typography.bodyMedium)
        }
        if (release != null) {
            val label = when {
                updates.ready -> R.string.update_install
                release.patch != null -> R.string.update_download_delta
                else -> R.string.update_download_apk
            }
            PhoneAction(stringResource(label), { updates.download() }, Modifier.fillMaxWidth(), enabled = progress == null)
        }
        TextButton({ updates.check(manual = true) }, Modifier.fillMaxWidth(), enabled = !updates.checking && progress == null, colors = neutralTextColors()) {
            Text(stringResource(R.string.update_check))
        }
    }
}
