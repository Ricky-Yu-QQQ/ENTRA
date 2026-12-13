package dev.entra.entra_client

import android.annotation.SuppressLint
import android.graphics.BitmapFactory
import android.webkit.RenderProcessGoneDetail
import android.util.Base64
import android.util.LruCache
import android.view.View
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.core.net.toUri
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.resume
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject

private val portraitIds = AtomicLong()
private val LocalPortraits = staticCompositionLocalOf<PortraitEngine?> { null }

// Share a single GL context across Compose screens and dialogs. Only the bundled
// renderer is executable. No Android JS interface, external URLs or file access.
private class PortraitEngine {
    var view by mutableStateOf<WebView?>(null)
    var ready by mutableStateOf(false)
    var resumed by mutableStateOf(false)
    val stills = LruCache<String, ImageBitmap>(48)
    private val lock = Mutex()

    @SuppressLint("SetJavaScriptEnabled")
    fun attach(parent: FrameLayout) {
        val web = runCatching { WebView(parent.context) }.getOrNull() ?: return
        web.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        web.isFocusable = false
        web.settings.apply {
            allowContentAccess = false
            allowFileAccess = false
            blockNetworkLoads = true
            javaScriptEnabled = true
        }
        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
            override fun onRenderProcessGone(page: WebView, detail: RenderProcessGoneDetail): Boolean {
                release(parent)
                return true
            }
            override fun onPageFinished(page: WebView, url: String) {
                if (page === view && url.toUri().host == "avatar.invalid") ready = true
            }
        }
        view = web
        parent.addView(web)
    }

    fun release(parent: FrameLayout) {
        ready = false
        parent.removeAllViews()
        view?.destroy()
        view = null
        stills.evictAll()
    }

    suspend fun draw(script: String): ImageBitmap? {
        val result = lock.withLock {
            val web = view ?: return null
            if (!ready || !resumed) return null
            withTimeoutOrNull(4_000) {
                suspendCancellableCoroutine<String?> { task ->
                    web.evaluateJavascript(script) { value -> task.resume(value) }
                }
            }
        } ?: return null
        if (!result.startsWith("\"iVBOR")) return null
        return withContext(Dispatchers.Default) {
            val bytes = Base64.decode(result.substring(1, result.length - 1), Base64.DEFAULT)
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
        }
    }
}

@Composable
internal fun PortraitHost(resumed: Boolean, content: @Composable () -> Unit) {
    val engine = remember { PortraitEngine() }
    val web = engine.view
    LaunchedEffect(web) {
        if (web != null) {
            val html = withContext(Dispatchers.IO) {
                web.context.assets.open("avatars.html").bufferedReader().use { it.readText() }
            }
            web.loadDataWithBaseURL("https://avatar.invalid/", html, "text/html", "utf-8", null)
        }
    }
    LaunchedEffect(web, resumed) {
        engine.resumed = resumed
        if (resumed) web?.onResume() else web?.onPause()
    }
    Box {
        AndroidView(factory = { FrameLayout(it).also(engine::attach) }, modifier = Modifier.size(1.dp),
            onRelease = engine::release, update = {})
        CompositionLocalProvider(LocalPortraits provides engine, content = content)
    }
}

@Composable
internal fun portraitFrame(look: BotLook, color: String, size: Int, state: String, animate: Boolean, botId: String?,
                           lightEyes: Boolean): ImageBitmap? {
    val engine = LocalPortraits.current ?: return null
    val key = remember(look, color, size, lightEyes) { "$color/$size/$lightEyes/${look.design()}" }
    var image by remember(key) { mutableStateOf(engine.stills.get("$key/$state")) }
    val scale = rememberCoroutineScope().coroutineContext[MotionDurationScale]?.scaleFactor ?: 1f
    val canAnimate = animate && scale > 0f
    // Editor previews have no bot ID and can demonstrate tricks even at rest.
    val moving = canAnimate && (botId == null || (state != "idle" && state != "sleep"))
    val blink = canAnimate && !moving && state == "idle" && look.glasses != "shades"
    val instance = remember(key, botId) {
        if (botId == null) portraitIds.incrementAndGet().toString() else "bot/$botId/$key"
    }
    val enabled = engine.ready && engine.resumed
    LaunchedEffect(enabled, instance, state, moving, blink) {
        if (!enabled) return@LaunchedEffect
        fun script(pose: String): String {
            val request = json("design" to look.design(), "color" to color, "size" to size,
                "lightEyes" to lightEyes, "state" to pose, "animate" to moving, "key" to if (moving) instance else key)
            return "window.renderAvatar(JSON.parse(${JSONObject.quote(request.toString())}))"
        }
        if (!moving) {
            suspend fun still(pose: String): ImageBitmap? {
                val cacheKey = "$key/$pose"
                return engine.stills.get(cacheKey) ?: engine.draw(script(pose))?.also { engine.stills.put(cacheKey, it) }
            }
            val rest = still(state) ?: return@LaunchedEffect
            image = rest
            // No PNG encoding, bridge traffic or decoding between blinks.
            if (blink) {
                delay(4_630L)
                val closed = still("blink") ?: return@LaunchedEffect
                while (isActive) {
                    image = closed
                    delay(135L)
                    image = rest
                    delay(4_495L)
                }
            }
            return@LaunchedEffect
        }
        val draw = script(state)
        do {
            image = engine.draw(draw) ?: break
            delay(if (size > 128) 45L else 65L)
        } while (isActive)
    }
    return image
}
