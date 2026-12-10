package dev.entra.entra_client

import android.graphics.BitmapFactory
import androidx.annotation.DrawableRes
import androidx.compose.foundation.BorderStroke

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
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.graphics.ColorMatrix
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.sp
import androidx.compose.ui.unit.dp

internal val LocalEntraMono = staticCompositionLocalOf<FontFamily> { FontFamily.Monospace }

@Composable
internal fun MonoLabel(text: String, modifier: Modifier = Modifier, color: Color = MaterialTheme.colorScheme.onSurfaceVariant) {
    Text(text, modifier, color = color, maxLines = 1, overflow = TextOverflow.Ellipsis,
        style = MaterialTheme.typography.labelSmall.copy(fontFamily = LocalEntraMono.current,
            fontFeatureSettings = "tnum", fontWeight = FontWeight.Normal, lineHeight = 18.sp))
}

@Composable
internal fun MobileIcon(@DrawableRes icon: Int, size: Dp = 20.dp, tint: Color = LocalContentColor.current) {
    Icon(painterResource(icon), null, Modifier.size(size), tint = tint)
}

@Composable
internal fun HeaderButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    filled: Boolean = true,
    accent: Boolean = false,
    content: @Composable () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val background = when {
        accent -> colors.inverseSurface
        filled -> colors.surfaceContainer
        else -> Color.Transparent
    }
    Surface(onClick = onClick, modifier = modifier.size(40.dp).semantics { contentDescription = label },
        shape = CircleShape, color = background, contentColor = if (accent) colors.inverseOnSurface else colors.onSurface,
        border = if (filled && !accent) BorderStroke(1.dp, colors.outlineVariant) else null) {
        Box(contentAlignment = Alignment.Center) { content() }
    }
}

@Composable
internal fun HeaderButton(label: String, icon: ImageVector, onClick: () -> Unit, filled: Boolean = true, accent: Boolean = false) =
    HeaderButton(label, onClick, filled = filled, accent = accent) {
        Icon(icon, null, Modifier.size(20.dp))
    }

private val wordmarkContrast = ColorFilter.colorMatrix(ColorMatrix(floatArrayOf(
    1.14f, 0f, 0f, 0f, -35f,
    0f, 1.14f, 0f, 0f, -35f,
    0f, 0f, 1.14f, 0f, -35f,
    0f, 0f, 0f, 1f, 0f,
)))

@Composable
internal fun EntraWordmark() {
    val dark = LocalDarkAppearance.current
    val assets = LocalContext.current.assets
    val mark = remember(assets, dark) {
        val file = if (dark) "entra-wordmark-dark.jpeg" else "entra-wordmark-light.jpeg"
        assets.open(file).use {
            BitmapFactory.decodeStream(it, null, BitmapFactory.Options().apply { inSampleSize = 2 })?.asImageBitmap()
        }
    }
    if (mark == null) {
        Text("ENTRA", style = MaterialTheme.typography.titleMedium)
        return
    }
    Canvas(Modifier.size(width = 112.dp, height = 18.dp)) {
        // Both desktop assets share the same padded canvas. Blend its background into the dock.
        clipRect {
            drawImage(mark, srcOffset = IntOffset(116, 145), srcSize = IntSize(550, 82),
                dstSize = IntSize(size.width.toInt(), size.height.toInt()),
                colorFilter = if (dark) wordmarkContrast else null,
                blendMode = if (dark) BlendMode.Screen else BlendMode.Multiply)
        }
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
            PanelDivider()
            DetailRow(navigation.settings.first { it.id == "a2ui" }.label) { goTo("a2ui") }
        }
    }
}

@Composable
internal fun CompactTabs(
    tabs: List<WorkbenchEntry>, selected: String, onSelect: (String) -> Unit, modifier: Modifier = Modifier,
) {
    val colors = MaterialTheme.colorScheme
    Row(modifier.clip(CircleShape).background(colors.surfaceContainer)
        .border(1.dp, colors.outlineVariant, CircleShape).padding(4.dp).selectableGroup(),
        horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        for (tab in tabs) {
            val active = tab.id == selected
            Box(Modifier.heightIn(min = 30.dp).clip(CircleShape)
                .background(if (active) colors.surfaceContainerHigh else Color.Transparent)
                .selectable(active, role = Role.Tab, onClick = { onSelect(tab.id) }).padding(horizontal = 16.dp, vertical = 4.dp),
                contentAlignment = Alignment.Center) {
                Text(tab.label, style = MaterialTheme.typography.labelLarge,
                    color = if (active) colors.onSurface else colors.onSurfaceVariant)
            }
        }
    }
}

@Composable
internal fun Panel(content: @Composable ColumnScope.() -> Unit) {
    Surface(color = MaterialTheme.colorScheme.surfaceContainerLow, shape = RoundedCornerShape(12.dp),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant)) {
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
