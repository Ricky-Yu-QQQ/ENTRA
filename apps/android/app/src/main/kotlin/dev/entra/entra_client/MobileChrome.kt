package dev.entra.entra_client

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.KeyboardArrowRight
import androidx.compose.material.icons.outlined.DateRange
import androidx.compose.material.icons.outlined.Place
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

@Composable
internal fun HeaderButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    filled: Boolean = true,
    content: @Composable () -> Unit,
) {
    Box(modifier.size(42.dp).clip(CircleShape)
        .background(if (filled) MaterialTheme.colorScheme.surfaceContainerHigh else Color.Transparent)
        .clickable(role = Role.Button, onClick = onClick)
        .semantics { contentDescription = label }, contentAlignment = Alignment.Center) {
        content()
    }
}

@Composable
internal fun HeaderButton(label: String, icon: ImageVector, onClick: () -> Unit, filled: Boolean = true) =
    HeaderButton(label, onClick, filled = filled) {
        Icon(icon, null, Modifier.size(20.dp))
    }

@Composable
internal fun SidebarIcon() {
    val color = LocalContentColor.current
    Canvas(Modifier.size(20.dp)) {
        val unit = size.width / 20
        drawRect(color, Offset(2.5f * unit, 4f * unit), Size(15f * unit, 12f * unit), style = Stroke(2f * unit))
        drawLine(color, Offset(13f * unit, 4f * unit), Offset(13f * unit, 16f * unit), 2f * unit)
        drawLine(color, Offset(15f * unit, 8f * unit), Offset(17f * unit, 8f * unit), unit)
        drawLine(color, Offset(15f * unit, 12f * unit), Offset(17f * unit, 12f * unit), unit)
    }
}

@Composable
internal fun OverflowGlyph() {
    val color = LocalContentColor.current
    Canvas(Modifier.size(16.dp)) {
        for (offset in listOf(.25f, .5f, .75f)) {
            drawCircle(color, size.width * .09f, Offset(size.width * offset, size.height * .5f))
        }
    }
}

@Composable
internal fun BrandWell(size: Dp, mark: Dp) {
    val colors = MaterialTheme.colorScheme
    val shape = RoundedCornerShape(size * .28f)
    Box(Modifier.size(size).background(colors.surfaceContainerHigh, shape).border(1.dp, colors.outline, shape),
        contentAlignment = Alignment.Center) {
        Image(painterResource(R.drawable.ic_entra), null, Modifier.size(mark))
    }
}

@Composable
internal fun MobilePageHeader(title: String, onBack: () -> Unit, connection: Boolean? = null) {
    Column(Modifier.statusBarsPadding()) {
        Row(Modifier.fillMaxWidth().heightIn(min = 52.dp).padding(horizontal = 10.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            HeaderButton("返回", Icons.AutoMirrored.Outlined.ArrowBack, onBack)
            Text(title, Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
            connection?.let {
                Text(if (it) "已连接" else "等待连接", color = MaterialTheme.colorScheme.onSurfaceVariant,
                    style = MaterialTheme.typography.bodySmall)
            }
        }
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
    }
}

@Composable
internal fun WorkspaceDrawer(
    model: Workbench, close: () -> Unit, goTo: (String) -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val navigation = LocalWorkbenchNavigation.current
    Column(Modifier.fillMaxSize().background(colors.surfaceContainerLow).systemBarsPadding()
        .padding(horizontal = 14.dp, vertical = 14.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(11.dp)) {
            Box(Modifier.clip(RoundedCornerShape(14.dp)).clickable(onClick = close)
                .semantics { contentDescription = "关闭工作区" }) { BrandWell(44.dp, 24.dp) }
            Column(Modifier.weight(1f)) {
                Text("ENTRA", style = MaterialTheme.typography.titleLarge)
                Text(stringResource(model.workspaceConnection.label), style = MaterialTheme.typography.bodySmall,
                    color = colors.onSurfaceVariant)
            }
            HeaderButton("设置", Icons.Outlined.Settings, { goTo("preferences") })
        }
        Spacer(Modifier.height(20.dp))
        Panel {
            for ((index, item) in navigation.workspace.withIndex()) {
                if (index > 0) PanelDivider()
                DetailRow(item.label, icon = if (item.id == "routines") Icons.Outlined.DateRange else Icons.Outlined.Place) {
                    goTo(item.id)
                }
            }
        }
    }
}

@Composable
internal fun CompactTabs(
    tabs: List<WorkbenchEntry>, selected: String, onSelect: (String) -> Unit, modifier: Modifier = Modifier,
) {
    val colors = MaterialTheme.colorScheme
    Row(modifier.selectableGroup(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        for (tab in tabs) {
            val active = tab.id == selected
            Box(Modifier.heightIn(min = 39.dp).clip(CircleShape)
                .background(if (active) colors.surfaceContainerHigh else Color.Transparent)
                .selectable(active, role = Role.Tab, onClick = { onSelect(tab.id) }).padding(horizontal = 13.dp),
                contentAlignment = Alignment.Center) {
                Text(tab.label, style = MaterialTheme.typography.labelLarge,
                    color = if (active) colors.onSurface else colors.onSurfaceVariant)
            }
        }
    }
}

@Composable
internal fun Panel(content: @Composable ColumnScope.() -> Unit) {
    Surface(color = MaterialTheme.colorScheme.surfaceContainerLow, shape = RoundedCornerShape(14.dp),
        border = androidx.compose.foundation.BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant)) {
        Column(Modifier.fillMaxWidth(), content = content)
    }
}

@Composable
internal fun PanelDivider() {
    HorizontalDivider(Modifier.padding(horizontal = 14.dp), color = MaterialTheme.colorScheme.outlineVariant)
}

@Composable
internal fun DetailRow(
    label: String,
    detail: String? = null,
    icon: ImageVector? = null,
    enabled: Boolean = true,
    open: (() -> Unit)? = null,
) {
    val colors = MaterialTheme.colorScheme
    val action = if (open == null) Modifier else Modifier.clickable(enabled = enabled, role = Role.Button, onClick = open)
    Row(Modifier.fillMaxWidth().heightIn(min = 50.dp).then(action).padding(horizontal = 14.dp, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
        icon?.let { Icon(it, null, Modifier.size(19.dp), tint = colors.onSurfaceVariant) }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(label, style = MaterialTheme.typography.bodyLarge, color = if (enabled) colors.onSurface else colors.onSurfaceVariant)
            detail?.takeIf(String::isNotBlank)?.let {
                Text(it, style = MaterialTheme.typography.bodyMedium, color = colors.onSurfaceVariant,
                    maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
        if (open != null) Icon(Icons.AutoMirrored.Outlined.KeyboardArrowRight, null, Modifier.size(17.dp), tint = colors.onSurfaceVariant)
    }
}
