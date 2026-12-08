package dev.entra.entra_client

import android.os.Build
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material.icons.outlined.Phone
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.StrokeCap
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
        Scaffold(containerColor = colors.background, bottomBar = {
            Column(Modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 24.dp, vertical = 14.dp),
                horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                PhoneAction("扫描配对二维码", scan, Modifier.fillMaxWidth(), !model.busy && !scanning)
                TextButton({ manual = true }, enabled = !model.busy) { Text("手动配对") }
            }
        }) { padding ->
            Column(Modifier.fillMaxSize().padding(padding).verticalScroll(rememberScrollState())
                .padding(start = 24.dp, end = 24.dp, top = 26.dp, bottom = 16.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp)) {
                Text("连接工作区", style = MaterialTheme.typography.headlineMedium)
                Text("在 Mac 的「设备与配对」中打开二维码，再用手机扫描。",
                    style = MaterialTheme.typography.bodyLarge, color = colors.onSurfaceVariant)
                Box(Modifier.fillMaxWidth().padding(vertical = 14.dp), contentAlignment = Alignment.Center) {
                    PairingViewfinder()
                }
                if (scannerError) Text("扫码暂不可用。可以手动粘贴配对信息。", color = colors.error)
                model.issue?.let { Text(it, color = colors.error) }
            }
        }
    }
}

@Composable
private fun PairingViewfinder() {
    val colors = MaterialTheme.colorScheme
    Box(Modifier.size(156.dp).background(colors.surfaceContainerLow, RoundedCornerShape(28.dp)),
        contentAlignment = Alignment.Center) {
        Canvas(Modifier.size(116.dp)) {
            val edge = size.width
            val arm = size.width * .19f
            val tint = colors.primary
            for (corner in listOf(Offset.Zero, Offset(edge, 0f), Offset(0f, edge), Offset(edge, edge))) {
                val x = if (corner.x == 0f) arm else -arm
                val y = if (corner.y == 0f) arm else -arm
                drawLine(tint, corner, corner + Offset(x, 0f), strokeWidth = 2.dp.toPx(), cap = StrokeCap.Round)
                drawLine(tint, corner, corner + Offset(0f, y), strokeWidth = 2.dp.toPx(), cap = StrokeCap.Round)
            }
        }
        BrandWell(46.dp, 25.dp)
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
            if (progress != PairingProgress.Redeeming) TextButton(cancel) { Text("取消配对") }
        }
    }) { padding ->
        Column(Modifier.fillMaxSize().padding(padding).verticalScroll(rememberScrollState()).padding(24.dp),
            verticalArrangement = Arrangement.spacedBy(18.dp)) {
            BrandWell(44.dp, 26.dp)
            Text(question, style = MaterialTheme.typography.headlineMedium)
            if (!allowed) Text("入网后会继续这次配对。", color = colors.onSurfaceVariant)
            PhoneCard {
                PhoneRow("连接 Tailnet", leading = {
                    if (allowed) Icon(Icons.Outlined.Check, "已连接", Modifier.size(19.dp), tint = colors.primary)
                    else CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                })
                PanelDivider()
                PhoneRow("验证并授权工作区", leading = {
                    if (allowed) CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                    else Icon(Icons.Outlined.Info, null, Modifier.size(19.dp), tint = colors.onSurfaceVariant)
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
                detail = model.workspaceName ?: credentials?.host?.host, icon = Icons.Outlined.Phone)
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
                PhoneRow(if (login == null) "重新连接" else "打开 Tailscale 登录", icon = Icons.Outlined.Refresh,
                    enabled = !model.busy && !model.unlinking && model.workspaceConnection != WorkspaceConnection.Connecting, click = {
                        if (login == null) model.reconnect()
                        else if (!openLogin(login)) model.report("无法打开浏览器")
                    })
            }
        }
        ResourceFeedback(data)
        if (other.isNotEmpty()) PhoneSection("其他已授权设备") {
            for ((index, device) in other.withIndex()) {
                if (index > 0) PanelDivider()
                PhoneRow(device.text("name"), value = device.text("platform").replaceFirstChar(Char::uppercaseChar),
                    icon = Icons.Outlined.Phone)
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
        }) { Text("撤销授权") } },
        dismissButton = { TextButton({ confirm = false }) { Text("取消") } })
}
