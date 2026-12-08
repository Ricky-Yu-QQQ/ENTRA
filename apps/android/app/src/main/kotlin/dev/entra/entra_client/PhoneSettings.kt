package dev.entra.entra_client

import android.content.SharedPreferences
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Build
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material.icons.outlined.Phone
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.Star
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import okhttp3.HttpUrl

internal enum class ThemeChoice(val label: String) {
    System("跟随系统"), Light("浅色"), Dark("深色");

    fun dark(systemDark: Boolean): Boolean = when (this) {
        System -> systemDark
        Light -> false
        Dark -> true
    }

    companion object {
        fun load(preferences: SharedPreferences): ThemeChoice {
            val saved = entries.find { it.name == preferences.getString("appearance.theme", null) }
            if (saved != null) return saved
            if (!preferences.contains("appearance.dark")) return Dark
            return if (preferences.getBoolean("appearance.dark", true)) Dark else Light
        }
    }
}

@Composable
internal fun PhoneSettings(model: Workbench, login: (HttpUrl) -> Boolean, initial: String, close: () -> Unit) {
    val navigation = LocalWorkbenchNavigation.current
    var route by rememberSaveable(initial) { mutableStateOf(initial) }
    val provider = route.takeIf { it.startsWith("runtime/") }?.substringAfter('/')
    val title = when {
        provider != null -> providerLabel(provider)
        route == "updates" -> stringResource(R.string.app_updates)
        route.isBlank() -> "设置"
        else -> navigation.settings.find { it.id == route }?.label.orEmpty()
    }
    val levelBack: (() -> Unit)? = if (route.isBlank()) null else {
        { route = if (provider == null) "" else "providers" }
    }
    PhoneOverlay(title, close, levelBack) {
        key(route) {
            when {
                provider != null -> RuntimeInfoPage(model, provider)
                route == "settings" -> AppearancePreferences(model)
                route == "devices" -> DeviceSettings(model, login)
                route == "providers" -> RuntimePreferences(model) { route = "runtime/$it" }
                route == "usage" -> MobileUsage(model)
                route == "updates" -> UpdateSettings(model.updates)
                route == "a2ui" -> MobileInterfaceCatalog()
                else -> RecordList {
                    PhoneCard {
                        PhoneRow("工作区", detail = model.workspaceName ?: model.credentials?.host?.host, leading = { BrandWell(38.dp, 21.dp) },
                            value = stringResource(model.workspaceConnection.label))
                    }
                    PhoneSection("工作区") {
                        PhoneRow(navigation.settings.first { it.id == "providers" }.label,
                            icon = Icons.Outlined.Build, click = { route = "providers" })
                        PanelDivider()
                        PhoneRow(navigation.settings.first { it.id == "devices" }.label,
                            icon = Icons.Outlined.Phone, click = { route = "devices" })
                        PanelDivider()
                        PhoneRow(navigation.settings.first { it.id == "usage" }.label,
                            icon = Icons.Outlined.Info, click = { route = "usage" })
                    }
                    PhoneSection("偏好设置") {
                        PhoneRow(navigation.settings.first { it.id == "settings" }.label, value = model.appearance.label,
                            icon = Icons.Outlined.Settings, click = { route = "settings" })
                        PanelDivider()
                        PhoneRow(stringResource(R.string.app_updates), icon = Icons.Outlined.Info,
                            value = model.updates.release?.let { stringResource(R.string.update_available_version, it.name) },
                            click = { route = "updates" })
                    }
                    PhoneSection("工具") {
                        PhoneRow(navigation.settings.first { it.id == "a2ui" }.label,
                            icon = Icons.Outlined.Star, click = { route = "a2ui" })
                    }
                }
            }
        }
    }
}

@Composable
private fun AppearancePreferences(model: Workbench) {
    val systemDark = isSystemInDarkTheme()
    val largeText = LocalDensity.current.fontScale > 1.3f
    RecordList {
        Text("主题", color = MaterialTheme.colorScheme.onSurfaceVariant,
            style = MaterialTheme.typography.labelLarge, modifier = Modifier.padding(start = 4.dp))
        if (largeText) {
            PhoneCard {
                for ((index, choice) in ThemeChoice.entries.withIndex()) {
                    if (index > 0) PanelDivider()
                    PhoneRow(choice.label, leading = { ThemePreview(choice.dark(systemDark), Modifier.size(width = 48.dp, height = 37.dp)) },
                        selected = choice == model.appearance, click = { model.chooseAppearance(choice) })
                }
            }
        } else {
            Row(Modifier.fillMaxWidth().selectableGroup(), horizontalArrangement = Arrangement.spacedBy(9.dp)) {
                for (choice in ThemeChoice.entries) ThemeTile(choice, choice == model.appearance, choice.dark(systemDark),
                    Modifier.weight(1f)) { model.chooseAppearance(choice) }
            }
        }
    }
}

@Composable
private fun ThemeTile(choice: ThemeChoice, selected: Boolean, dark: Boolean, modifier: Modifier, choose: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val shape = RoundedCornerShape(15.dp)
    Column(modifier.heightIn(min = 116.dp).clip(shape).background(colors.surfaceContainer)
        .border(1.dp, if (selected) colors.primary else colors.outlineVariant, shape)
        .selectable(selected, role = Role.RadioButton, onClick = choose).padding(9.dp),
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        ThemePreview(dark, Modifier.fillMaxWidth().height(72.dp))
        Text(choice.label, style = MaterialTheme.typography.labelLarge, color = if (selected) colors.primary else colors.onSurface)
    }
}

@Composable
private fun ThemePreview(dark: Boolean, modifier: Modifier) {
    val base = if (dark) Color(0xFF141414) else Color(0xFFFAFAF9)
    val panel = if (dark) Color(0xFF292929) else Color(0xFFE7E7E5)
    val ink = if (dark) Color(0xFF6B6B6B) else Color(0xFFC4C4C0)
    val accent = if (dark) Color(0xFF4B8DFF) else Color(0xFF215BA9)
    Column(modifier.clip(RoundedCornerShape(9.dp)).background(base).padding(7.dp),
        verticalArrangement = Arrangement.SpaceBetween) {
        Box(Modifier.fillMaxWidth(.45f).height(4.dp).background(ink, CircleShape))
        Box(Modifier.fillMaxWidth(.7f).height(6.dp).background(panel, CircleShape))
        Box(Modifier.align(Alignment.End).fillMaxWidth(.52f).height(7.dp).background(accent, CircleShape))
        Box(Modifier.fillMaxWidth(.6f).height(4.dp).background(ink, CircleShape))
    }
}
