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
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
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
    private var resumed by mutableStateOf(false)

    override fun onResume() {
        super.onResume()
        resumed = true
    }

    override fun onPause() {
        resumed = false
        super.onPause()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val diagnostics = (application as EntraApplication).startupDiagnostics
        if (diagnostics.failure.value == null) {
            try {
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
            LaunchedEffect(resumed) { if (resumed) updates.check() }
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
            SideEffect {
                val bar = if (dark) SystemBarStyle.dark(SystemColor.TRANSPARENT)
                    else SystemBarStyle.light(SystemColor.TRANSPARENT, SystemColor.TRANSPARENT)
                enableEdgeToEdge(statusBarStyle = bar, navigationBarStyle = bar)
            }
            CompositionLocalProvider(LocalWorkbenchNavigation provides navigation, LocalDarkAppearance provides dark) {
                EntraTheme(dark) { Surface { WorkbenchScreen(model, resumed, ::openLogin) } }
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

@Composable
internal fun EntraTheme(dark: Boolean, content: @Composable () -> Unit) {
    val colors = if (dark) darkColorScheme(
        primary = Color(0xFF4B8DFF), onPrimary = Color(0xFF101A2B),
        primaryContainer = Color(0xFF172339), onPrimaryContainer = Color(0xFFF1F1F1),
        secondaryContainer = Color(0xFF292929), onSecondaryContainer = Color(0xFFF1F1F1),
        background = Color(0xFF0D0D0D), surface = Color(0xFF131313),
        onBackground = Color(0xFFF1F1F1), tertiary = Color(0xFFE4AF71),
        surfaceContainerLow = Color(0xFF1A1A1A), surfaceContainer = Color(0xFF212121),
        surfaceContainerHigh = Color(0xFF252525), surfaceContainerHighest = Color(0xFF2A2A2A),
        onSurface = Color(0xFFF1F1F1), onSurfaceVariant = Color(0xFF9B9B9B),
        outline = Color(0xFF373737), outlineVariant = Color(0xFF292929),
        inverseSurface = Color(0xFFF0F0F0), inverseOnSurface = Color(0xFF131313),
    ) else lightColorScheme(
        primary = Color(0xFF215BA9), onPrimary = Color.White,
        primaryContainer = Color(0xFFEFEFF2), onPrimaryContainer = Color(0xFF111114),
        secondaryContainer = Color(0xFFEFEFF2), onSecondaryContainer = Color(0xFF111114),
        background = Color(0xFFF4F4F2), surface = Color(0xFFFAFAF9),
        onBackground = Color(0xFF161616), tertiary = Color(0xFF8A582A),
        surfaceContainerLow = Color(0xFFF4F4F2), surfaceContainer = Color(0xFFEDEDEB), surfaceContainerHigh = Color(0xFFE7E7E5),
        surfaceContainerHighest = Color(0xFFE8E8ED),
        onSurface = Color(0xFF111114), onSurfaceVariant = Color(0xFF66666E),
        outline = Color(0xFFDCDCE2), outlineVariant = Color(0xFFDCDCE2),
        inverseSurface = Color(0xFF111114), inverseOnSurface = Color.White,
    )
    val assets = LocalContext.current.assets
    val type = remember(assets) {
        val family = FontFamily(
            Font("fonts/Inter-Regular.ttf", assets),
            Font("fonts/Inter-SemiBold.ttf", assets, FontWeight.SemiBold),
            Font("fonts/Inter-Bold.ttf", assets, FontWeight.Bold),
        )
        fun style(size: Int, height: Int, weight: FontWeight = FontWeight.Normal) =
            TextStyle(fontFamily = family, fontSize = size.sp, lineHeight = height.sp, fontWeight = weight)
        Typography(
            headlineMedium = style(24, 30, FontWeight.Bold),
            headlineSmall = style(23, 29, FontWeight.Bold),
            titleLarge = style(20, 26, FontWeight.SemiBold),
            titleMedium = style(16, 22, FontWeight.SemiBold),
            titleSmall = style(13, 18, FontWeight.SemiBold),
            bodyLarge = style(16, 23), bodyMedium = style(13, 20), bodySmall = style(12, 17),
            labelLarge = style(13, 17, FontWeight.SemiBold),
            labelMedium = style(12, 17), labelSmall = style(11, 16),
        )
    }
    MaterialTheme(colorScheme = colors, typography = type, content = content)
}
