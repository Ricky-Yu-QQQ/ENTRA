package dev.entra.entra_client

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONObject

internal data class WebReaderArticle(
    val url: String,
    val finalUrl: String,
    val title: String,
    val siteName: String?,
    val byline: String?,
    val markdown: String,
    val excerpt: String,
    val truncated: Boolean,
)

internal sealed class WebReaderState {
    data object Loading : WebReaderState()
    data class Ready(val article: WebReaderArticle) : WebReaderState()
    data class Failed(
        val status: Int?,
        val code: String?,
        val message: String,
        val targetUrl: String,
    ) : WebReaderState()
}

internal fun webReaderErrorTitle(code: String?, status: Int?): String = when (code) {
    "invalid_url" -> "链接格式无效"
    "blocked_address" -> "已拦截不安全地址"
    "response_too_large" -> "网页体积过大"
    "login_required" -> "需要登录后查看"
    "anti_bot_blocked" -> "站点触发反爬或人机验证"
    "unsupported_content_type" -> "不支持的内容类型"
    "unextractable_content" -> "未能提取正文内容"
    "too_many_requests" -> "请求过于频繁"
    "too_many_redirects" -> "网页重定向次数过多"
    "timeout" -> "网页加载超时"
    "fetch_failed" -> "网页获取失败"
    else -> if (status == 404) "守护进程暂不支持网页阅读模式" else "无法在阅读模式中打开"
}

internal fun formatWebReaderError(code: String?, serverMessage: String?, status: Int?): String {
    val cleanServer = serverMessage?.takeIf(String::isNotBlank)
    return when (code) {
        "invalid_url" -> "链接不是有效的 http/https 网页地址，请在外部浏览器中核对。"
        "blocked_address" -> "出于安全考虑，阅读模式拒绝访问内网、本地或受保护地址。"
        "response_too_large" -> "该网页内容超过阅读模式的大小限制，请直接在外部浏览器查看。"
        "login_required" -> "目标页面需要账号登录或会话验证，请点击下方按钮在外部浏览器打开。"
        "anti_bot_blocked" -> "目标站点拦截了自动抓取或触发了人机验证，请直接在外部浏览器打开。"
        "unsupported_content_type" -> "该链接返回的不是可阅读的 HTML 或纯文本页面。"
        "unextractable_content" -> "页面结构过于复杂或依赖前端脚本渲染，未能提取正文。"
        "too_many_requests" -> "阅读请求过于频繁，请稍后重试或直接在外部浏览器打开。"
        "too_many_redirects" -> "目标网页重定向次数过多，请在外部浏览器打开。"
        "timeout" -> "抓取目标网页超时，可重试或在外部浏览器打开。"
        "fetch_failed" -> cleanServer ?: "目标站点未能正常响应，请在外部浏览器打开。"
        else -> when (status) {
            404 -> "当前连接的守护进程缺少 /api/web-reader 接口，请更新后重试或直接在外部浏览器打开。"
            else -> cleanServer ?: "暂时无法提取该网页内容，请在外部浏览器打开。"
        }
    }
}

internal fun parseWebReaderResponse(status: Int, rawBody: String, requestedUrl: String): WebReaderState {
    val fallbackUrl = safeExternalHttpUrl(requestedUrl) ?: requestedUrl
    val parsed = runCatching { if (rawBody.isBlank()) null else JSONObject(rawBody) }.getOrNull()
    if (status == 200 && parsed != null) {
        val url = parsed.string("url")?.takeIf(String::isNotBlank) ?: fallbackUrl
        val finalUrl = parsed.string("finalUrl")?.takeIf(String::isNotBlank) ?: url
        val safeFinal = safeExternalHttpUrl(finalUrl) ?: safeExternalHttpUrl(url) ?: fallbackUrl
        val title = parsed.string("title")?.takeIf(String::isNotBlank)
            ?: safeFinal.toHttpUrlOrNull()?.host
            ?: "网页阅读"
        val siteName = parsed.string("siteName")?.takeIf(String::isNotBlank)
        val byline = parsed.string("byline")?.takeIf(String::isNotBlank)
        val markdown = parsed.text("markdown")
        val excerpt = parsed.text("excerpt")
        val truncated = parsed.optBoolean("truncated", false)
        return WebReaderState.Ready(
            WebReaderArticle(
                url = url,
                finalUrl = safeFinal,
                title = title,
                siteName = siteName,
                byline = byline,
                markdown = markdown,
                excerpt = excerpt,
                truncated = truncated,
            ),
        )
    }
    val code = parsed?.string("code")?.takeIf(String::isNotBlank)
    val serverMessage = parsed?.string("message") ?: parsed?.string("error")
    val finalUrl = parsed?.string("finalUrl")
    val targetUrl = finalUrl?.let(::safeExternalHttpUrl) ?: fallbackUrl
    return WebReaderState.Failed(
        status = status,
        code = code,
        message = formatWebReaderError(code, serverMessage, status),
        targetUrl = targetUrl,
    )
}

internal fun openExternalBrowser(context: Context, url: String): Boolean {
    val safe = safeExternalHttpUrl(url) ?: return false
    return try {
        context.startActivity(
            Intent(Intent.ACTION_VIEW, Uri.parse(safe)).addCategory(Intent.CATEGORY_BROWSABLE),
        )
        true
    } catch (_: ActivityNotFoundException) {
        false
    } catch (_: SecurityException) {
        false
    }
}

@Composable
internal fun WebReaderSheet(
    model: Workbench,
    initialUrl: String,
    onNotice: (String) -> Unit,
    close: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val dark = LocalDarkAppearance.current
    val mono = LocalEntraMono.current
    val context = LocalContext.current
    @Suppress("DEPRECATION") val clipboard = LocalClipboardManager.current

    val history = remember(initialUrl) { mutableStateListOf(initialUrl) }
    val currentUrl = history.lastOrNull() ?: initialUrl
    var attempt by remember(currentUrl) { mutableIntStateOf(0) }

    val state by produceState<WebReaderState>(
        initialValue = WebReaderState.Loading,
        model,
        currentUrl,
        attempt,
    ) {
        value = WebReaderState.Loading
        value = model.readWebPage(currentUrl)
    }

    val openCurrentExternally: (String) -> Unit = { target ->
        if (!openExternalBrowser(context, target)) {
            onNotice("无法在外部浏览器打开该链接")
        }
    }

    val displayUrl = when (val s = state) {
        is WebReaderState.Ready -> s.article.finalUrl
        is WebReaderState.Failed -> s.targetUrl
        WebReaderState.Loading -> currentUrl
    }
    val hostLabel = remember(displayUrl) {
        displayUrl.toHttpUrlOrNull()?.host?.ifBlank { displayUrl } ?: displayUrl
    }

    FullScreenPreviewContainer(
        title = (state as? WebReaderState.Ready)?.article?.siteName ?: hostLabel,
        subtitle = hostLabel,
        onBack = if (history.size > 1) ({ history.removeAt(history.lastIndex) }) else null,
        close = close,
        trailing = {
            TextButton(
                onClick = {
                    clipboard.setText(AnnotatedString(displayUrl))
                    onNotice("已复制链接")
                },
                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                colors = neutralTextColors(),
            ) { Text("复制", style = MaterialTheme.typography.labelSmall) }
            TextButton(
                onClick = { openCurrentExternally(displayUrl) },
                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                colors = neutralTextColors(),
            ) { Text("浏览器", style = MaterialTheme.typography.labelSmall) }
        },
    ) {
        BackHandler(enabled = history.size > 1) {
            history.removeAt(history.lastIndex)
        }
        when (val current = state) {
            WebReaderState.Loading -> {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Column(
                        Modifier.padding(24.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        CircularProgressIndicator(Modifier.size(28.dp), strokeWidth = 2.5.dp)
                        Text("正在提取网页正文…", style = MaterialTheme.typography.bodyMedium, color = colors.onSurfaceVariant)
                        Text(
                            hostLabel,
                            style = MaterialTheme.typography.labelSmall.copy(fontFamily = mono),
                            color = colors.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        OutlinedButton(
                            onClick = { openCurrentExternally(currentUrl) },
                            colors = neutralOutlineColors(),
                        ) { Text("在外部浏览器打开") }
                    }
                }
            }
            is WebReaderState.Failed -> {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Surface(
                        Modifier.fillMaxWidth().padding(horizontal = 8.dp),
                        shape = RoundedCornerShape(14.dp),
                        color = colors.errorContainer,
                        border = BorderStroke(1.dp, colors.error.copy(alpha = 0.45f)),
                    ) {
                        Column(
                            Modifier.padding(horizontal = 14.dp, vertical = 14.dp),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Text(
                                webReaderErrorTitle(current.code, current.status),
                                style = MaterialTheme.typography.titleSmall,
                                color = colors.onErrorContainer,
                            )
                            Text(
                                current.message,
                                style = MaterialTheme.typography.bodyMedium,
                                color = colors.onErrorContainer,
                            )
                            SelectionContainer {
                                Text(
                                    current.targetUrl,
                                    style = MaterialTheme.typography.labelSmall.copy(fontFamily = mono),
                                    color = colors.onErrorContainer.copy(alpha = 0.85f),
                                    maxLines = 3,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            Row(
                                Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Button(
                                    onClick = { openCurrentExternally(current.targetUrl) },
                                    colors = inverseButtonColors(),
                                ) {
                                    Text("在外部浏览器打开")
                                }
                                OutlinedButton(
                                    onClick = { attempt++ },
                                    colors = neutralOutlineColors(),
                                ) {
                                    Text("重试")
                                }
                            }
                        }
                    }
                }
            }
            is WebReaderState.Ready -> {
                val article = current.article
                val metaParts = listOfNotNull(article.siteName, article.byline)
                SelectionContainer(Modifier.fillMaxSize()) {
                    Column(
                        Modifier.fillMaxSize()
                            .verticalScroll(rememberScrollState())
                            .padding(horizontal = 6.dp, vertical = 6.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Text(
                            article.title,
                            style = MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.SemiBold),
                            color = markdownPalette(dark, onCanvas = true).strong,
                        )
                        if (metaParts.isNotEmpty()) {
                            Text(
                                metaParts.joinToString(" · "),
                                style = MaterialTheme.typography.labelMedium,
                                color = colors.onSurfaceVariant,
                            )
                        }
                        Surface(
                            shape = RoundedCornerShape(8.dp),
                            color = colors.surfaceContainerLow,
                            border = BorderStroke(1.dp, colors.outlineVariant),
                        ) {
                            Text(
                                article.finalUrl,
                                Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 6.dp),
                                style = MaterialTheme.typography.labelSmall.copy(fontFamily = mono),
                                color = colors.onSurfaceVariant,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        if (article.truncated) {
                            Surface(
                                Modifier.fillMaxWidth(),
                                shape = RoundedCornerShape(12.dp),
                                color = if (dark) Color(0xFF33260F) else Color(0xFFFFF5E0),
                                border = BorderStroke(1.dp, colors.tertiary.copy(alpha = 0.45f)),
                            ) {
                                Row(
                                    Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Text(
                                        "正文内容较长，已截断显示。",
                                        Modifier.weight(1f),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = colors.tertiary,
                                    )
                                    TextButton(
                                        onClick = { openCurrentExternally(article.finalUrl) },
                                        contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                                        colors = neutralTextColors(),
                                    ) {
                                        Text("外部浏览器", style = MaterialTheme.typography.labelSmall)
                                    }
                                }
                            }
                        }
                        HorizontalDivider(color = colors.outlineVariant)
                        if (article.markdown.isNotBlank()) {
                            MessageText(
                                text = article.markdown,
                                onCanvas = true,
                                onWebLink = { nextUrl ->
                                    if (safeExternalHttpUrl(nextUrl) != null && nextUrl != currentUrl) {
                                        history.add(nextUrl)
                                    }
                                },
                            )
                        } else if (article.excerpt.isNotBlank()) {
                            Text(article.excerpt, style = MaterialTheme.typography.bodyMedium)
                        }
                        Spacer(Modifier.height(16.dp))
                    }
                }
            }
        }
    }
}
