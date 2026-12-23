package dev.entra.entra_client

import android.content.SharedPreferences
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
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

internal enum class ChatFontSize(val key: String, val label: String, val sizeSp: Int, val lineHeightSp: Int) {
    Small("small", "小", 14, 22),
    Medium("medium", "标准", 16, 25),
    Large("large", "偏大", 17, 27),
    XLarge("xlarge", "大", 19, 30);

    companion object {
        fun load(preferences: SharedPreferences): ChatFontSize {
            val saved = preferences.getString("appearance.chatFontSize", null)
            return entries.find { it.key == saved } ?: Medium
        }
    }
}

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
    var usageTab by rememberSaveable { mutableStateOf("tokens") }
    val updates = stringResource(R.string.app_updates)
    val title = when (route) {
        "" -> "设置"
        "updates" -> updates
        else -> navigation.settings.first { it.id == route }.label
    }
    val back: () -> Unit = { if (route.isEmpty()) close() else route = "" }
    BackHandler(onBack = back)
    Scaffold(containerColor = MaterialTheme.colorScheme.surface,
        topBar = {
            Box(Modifier.statusBarsPadding()) {
                val trailing: (@Composable () -> Unit)? = if (route == "usage") {
                    {
                        HeaderButton("刷新用量", R.drawable.kubai_rotate_cw, {
                            if (usageTab == "quotas") model.rootWorkbench.refreshQuotas() else model.rootWorkbench.refreshUsage()
                        })
                    }
                } else null
                PhoneToolbar(title, back, close = route.isEmpty(), trailing = trailing)
            }
        }) { padding ->
        AnimatedContent(targetState = route, modifier = Modifier.fillMaxSize().padding(padding), label = "设置页面",
            transitionSpec = {
                if (model.reduceMotion) EnterTransition.None togetherWith ExitTransition.None
                else {
                    val direction = if (targetState.isEmpty()) -1 else 1
                    val easing = CubicBezierEasing(.2f, 0f, 0f, 1f)
                    (slideInHorizontally(tween(180, easing = easing)) { it * direction / 5 } + fadeIn(tween(180))) togetherWith
                        (slideOutHorizontally(tween(180, easing = easing)) { -it * direction / 5 } + fadeOut(tween(180)))
                }
            }) { page ->
            when (page) {
                "settings" -> AppearancePreferences(model)
                "devices" -> DeviceSettings(model, login)
                "a2ui" -> MobileInterfaceCatalog()
                "usage" -> MobileUsage(model, usageTab) { usageTab = it }
                "updates" -> UpdateSettings(model)
                else -> SettingsIndex(model, updates) { route = it }
            }
        }
    }
}

@Composable
private fun SettingsIndex(model: Workbench, updateTitle: String, goTo: (String) -> Unit) {
    val navigation = LocalWorkbenchNavigation.current
    LaunchedEffect(model, model.workspaceConnection) {
        model.rootWorkbench.ensureUsageLoaded()
    }
    val total = model.rootWorkbench.usageReport?.filterDays(30)?.let(::aggregateUsageRows)?.total
    fun label(id: String) = navigation.settings.first { it.id == id }.label
    RecordList {
        PhoneCard {
            PhoneRow(label("settings"), detail = "主题、动效偏好与界面显示语言", value = model.appearance.label,
                icon = R.drawable.kubai_palette) { goTo("settings") }
            PanelDivider()
            PhoneRow(label("a2ui"), icon = R.drawable.kubai_grid) { goTo("a2ui") }
            PanelDivider()
            PhoneRow(label("devices"),
                detail = listOfNotNull(model.displayHost, stringResource(model.workspaceConnection.label)).joinToString(" · "),
                icon = R.drawable.kubai_monitor_smartphone) { goTo("devices") }
        }
        PhoneCard {
            PhoneRow(label("usage"), detail = "按助手与会话统计", value = total?.let(::compactTokenCount),
                icon = R.drawable.kubai_activity) { goTo("usage") }
            PanelDivider()
            PhoneRow(updateTitle, detail = "entra-daemon · ${stringResource(model.workspaceConnection.label)}",
                value = "v${model.updates.versionName}",
                icon = R.drawable.kubai_download) { goTo("updates") }
        }
    }
}

@Composable
private fun AppearancePreferences(model: Workbench) {
    val permission = androidx.activity.compose.rememberLauncherForActivityResult(
        androidx.activity.result.contract.ActivityResultContracts.RequestPermission(),
    ) { model.refresh() }
    val colors = MaterialTheme.colorScheme
    val systemDark = isSystemInDarkTheme()
    val largeText = LocalDensity.current.fontScale > 1.3f
    RecordList {
        Text("主题", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        val choices = listOf(ThemeChoice.Dark, ThemeChoice.Light, ThemeChoice.System)
        if (largeText) {
            PhoneCard {
                for ((index, choice) in choices.withIndex()) {
                    if (index > 0) PanelDivider()
                    PhoneRow(choice.label,
                        leading = { ThemePreview(choice.dark(systemDark), Modifier.size(width = 48.dp, height = 37.dp)) },
                        selected = choice == model.appearance, click = { model.chooseAppearance(choice) })
                }
            }
        } else {
            Row(Modifier.fillMaxWidth().selectableGroup(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                for (choice in choices) ThemeTile(choice, choice == model.appearance, choice.dark(systemDark),
                    Modifier.weight(1f)) { model.chooseAppearance(choice) }
            }
        }
        PhoneSection("显示与语言") {
            Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically) {
                Text("Bot 回复底色", Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
                Switch(colors = SwitchDefaults.colors(uncheckedBorderColor = colors.outlineVariant), checked = model.replyBackground, onCheckedChange = model::chooseReplyBackground)
            }
            PanelDivider()
            Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("系统通知", style = MaterialTheme.typography.titleMedium)
                CompactTabs(
                    listOf(WorkbenchEntry("quiet", "安静"), WorkbenchEntry("standard", "标准"), WorkbenchEntry("active", "积极")),
                    model.rootWorkbench.alertMode,
                    { mode ->
                        model.rootWorkbench.chooseAlerts(mode)
                        if (mode != "quiet" && android.os.Build.VERSION.SDK_INT >= 33) {
                            permission.launch(android.Manifest.permission.POST_NOTIFICATIONS)
                        }
                    },
                )
                Text("标准提醒结果和需要关注的消息，积极还会提醒进度。", style = MaterialTheme.typography.bodySmall)
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("夜间免打扰（22:00–08:00）", Modifier.weight(1f))
                    Switch(checked = model.rootWorkbench.alertNight, onCheckedChange = model.rootWorkbench::chooseAlertNight)
                }
                Text("聊天字号", style = MaterialTheme.typography.titleMedium)
                CompactTabs(
                    ChatFontSize.entries.map { WorkbenchEntry(it.key, it.label) },
                    model.chatFontSize.key,
                    { key -> ChatFontSize.entries.find { it.key == key }?.let(model::chooseChatFontSize) },
                )
                Text(
                    "示例消息：今天进度顺利，共完成 3 项改动。",
                    style = MaterialTheme.typography.bodyMedium.copy(
                        fontSize = androidx.compose.ui.unit.TextUnit(model.chatFontSize.sizeSp.toFloat(), androidx.compose.ui.unit.TextUnitType.Sp),
                        lineHeight = androidx.compose.ui.unit.TextUnit(model.chatFontSize.lineHeightSp.toFloat(), androidx.compose.ui.unit.TextUnitType.Sp),
                    ),
                    color = colors.onSurfaceVariant,
                )
            }
            PanelDivider()
            Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("减少动态效果", style = MaterialTheme.typography.titleMedium)
                    Text("减少设置页面的切换动画", style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
                }
                Switch(colors = SwitchDefaults.colors(uncheckedBorderColor = colors.outlineVariant), checked = model.reduceMotion, onCheckedChange = model::chooseReducedMotion)
            }
            PanelDivider()
            PhoneRow("界面语言", value = "简体中文（固定）")
            PanelDivider()
            PhoneRow("代码与终端字体", value = "JetBrains Mono")
        }
    }
}

@Composable
private fun ThemeTile(choice: ThemeChoice, selected: Boolean, dark: Boolean, modifier: Modifier, choose: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val shape = RoundedCornerShape(12.dp)
    Column(modifier.heightIn(min = 104.dp).clip(shape).background(colors.surfaceContainer)
        .border(1.dp, if (selected) colors.primary else colors.outlineVariant, shape)
        .selectable(selected, role = Role.RadioButton, onClick = choose).padding(8.dp),
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (choice == ThemeChoice.System) Row(Modifier.fillMaxWidth().clip(RoundedCornerShape(6.dp))) {
            ThemePreview(true, Modifier.weight(1f).height(64.dp), rounded = false)
            ThemePreview(false, Modifier.weight(1f).height(64.dp), rounded = false)
        } else ThemePreview(dark, Modifier.fillMaxWidth().height(64.dp))
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(choice.label, Modifier.weight(1f), style = MaterialTheme.typography.labelMedium)
            if (selected) MobileIcon(R.drawable.kubai_circle_check, 14.dp, tint = colors.primary)
        }
    }
}

@Composable
private fun ThemePreview(dark: Boolean, modifier: Modifier, rounded: Boolean = true) {
    val base = if (dark) Color(0xFF111112) else Color(0xFFF7F7F8)
    val panel = if (dark) Color(0xFF27272B) else Color(0xFFF2F2F4)
    val ink = if (dark) Color(0xFF6B6B6B) else Color(0xFFC4C4C0)
    val accent = if (dark) Color(0xFF303035) else Color(0xFF1C1C1E)
    Column(modifier.clip(RoundedCornerShape(if (rounded) 6.dp else 0.dp)).background(base).padding(7.dp),
        verticalArrangement = Arrangement.SpaceBetween) {
        Box(Modifier.fillMaxWidth(.45f).height(4.dp).background(ink, CircleShape))
        Box(Modifier.fillMaxWidth(.7f).height(6.dp).background(panel, CircleShape))
        Box(Modifier.align(Alignment.End).fillMaxWidth(.52f).height(7.dp).background(accent, CircleShape))
        Box(Modifier.fillMaxWidth(.6f).height(4.dp).background(ink, CircleShape))
    }
}
