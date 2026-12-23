package dev.entra.entra_client

import android.content.ActivityNotFoundException
import android.content.Intent
import android.graphics.Color as SystemColor
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.lifecycleScope
import androidx.core.content.FileProvider
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import okhttp3.HttpUrl

class UpdateFileProvider : FileProvider()

class NativeActivity : ComponentActivity() {
    private var alertToken by mutableStateOf<String?>(null)

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        alertToken = intent.getStringExtra(notificationExtra)
    }

    private var resumed by mutableStateOf(false)
    private var launching by mutableStateOf(false)

    override fun onResume() {
        super.onResume()
        resumed = true
    }

    override fun onPause() {
        launching = false
        resumed = false
        super.onPause()
    }

    // The workbench currently has a single Simplified Chinese interface.
    override fun attachBaseContext(base: android.content.Context) {
        val locale = android.content.res.Configuration().apply { setLocale(java.util.Locale.SIMPLIFIED_CHINESE) }
        super.attachBaseContext(base.createConfigurationContext(locale))
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (savedInstanceState == null) alertToken = intent.getStringExtra(notificationExtra)
        val diagnostics = (application as EntraApplication).startupDiagnostics
        if (diagnostics.failure.value == null) {
            try {
                launching = savedInstanceState == null
                openWorkbench()
            } catch (error: Exception) {
                if (error is CancellationException) throw error
                diagnostics.record("Workbench startup", error)
            } catch (error: LinkageError) {
                diagnostics.record("Workbench startup", error)
            }
        }

        lifecycleScope.launch {
            val report = diagnostics.failure.filterNotNull().first()
            viewModelStore.clear()
            setContentView(startupRecovery(report) {
                diagnostics.retry()
                recreate()
            })
        }
    }

    private fun openWorkbench() {
        val navigation = WorkbenchNavigation(assets)
        val model = ViewModelProvider(this)[WorkbenchViewModel::class.java].workbench
        val updates = model.updates
        val sources = activityResultRegistry.register("update-sources", this, ActivityResultContracts.StartActivityForResult()) {
            updates.permissionResult(canInstallUpdate())
        }
        val installer = activityResultRegistry.register("update-installer", this, ActivityResultContracts.StartActivityForResult()) { result ->
            if (result.resultCode != RESULT_OK) updates.installIncomplete()
        }
        setContent {
            val dark = model.appearance.dark(isSystemInDarkTheme())
            val login = model.browserLogin
            LaunchedEffect(login, resumed) {
                if (resumed && login != null) model.browserOpened(login, openLogin(login))
            }
            LaunchedEffect(resumed, alertToken) {
                model.foreground = resumed
                if (resumed) {
                    updates.check()
                    alertToken?.let { model.followAlert(it); alertToken = null }
                    model.selectedWorkbench.activeChat?.let { model.selectedWorkbench.load(it) }
                }
            }
            LaunchedEffect(resumed, updates.installRequest, model.unlinking) {
                if (!resumed || model.unlinking || model.credentials == null) return@LaunchedEffect
                val apk = updates.claimInstall() ?: return@LaunchedEffect
                try {
                    if (canInstallUpdate()) installer.launch(updateInstaller(apk))
                    else {
                        updates.requestPermission(apk)
                        sources.launch(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.fromParts("package", packageName, null)))
                    }
                } catch (_: ActivityNotFoundException) {
                    updates.installIncomplete()
                } catch (_: SecurityException) {
                    updates.installIncomplete()
                }
            }
            val scale = rememberCoroutineScope().coroutineContext[MotionDurationScale]?.scaleFactor ?: 1f
            val showLaunch = launching && scale > 0f && model.issue == null
            SideEffect {
                if (launching && !showLaunch) launching = false
                val bar = if (dark || showLaunch) SystemBarStyle.dark(SystemColor.TRANSPARENT)
                    else SystemBarStyle.light(SystemColor.TRANSPARENT, SystemColor.TRANSPARENT)
                enableEdgeToEdge(statusBarStyle = bar, navigationBarStyle = bar)
            }
            val offlineBots by remember(model) {
                derivedStateOf { model.chatWorkbenches.filterNot { it.connected }.flatMapTo(mutableSetOf()) { it.bots } }
            }
            // Keep the same workbench and avatar renderer mounted throughout startup.
            Box {
                CompositionLocalProvider(LocalWorkbenchNavigation provides navigation, LocalDarkAppearance provides dark,
                    LocalOfflineBots provides offlineBots, LocalChatFontSize provides model.chatFontSize) {
                    EntraTheme(dark) {
                        PortraitHost(resumed) {
                            Surface(modifier = if (showLaunch) Modifier.clearAndSetSemantics {} else Modifier) {
                                WorkbenchScreen(model, showNotices = resumed && !showLaunch, openLogin = ::openLogin)
                            }
                        }
                    }
                }
                if (showLaunch) LaunchAnimation { launching = false }
            }
        }
    }

    private fun canInstallUpdate() = Build.VERSION.SDK_INT < 26 || packageManager.canRequestPackageInstalls()

    @Suppress("DEPRECATION")
    private fun updateInstaller(apk: File): Intent {
        val uri = FileProvider.getUriForFile(this, "$packageName.updates", apk)
        return Intent(Intent.ACTION_INSTALL_PACKAGE, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            .putExtra(Intent.EXTRA_RETURN_RESULT, true)
    }

    private fun openLogin(url: HttpUrl): Boolean {
        val login = tailscaleLoginUrl(url.toString()) ?: return false
        return try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(login.toString())).addCategory(Intent.CATEGORY_BROWSABLE))
            true
        } catch (_: ActivityNotFoundException) {
            false
        } catch (_: SecurityException) {
            false
        }
    }
}

internal val LocalDarkAppearance = staticCompositionLocalOf { true }
internal val LocalChatFontSize = staticCompositionLocalOf { ChatFontSize.Medium }

@Composable
internal fun EntraTheme(dark: Boolean, content: @Composable () -> Unit) {
    val primary = Color(0xFF1D8CFF)
    val colors = if (dark) darkColorScheme(
        primary = primary, onPrimary = Color(0xFF111112),
        error = Color(0xFFFF596A), onError = Color(0xFF111112),
        errorContainer = Color(0xFF381D23), onErrorContainer = Color(0xFFFFC4CA),
        primaryContainer = Color(0xFF172E49), onPrimaryContainer = Color(0xFFEAF4FF),
        secondaryContainer = Color(0xFF27272B), onSecondaryContainer = Color(0xFFF2F2F4),
        background = Color(0xFF111112), surface = Color(0xFF111112),
        onBackground = Color(0xFFF2F2F4), tertiary = Color(0xFFFFB017),
        surfaceContainerLow = Color(0xFF0B0B0C), surfaceContainer = Color(0xFF1B1B1E),
        surfaceContainerHigh = Color(0xFF27272B), surfaceContainerHighest = Color(0xFF303035),
        onSurface = Color(0xFFF2F2F4), onSurfaceVariant = Color(0xFF98989E),
        outline = Color(0xFF38383D), outlineVariant = Color(0xFF2A2A2E),
        inverseSurface = Color.White, inverseOnSurface = Color(0xFF111112),
    ) else lightColorScheme(
        primary = primary, onPrimary = Color(0xFF111112),
        error = Color(0xFFB42335), onError = Color.White,
        errorContainer = Color(0xFFFFECEE), onErrorContainer = Color(0xFF861B2B),
        primaryContainer = Color(0xFFE7F2FF), onPrimaryContainer = Color(0xFF114A85),
        secondaryContainer = Color(0xFFF2F2F4), onSecondaryContainer = Color(0xFF141416),
        background = Color.White, surface = Color.White,
        onBackground = Color(0xFF141416), tertiary = Color(0xFF92580A),
        surfaceContainerLow = Color(0xFFF7F7F8), surfaceContainer = Color.White,
        surfaceContainerHigh = Color(0xFFEBEBEF), surfaceContainerHighest = Color(0xFFE5E5EA),
        onSurface = Color(0xFF141416), onSurfaceVariant = Color(0xFF6E6E73),
        outline = Color(0xFFC7C7CC), outlineVariant = Color(0xFFE5E5EA),
        inverseSurface = Color(0xFF111112), inverseOnSurface = Color.White,
    )
    val assets = LocalContext.current.assets
    val type = remember(assets) {
        val family = FontFamily(
            Font("fonts/Inter-Regular.ttf", assets),
            Font("fonts/Inter-Medium.ttf", assets, FontWeight.Medium),
            Font("fonts/Inter-SemiBold.ttf", assets, FontWeight.SemiBold),
            Font("fonts/Inter-Bold.ttf", assets, FontWeight.Bold),
        )
        fun style(size: Int, height: Int, weight: FontWeight = FontWeight.Normal) =
            TextStyle(fontFamily = family, fontSize = size.sp, lineHeight = height.sp, fontWeight = weight)
        Typography(
            headlineMedium = style(24, 30, FontWeight.Bold),
            headlineSmall = style(23, 29, FontWeight.Bold),
            titleLarge = style(18, 24, FontWeight.SemiBold),
            titleMedium = style(15, 20, FontWeight.SemiBold),
            titleSmall = style(13, 18, FontWeight.SemiBold),
            bodyLarge = style(16, 24), bodyMedium = style(14, 22), bodySmall = style(13, 19),
            labelLarge = style(14, 20, FontWeight.Medium),
            labelMedium = style(13, 18, FontWeight.Medium), labelSmall = style(12, 16, FontWeight.Medium),
        )
    }
    val mono = remember(assets) { FontFamily(Font("fonts/JetBrainsMono-Regular.ttf", assets)) }
    CompositionLocalProvider(LocalEntraMono provides mono) {
        MaterialTheme(colorScheme = colors, typography = type, content = content)
    }
}
