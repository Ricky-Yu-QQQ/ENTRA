package dev.entra.entra_client

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

@Composable
internal fun BotWorkspacesPage(
    model: Workbench, bot: Bot, current: ChatKey?, snackbar: SnackbarHostState, back: () -> Unit, open: () -> Unit,
) {
    val main = model.main(bot.id)
    val sideThreads = model.workspaces(bot.id)
    val (archived, active) = sideThreads.partition(Thread::archived)
    val colors = MaterialTheme.colorScheme
    var creating by rememberSaveable(bot.id) { mutableStateOf(false) }
    val showChat: (ChatKey) -> Unit = { chat ->
        model.open(chat)
        open()
    }
    BackHandler(onBack = back)
    Scaffold(
        containerColor = colors.surface,
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            Column(Modifier.statusBarsPadding()) {
                PhoneToolbar("工作台", back, trailing = {
                    Button({ creating = true }, enabled = model.connected && main != null,
                        colors = ButtonDefaults.buttonColors(containerColor = colors.inverseSurface, contentColor = colors.inverseOnSurface),
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp)) {
                        Icon(Icons.Outlined.Add, null, Modifier.size(16.dp))
                        Spacer(Modifier.width(4.dp))
                        Text("新建", style = MaterialTheme.typography.labelSmall)
                    }
                })
                HorizontalDivider(color = colors.outlineVariant)
            }
        },
    ) { padding ->
        LazyColumn(Modifier.fillMaxSize().padding(padding), contentPadding = PaddingValues(8.dp)) {
            item("main") {
                val selected = main != null && main.id == current?.id
                Row(Modifier.fillMaxWidth().background(colors.surfaceContainerLow)
                    .clickable(enabled = main != null || model.connected, role = Role.Button) {
                        if (main == null) {
                            model.open(bot)
                            open()
                        } else showChat(ChatKey(main.id))
                    }.padding(horizontal = 8.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    BotAvatar(bot, 32.dp)
                    Text(bot.name, Modifier.weight(1f, fill = false), style = MaterialTheme.typography.titleMedium,
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text("· 主聊天", style = MaterialTheme.typography.labelMedium, color = colors.onSurfaceVariant)
                    Spacer(Modifier.weight(1f))
                    if (selected) Icon(Icons.Outlined.Check, "当前聊天", Modifier.size(18.dp))
                }
            }
            item("active") { WorkspaceSectionTitle("后台工作台", active.size) }
            items(active, key = Thread::id) { thread ->
                WorkspaceRow(model, thread, bot.workspace, thread.id == current?.id) { showChat(ChatKey(thread.id)) }
                HorizontalDivider(color = colors.outlineVariant)
            }
            item("archived") { WorkspaceSectionTitle("已归档", archived.size) }
            items(archived, key = Thread::id) { thread ->
                WorkspaceRow(model, thread, bot.workspace, thread.id == current?.id) { showChat(ChatKey(thread.id)) }
                HorizontalDivider(color = colors.outlineVariant)
            }
        }
    }
    if (creating && main != null) NewWorkbenchDialog(model, ChatKey(main.id), { creating = false }, open)
}

@Composable
private fun WorkspaceSectionTitle(title: String, count: Int) {
    Text("$title ($count)", Modifier.padding(start = 8.dp, top = 16.dp, bottom = 4.dp),
        style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
}

@Composable
private fun WorkspaceRow(model: Workbench, thread: Thread, directory: String, selected: Boolean, open: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val running = model.isRunning(ChatKey(thread.id))
    val task = model.tasks.firstOrNull { it.text("conversationId") == thread.id }
    val status = when {
        running -> "运行中"
        task != null -> statusText(task.text("status"))
        else -> ""
    }
    val context = thread.workspace.takeIf { it.isNotBlank() && it != directory }
        ?.let { if (directory.isBlank()) it else it.removePrefix(directory.trimEnd('/') + "/") }
        ?: shortTime(thread.updated)
    val detail = listOf(status, context).filter(String::isNotBlank).joinToString(" · ")
    Row(Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = open).padding(horizontal = 8.dp, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        val icon = if (thread.archived) R.drawable.ic_mobile_archive else R.drawable.ic_mobile_terminal
        Box(Modifier.size(32.dp).background(colors.surfaceContainerHigh, MaterialTheme.shapes.small),
            contentAlignment = Alignment.Center) {
            MobileIcon(icon, 17.dp, if (running) colors.primary else colors.onSurfaceVariant)
        }
        Column(Modifier.weight(1f)) {
            Text(thread.title, style = MaterialTheme.typography.labelMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (detail.isNotBlank()) Text(detail, color = if (running) Color(0xFF18C964) else colors.onSurfaceVariant,
                style = MaterialTheme.typography.labelSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (selected) Icon(Icons.Outlined.Check, "当前工作台", Modifier.size(18.dp))
        else Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, null, Modifier.size(18.dp), tint = colors.onSurfaceVariant)
    }
}

@Composable
private fun NewWorkbenchDialog(model: Workbench, main: ChatKey, close: () -> Unit, open: () -> Unit) {
    var title by rememberSaveable { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    AlertDialog(onDismissRequest = { if (!busy) close() }, title = { Text("新建工作台") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(title, { title = it.take(160) }, label = { Text("工作台名称") },
                    singleLine = true, enabled = !busy)
                error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            }
        },
        dismissButton = { TextButton(close, enabled = !busy) { Text("取消") } },
        confirmButton = {
            TextButton({
                busy = true
                error = null
                model.createWorkspace(main, title.trim(), done = { busy = false }, error = { error = it }, opened = {
                    close()
                    open()
                })
            }, enabled = model.connected && title.isNotBlank() && !busy) { Text(if (busy) "创建中…" else "创建") }
        })
}
