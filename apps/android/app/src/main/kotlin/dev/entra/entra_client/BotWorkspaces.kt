package dev.entra.entra_client

import androidx.activity.compose.BackHandler
import androidx.annotation.DrawableRes
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

internal const val NewWorkbenchTitle = "新工作台"

@Composable
internal fun BotWorkspacesPage(
    model: Workbench, bot: Bot, current: ChatKey?, snackbar: SnackbarHostState, back: () -> Unit, open: () -> Unit,
) {
    val main = model.main(bot.id)
    val (archived, active) = model.workspaces(bot.id).partition(Thread::archived)
    val colors = MaterialTheme.colorScheme
    var creating by remember(bot.id) { mutableStateOf(false) }
    val showChat: (ChatKey) -> Unit = { chat ->
        model.open(chat)
        open()
    }
    BackHandler(onBack = back)
    Scaffold(containerColor = colors.surface, snackbarHost = { SnackbarHost(snackbar) }, topBar = {
        Row(Modifier.statusBarsPadding().fillMaxWidth().padding(12.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            HeaderButton("返回对话", R.drawable.kubai_arrow_left, back)
            Text("工作台", Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
            Button({
                val parent = main ?: return@Button
                creating = true
                model.createWorkspace(ChatKey(parent.id), NewWorkbenchTitle, done = { creating = false }, opened = open)
            }, enabled = model.connected && main != null && !creating,
                modifier = Modifier.height(36.dp),
                colors = ButtonDefaults.buttonColors(containerColor = colors.inverseSurface, contentColor = colors.inverseOnSurface),
                contentPadding = PaddingValues(horizontal = 12.dp)) {
                MobileIcon(R.drawable.kubai_plus, 16.dp)
                Spacer(Modifier.width(4.dp))
                Text(if (creating) "新建中…" else "新建", style = MaterialTheme.typography.labelSmall)
            }
        }
    }) { padding ->
        LazyColumn(Modifier.fillMaxSize().padding(padding), contentPadding = PaddingValues(horizontal = 8.dp, vertical = 4.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp)) {
            item("main") {
                val selected = main != null && main.id == current?.id
                Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(18.dp))
                    .background(colors.surfaceContainerHigh.copy(alpha = .6f))
                    .clickable(enabled = main != null || model.connected, role = Role.Button) {
                        if (main == null) {
                            model.open(bot)
                            open()
                        } else showChat(ChatKey(main.id))
                    }.padding(horizontal = 8.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    BotAvatar(bot, 32.dp)
                    Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(bot.name, Modifier.weight(1f, fill = false), style = MaterialTheme.typography.labelMedium,
                            maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text("· 主聊天", style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant)
                    }
                    if (selected) MobileIcon(R.drawable.kubai_check, 18.dp, contentDescription = "当前聊天")
                }
            }
            item("active") { WorkspaceSectionTitle("后台工作台", active.size, R.drawable.kubai_waypoints) }
            items(active, key = Thread::id) { thread -> WorkspaceRow(model, thread) { showChat(ChatKey(thread.id)) } }
            item("archived") { WorkspaceSectionTitle("已归档", archived.size, R.drawable.kubai_archive) }
            items(archived, key = Thread::id) { thread -> WorkspaceRow(model, thread) { showChat(ChatKey(thread.id)) } }
        }
    }
}

@Composable
private fun WorkspaceSectionTitle(title: String, count: Int, @DrawableRes icon: Int) {
    val color = MaterialTheme.colorScheme.onSurfaceVariant
    Row(Modifier.padding(start = 8.dp, top = 8.dp), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        MobileIcon(icon, 16.dp, color)
        Text("$title ($count)", style = MaterialTheme.typography.labelSmall, color = color)
    }
}

@Composable
private fun WorkspaceRow(model: Workbench, thread: Thread, open: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Row(Modifier.fillMaxWidth().heightIn(min = 38.dp).clip(RoundedCornerShape(18.dp))
        .clickable(role = Role.Button, onClick = open).padding(horizontal = 8.dp, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(thread.title, Modifier.weight(1f), style = MaterialTheme.typography.labelMedium,
            color = if (thread.archived) colors.onSurfaceVariant else colors.onSurface,
            maxLines = 1, overflow = TextOverflow.Ellipsis)
        when (thread.workspaceOrigin) {
            "bot" -> Text("Bot 发起", style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant)
            "user" -> Text("用户发起", style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant)
        }
        if (!thread.archived && model.connected && model.isRunning(ChatKey(thread.id))) WorkbenchRunningRing(model.reduceMotion)
        else if (!thread.archived && model.unread(thread)) Box(Modifier.size(8.dp).clip(CircleShape)
            .background(Color(0xFF18C964)).semantics { contentDescription = "未查看" })
    }
}

@Composable
internal fun WorkbenchRunningRing(reduceMotion: Boolean, modifier: Modifier = Modifier.size(16.dp)) {
    val color = MaterialTheme.colorScheme.primary
    val ring = modifier.semantics { contentDescription = "运行中" }
    if (reduceMotion) CircularProgressIndicator(progress = { .25f }, modifier = ring, color = color,
        trackColor = color.copy(alpha = .25f), strokeWidth = 2.dp)
    else CircularProgressIndicator(ring, color = color, trackColor = color.copy(alpha = .25f), strokeWidth = 2.dp)
}
