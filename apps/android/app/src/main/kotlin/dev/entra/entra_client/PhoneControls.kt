package dev.entra.entra_client

import android.os.Build
import androidx.annotation.DrawableRes
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat

@Composable
internal fun PhoneToolbar(
    title: String,
    back: () -> Unit,
    close: Boolean = false,
    trailing: @Composable (() -> Unit)? = null,
) {
    Row(Modifier.fillMaxWidth().heightIn(min = 60.dp).padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        HeaderButton(if (close) "关闭" else "返回", if (close) R.drawable.kubai_x else R.drawable.kubai_arrow_left, back)
        Text(title, Modifier.weight(1f), style = MaterialTheme.typography.titleMedium,
            maxLines = 2, overflow = TextOverflow.Ellipsis)
        trailing?.invoke()
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun PhoneOverlay(
    title: String,
    dismiss: () -> Unit,
    back: (() -> Unit)? = null,
    fraction: Float = .78f,
    content: @Composable ColumnScope.() -> Unit,
) {
    val height = LocalConfiguration.current.screenHeightDp.dp * fraction
    ModalBottomSheet(dismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
        properties = ModalBottomSheetProperties(shouldDismissOnBackPress = back == null)) {
        OverlaySystemBars()
        BackHandler(enabled = back != null) { back?.invoke() }
        Column(Modifier.fillMaxWidth().height(height).imePadding()) {
            PhoneToolbar(title, back ?: dismiss, close = back == null)
            content()
        }
    }
}

@Composable
internal fun OverlaySystemBars() {
    val view = LocalView.current
    val dark = LocalDarkAppearance.current
    val window = (view.parent as? DialogWindowProvider)?.window ?: return
    SideEffect {
        if (Build.VERSION.SDK_INT >= 29) window.isNavigationBarContrastEnforced = false
        WindowCompat.getInsetsController(window, view).apply {
            isAppearanceLightStatusBars = !dark
            isAppearanceLightNavigationBars = !dark
        }
    }
}

@Composable
internal fun PhoneForm(
    title: String, back: () -> Unit, action: @Composable (() -> Unit)? = null, close: Boolean = false,
    content: @Composable ColumnScope.() -> Unit,
) {
    Scaffold(containerColor = MaterialTheme.colorScheme.surface,
        topBar = { Box(Modifier.statusBarsPadding()) { PhoneToolbar(title, back, close = close, trailing = action) } }) { padding ->
        Column(Modifier.fillMaxSize().padding(padding).imePadding()
            .verticalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp), content = content)
    }
}

@Composable
internal fun PhoneAction(text: String, click: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true) {
    Button(click, modifier.heightIn(min = 44.dp), enabled = enabled,
        colors = inverseButtonColors(),
        contentPadding = PaddingValues(horizontal = 18.dp, vertical = 8.dp)) {
        Text(text, style = MaterialTheme.typography.labelLarge)
    }
}

@Composable
internal fun PhoneCard(content: @Composable ColumnScope.() -> Unit) {
    val colors = MaterialTheme.colorScheme
    Surface(color = colors.surfaceContainer, shape = RoundedCornerShape(12.dp),
        border = BorderStroke(1.dp, colors.outlineVariant)) {
        Column(Modifier.fillMaxWidth(), content = content)
    }
}

@Composable
internal fun PhoneSection(label: String, content: @Composable ColumnScope.() -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(label, Modifier.padding(start = 4.dp), style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant)
        PhoneCard(content)
    }
}

@Composable
internal fun PhoneRow(
    title: String,
    detail: String? = null,
    value: String? = null,
    @DrawableRes icon: Int? = null,
    leading: @Composable (() -> Unit)? = null,
    selected: Boolean = false,
    enabled: Boolean = true,
    destructive: Boolean = false,
    compact: Boolean = false,
    titleLines: Int = Int.MAX_VALUE,
    trailing: @Composable (() -> Unit)? = null,
    click: (() -> Unit)? = null,
) {
    val colors = MaterialTheme.colorScheme
    val interaction = if (click == null) Modifier else Modifier.clickable(enabled = enabled, role = Role.Button, onClick = click)
    val property = compact && icon == null && leading == null && (value != null || trailing != null)
    Row(Modifier.fillMaxWidth().heightIn(min = if (compact) 44.dp else 52.dp).then(interaction)
        .padding(horizontal = 12.dp, vertical = if (compact) 8.dp else if (detail != null) 14.dp else 10.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        if (leading != null) leading()
        else if (icon != null) MobileIcon(icon, tint = colors.onSurfaceVariant)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, style = if (compact) MaterialTheme.typography.labelMedium else MaterialTheme.typography.labelLarge,
                maxLines = titleLines, overflow = TextOverflow.Ellipsis, color = when {
                    destructive -> colors.error
                    !enabled || property -> colors.onSurfaceVariant
                    else -> colors.onSurface
                })
            detail?.takeIf(String::isNotBlank)?.let {
                Text(it, style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
            }
        }
        value?.takeIf(String::isNotBlank)?.let {
            Text(it, Modifier.widthIn(max = if (property) 182.dp else 128.dp), style = MaterialTheme.typography.labelSmall,
                color = if (property && enabled) colors.onSurface else colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        trailing?.invoke()
        if (selected) MobileIcon(R.drawable.kubai_check, 18.dp, contentDescription = "已选择", tint = colors.primary)
        else if (click != null && !destructive && trailing == null) {
            MobileIcon(R.drawable.kubai_chevron_right, 18.dp, colors.onSurfaceVariant)
        }
    }
}

@Composable
internal fun ConnectionDot(connected: Boolean) {
    val colors = MaterialTheme.colorScheme
    val color = if (connected) Color(0xFF18C964) else colors.onSurfaceVariant
    Box(Modifier.size(7.dp).clip(CircleShape).background(color))
}

@Composable
internal fun PhoneSearchField(value: String, change: (String) -> Unit, hint: String, modifier: Modifier = Modifier) {
    val colors = MaterialTheme.colorScheme
    val keyboard = LocalSoftwareKeyboardController.current
    var focused by remember { mutableStateOf(false) }
    Row(modifier.heightIn(min = 40.dp).background(colors.surfaceContainer, CircleShape)
        .border(1.dp, if (focused) colors.primary else colors.outlineVariant, CircleShape).padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        MobileIcon(R.drawable.kubai_search, 18.dp, colors.onSurfaceVariant)
        BasicTextField(value, change, Modifier.weight(1f).onFocusChanged { focused = it.hasFocus }
            .semantics { contentDescription = hint }, singleLine = true,
            textStyle = MaterialTheme.typography.bodyMedium.copy(color = colors.onSurface),
            cursorBrush = SolidColor(colors.primary), keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
            keyboardActions = KeyboardActions(onSearch = { keyboard?.hide() }), decorationBox = { field ->
                if (value.isEmpty()) Text(hint, color = colors.onSurfaceVariant, style = MaterialTheme.typography.bodyMedium)
                field()
            })
        if (value.isNotEmpty()) Box(Modifier.size(32.dp).clip(CircleShape)
            .clickable(role = Role.Button) { change("") }.semantics { contentDescription = "清除搜索" },
            contentAlignment = Alignment.Center) { MobileIcon(R.drawable.kubai_x, 16.dp) }
    }
}

@Composable
internal fun PhoneField(
    value: String, change: (String) -> Unit, hint: String,
    modifier: Modifier = Modifier, singleLine: Boolean = true, enabled: Boolean = true,
) {
    val colors = MaterialTheme.colorScheme
    TextField(value, change, modifier.fillMaxWidth().border(1.dp, colors.outline, RoundedCornerShape(14.dp)), placeholder = { Text(hint) }, singleLine = singleLine,
        minLines = if (singleLine) 1 else 3, enabled = enabled, shape = RoundedCornerShape(14.dp),
        colors = TextFieldDefaults.colors(focusedContainerColor = colors.surfaceContainerHigh,
            unfocusedContainerColor = colors.surfaceContainerLow, disabledContainerColor = colors.surfaceContainerLow,
            focusedIndicatorColor = Color.Transparent, unfocusedIndicatorColor = Color.Transparent,
            disabledIndicatorColor = Color.Transparent))
}

@Composable
internal fun inverseButtonColors() = ButtonDefaults.buttonColors(
    containerColor = MaterialTheme.colorScheme.inverseSurface,
    contentColor = MaterialTheme.colorScheme.inverseOnSurface,
)

@Composable
internal fun neutralTextColors() = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.onSurface)

@Composable
internal fun neutralOutlineColors() = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.onSurface)
