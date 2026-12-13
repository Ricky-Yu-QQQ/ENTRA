package dev.entra.entra_client

import android.annotation.SuppressLint
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Modifier
import androidx.compose.ui.viewinterop.AndroidView
import kotlinx.coroutines.delay

// Only the APK's launch page runs here. The title signals completion without a JavaScript bridge.
@SuppressLint("SetJavaScriptEnabled")
@Composable
internal fun LaunchAnimation(finish: () -> Unit) {
    BackHandler(onBack = finish)
    LaunchedEffect(Unit) {
        delay(5_000)
        finish()
    }
    AndroidView(
        modifier = Modifier.fillMaxSize(),
        factory = { context ->
            val host = FrameLayout(context)
            host.setBackgroundColor(0xff0b0b0c.toInt())
            runCatching {
                val html = context.assets.open("launch.html").bufferedReader().use { it.readText() }
                val web = WebView(context)
                host.addView(web)
                web.setBackgroundColor(0xff0b0b0c.toInt())
                web.settings.apply {
                    allowContentAccess = false
                    allowFileAccess = false
                    blockNetworkLoads = true
                    javaScriptEnabled = true
                }
                web.webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
                    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                        host.removeView(view)
                        view.destroy()
                        finish()
                        return true
                    }
                }
                web.webChromeClient = object : WebChromeClient() {
                    override fun onReceivedTitle(view: WebView, title: String?) {
                        if (title == "entra-finished") finish()
                    }
                }
                web.loadDataWithBaseURL("https://launch.invalid/", html, "text/html", "utf-8", null)
            }.onFailure { host.post { finish() } }
            host
        },
        onRelease = { host ->
            val web = host.getChildAt(0) as? WebView
            host.removeAllViews()
            web?.destroy()
        },
        update = {},
    )
}
