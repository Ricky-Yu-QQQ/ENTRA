package dev.entra.entra_client

import android.content.Intent
import android.graphics.BitmapFactory
import android.util.Base64
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import java.time.Duration
import java.time.Instant
import kotlinx.coroutines.delay
import org.json.JSONObject

@Composable
internal fun WorkspaceInvitationSheet(model: Workbench, close: () -> Unit) {
    val context = LocalContext.current
    val title = stringResource(R.string.workspace_invite)
    var invitation by remember { mutableStateOf<JSONObject?>(null) }
    var qr by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var seconds by remember { mutableLongStateOf(0) }
    val expiry = invitation?.string("expiresAt")?.let { runCatching { Instant.parse(it) }.getOrNull() }
    LaunchedEffect(expiry) {
        while (expiry != null) {
            seconds = Duration.between(Instant.now(), expiry).seconds.coerceAtLeast(0)
            if (seconds == 0L) {
                invitation = null
                qr = null
                break
            }
            delay(1_000)
        }
    }
    val bitmap = remember(qr) {
        qr?.takeIf { it.startsWith("data:image/png;base64,") && it.length < 80_000 }?.let {
            runCatching {
                val bytes = Base64.decode(it.substringAfter(','), Base64.DEFAULT)
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
            }.getOrNull()
        }
    }
    val generate: (String) -> Unit = { target ->
        busy = true
        error = null
        model.mutate("api/workspace/mobile/invites", json("target" to target), done = { busy = false }, onError = { error = it }) {
            qr = it.string("qr")
            invitation = it.optJSONObject("invitation")
        }
    }
    Sheet(title, close) {
        val current = invitation
        if (current == null) {
            Button({ generate("host") }, enabled = !busy && model.canInviteWorkspace, modifier = Modifier.fillMaxWidth(), colors = inverseButtonColors()) {
                Text(stringResource(R.string.workspace_invite_computer))
            }
            OutlinedButton({ generate("device") }, enabled = !busy && model.canInviteWorkspace, modifier = Modifier.fillMaxWidth(), colors = neutralOutlineColors()) {
                Text(stringResource(R.string.workspace_invite_phone))
            }
            if (busy) CircularProgressIndicator(Modifier.align(Alignment.CenterHorizontally).size(24.dp))
        } else {
            if (bitmap != null) {
                Image(bitmap, title, Modifier.align(Alignment.CenterHorizontally).size(240.dp))
            }
            Text(stringResource(R.string.workspace_invite_expiry, seconds), style = MaterialTheme.typography.bodySmall)
            Button({
                val share = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, current.toString())
                runCatching { context.startActivity(Intent.createChooser(share, title)) }.onFailure { error = it.localizedMessage }
            }, modifier = Modifier.fillMaxWidth(), colors = inverseButtonColors()) { Text(stringResource(R.string.workspace_share_invite)) }
        }
        error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    }
}
