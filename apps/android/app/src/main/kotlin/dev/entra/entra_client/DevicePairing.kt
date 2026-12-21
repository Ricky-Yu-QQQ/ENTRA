package dev.entra.entra_client

import android.os.Build
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning
import okhttp3.HttpUrl

@Composable
internal fun PairingScreen(model: Workbench, openLogin: (HttpUrl) -> Boolean) {
    val context = LocalContext.current
    val progress = model.pairingProgress
    var manual by rememberSaveable { mutableStateOf(false) }
    var scannerError by remember { mutableStateOf(false) }
    var scanning by remember { mutableStateOf(false) }

    BackHandler(progress != null && progress != PairingProgress.Redeeming, model::cancelPairing)
    BackHandler(manual && progress == null) { manual = false }

    if (progress != null) {
        PairingStatusPage(progress, model.issue, model::cancelPairing) { url ->
            model.browserOpened(url, openLogin(url))
        }
    } else if (manual) {
        ManualPairingPage(model) { manual = false }
    } else {
        val scan = {
            scannerError = false
            scanning = true
            GmsBarcodeScanning.getClient(context).startScan().addOnSuccessListener { barcode ->
                scanning = false
                val value = barcode.rawValue
                if (value.isNullOrBlank()) scannerError = true else model.beginPairing(value)
            }.addOnCanceledListener { scanning = false }.addOnFailureListener {
                scanning = false
                scannerError = true
            }
            Unit
        }
        val colors = MaterialTheme.colorScheme
        Scaffold(containerColor = colors.surface, bottomBar = {
            Column(Modifier.fillMaxWidth().navigationBarsPadding().padding(start = 16.dp, end = 16.dp, bottom = 40.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(scan, enabled = !model.busy && !scanning, modifier = Modifier.fillMaxWidth().height(48.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = colors.inverseSurface, contentColor = colors.inverseOnSurface)) {
                    MobileIcon(R.drawable.kubai_qr_code, 20.dp)
                    Spacer(Modifier.width(6.dp))
                    Text("扫码登录", style = MaterialTheme.typography.labelLarge)
                }
                OutlinedButton({ manual = true }, enabled = !model.busy, modifier = Modifier.fillMaxWidth().height(48.dp),
                    border = BorderStroke(1.dp, colors.outlineVariant),
                    colors = ButtonDefaults.outlinedButtonColors(containerColor = colors.surfaceContainer, contentColor = colors.onSurface)) {
                    MobileIcon(R.drawable.kubai_clipboard_paste, 20.dp, colors.onSurfaceVariant)
                    Spacer(Modifier.width(6.dp))
                    Text("粘贴邀请信息登录", style = MaterialTheme.typography.labelLarge)
                }
            }
        }) { padding ->
            Box(Modifier.fillMaxSize().padding(padding).padding(horizontal = 16.dp), contentAlignment = Alignment.Center) {
                Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    BrandWell(80.dp)
                    EntraWordmark(120.dp, 20.dp)
                    Text("扫码或使用邀请信息接入工作区", style = MaterialTheme.typography.bodySmall,
                        color = colors.onSurfaceVariant, textAlign = TextAlign.Center)
                    if (scannerError) Text("扫码暂不可用。可以手动粘贴配对信息。", color = colors.error,
                        textAlign = TextAlign.Center, style = MaterialTheme.typography.bodySmall)
                    model.issue?.let { Text(it, color = colors.error, textAlign = TextAlign.Center) }
                }
            }
        }
    }
}

@Composable
private fun ManualPairingPage(model: Workbench, back: () -> Unit) {
    var input by remember { mutableStateOf("") }
    var address by remember { mutableStateOf("") }
    val fullCode = input.trimStart().startsWith("{")
    val colors = MaterialTheme.colorScheme
    PhoneForm("手动配对", back) {
        OutlinedTextField(input, { input = it.take(4097) }, Modifier.fillMaxWidth(),
            label = { Text("配对二维码内容或配对码") }, singleLine = true, shape = RoundedCornerShape(14.dp),
            visualTransformation = PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password))
        if (input.isNotBlank() && !fullCode) PhoneField(address, { address = it }, "Tailnet 地址")
        model.issue?.let { Text(it, color = colors.error) }
        PhoneAction("配对", {
            model.beginPairing(input, address)
            if (model.pairingProgress != null) {
                input = ""
                address = ""
                back()
            }
        }, Modifier.fillMaxWidth(), enabled = !model.busy && input.isNotBlank() && (fullCode || address.isNotBlank()))
    }
}

@Composable
private fun PairingStatusPage(
    progress: PairingProgress, issue: String?, cancel: () -> Unit, open: (HttpUrl) -> Unit,
) {
    val question = when (progress) {
        PairingProgress.Starting -> "正在连接工作区"
        is PairingProgress.Login -> "请在浏览器登录 Tailscale"
        PairingProgress.Approval -> "等待 Tailnet 管理员批准此设备"
        PairingProgress.Verifying -> "正在验证工作区"
        PairingProgress.Redeeming -> "正在完成配对"
    }
    val colors = MaterialTheme.colorScheme
    val allowed = progress == PairingProgress.Verifying || progress == PairingProgress.Redeeming
    Scaffold(containerColor = colors.background, bottomBar = {
        Column(Modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 24.dp, vertical = 14.dp),
            horizontalAlignment = Alignment.CenterHorizontally) {
            if (progress is PairingProgress.Login) {
                PhoneAction("打开 Tailscale 登录", { open(progress.url) }, Modifier.fillMaxWidth())
            }
            if (progress != PairingProgress.Redeeming) TextButton(cancel, colors = neutralTextColors()) { Text("取消配对") }
        }
    }) { padding ->
        Column(Modifier.fillMaxSize().padding(padding).verticalScroll(rememberScrollState()).padding(24.dp),
            verticalArrangement = Arrangement.spacedBy(18.dp)) {
            BrandWell(44.dp)
            Text(question, style = MaterialTheme.typography.headlineMedium)
            if (!allowed) Text("入网后会继续这次配对。", color = colors.onSurfaceVariant)
            PhoneCard {
                PhoneRow("连接 Tailnet", leading = {
                    if (allowed) MobileIcon(R.drawable.kubai_check, 19.dp, contentDescription = "已连接", tint = colors.primary)
                    else CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                })
                PanelDivider()
                PhoneRow("验证并授权工作区", leading = {
                    if (allowed) CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                    else MobileIcon(R.drawable.kubai_info, 19.dp, tint = colors.onSurfaceVariant)
                })
            }
            issue?.let { Text(it, color = colors.error, textAlign = TextAlign.Start) }
        }
    }
}

@Composable
internal fun DeviceSettings(model: Workbench, openLogin: (HttpUrl) -> Boolean) {
    val data = rememberResource(model, "api/devices")
    val credentials = model.credentials
    val current = data.data?.objects("devices")?.find { it.text("id") == credentials?.deviceId }
    val other = data.data?.objects("devices").orEmpty().filter { !it.optBoolean("revoked") && it.text("id") != credentials?.deviceId }
    var confirm by rememberSaveable { mutableStateOf(false) }
    var inviting by rememberSaveable { mutableStateOf(false) }

    RecordList {
        PhoneSection("本机") {
            PhoneRow(current?.text("name") ?: "Android · " + Build.MODEL,
                detail = model.workspaceName ?: credentials?.host?.host, icon = R.drawable.kubai_monitor_smartphone)
            PanelDivider()
            PhoneRow("工作区连接", value = stringResource(model.workspaceConnection.label),
                leading = { ConnectionDot(model.workspaceConnection == WorkspaceConnection.Connected) })
            if (model.canInviteWorkspace) {
                PanelDivider()
                PhoneRow(stringResource(R.string.workspace_invite), click = { inviting = true })
            }
            if (!model.connected) {
                PanelDivider()
                val login = model.loginUrl?.let(::tailscaleLoginUrl)
                PhoneRow(if (login == null) "重新连接" else "打开 Tailscale 登录", icon = R.drawable.kubai_rotate_cw,
                    enabled = !model.busy && !model.unlinking && model.workspaceConnection != WorkspaceConnection.Connecting, click = {
                        if (login == null) model.reconnect()
                        else if (!openLogin(login)) model.report("无法打开浏览器")
                    })
            }
        }
        ResourceFeedback(data)
        val hosts = model.rootWorkbench.chatWorkbenches
        if (hosts.isNotEmpty()) PhoneSection("工作区主机") {
            for ((index, host) in hosts.withIndex()) {
                if (index > 0) PanelDivider()
                PhoneRow(host.displayHost ?: "工作区主机",
                    value = stringResource(host.workspaceConnection.label),
                    leading = { ConnectionDot(host.connected) })
            }
        }
        if (other.isNotEmpty()) PhoneSection("其他已授权设备") {
            for ((index, device) in other.withIndex()) {
                if (index > 0) PanelDivider()
                PhoneRow(device.text("name"), value = device.text("platform").replaceFirstChar(Char::uppercaseChar),
                    icon = R.drawable.kubai_monitor_smartphone)
            }
        }
        PhoneCard {
            PhoneRow(if (model.unlinking) "正在撤销授权…" else "撤销本机授权",
                destructive = true, enabled = !model.unlinking, click = { confirm = true })
        }
        model.unlinkError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    }
    if (inviting) WorkspaceInvitationSheet(model) { inviting = false }
    if (confirm) AlertDialog(onDismissRequest = { confirm = false }, title = { Text("撤销本机授权？") },
        text = { Text("手机将断开工作区。再次连接需要扫描任一在线成员生成的新二维码。") },
        confirmButton = { TextButton({
            confirm = false
            model.unpair()
        }, colors = neutralTextColors()) { Text("撤销授权", color = MaterialTheme.colorScheme.error) } },
        dismissButton = { TextButton({ confirm = false }, colors = neutralTextColors()) { Text("取消") } })
}
