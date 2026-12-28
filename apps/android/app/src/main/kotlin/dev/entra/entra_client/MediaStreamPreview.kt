package dev.entra.entra_client

import android.graphics.SurfaceTexture
import android.media.AudioAttributes
import android.media.MediaDataSource
import android.media.MediaPlayer
import android.os.Build
import android.view.Surface
import android.view.TextureView
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import java.io.IOException
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import okhttp3.Call

internal sealed interface RangeFetchResult {
    data class Partial(val bytes: ByteArray) : RangeFetchResult
    data class Full(val bytes: ByteArray) : RangeFetchResult
    data object EndOfStream : RangeFetchResult
    data class Failure(val status: Int?, val message: String) : RangeFetchResult
}

internal class RangeByteReader(
    val totalSize: Long,
    private val chunkSize: Int = 256 * 1024,
    private val maxCachedChunks: Int = 12,
    private val fetchRange: (start: Long, endInclusive: Long) -> RangeFetchResult,
    private val onClose: () -> Unit = {},
) {
    private val lock = Any()
    private val cache = object : LinkedHashMap<Long, ByteArray>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<Long, ByteArray>?): Boolean =
            size > maxCachedChunks
    }

    @Volatile
    private var closed = false

    fun readAt(position: Long, buffer: ByteArray, offset: Int, size: Int): Int {
        if (closed || totalSize <= 0L || position < 0L || position >= totalSize) return -1
        if (size <= 0) return 0
        val alignedStart = (position / chunkSize) * chunkSize
        val cached = synchronized(lock) {
            if (closed) return -1
            cache[alignedStart]
        }
        val chunk = cached ?: run {
            val endInclusive = minOf(totalSize - 1L, alignedStart + chunkSize - 1L)
            val fetched = when (val result = fetchRange(alignedStart, endInclusive)) {
                is RangeFetchResult.Partial -> result.bytes
                is RangeFetchResult.Full -> {
                    if (alignedStart >= result.bytes.size) return -1
                    val sliceEnd = minOf(result.bytes.size.toLong(), endInclusive + 1L).toInt()
                    result.bytes.copyOfRange(alignedStart.toInt(), sliceEnd)
                }
                RangeFetchResult.EndOfStream -> return -1
                is RangeFetchResult.Failure -> {
                    if (closed) return -1
                    throw IOException(result.message)
                }
            }
            if (closed) return -1
            if (fetched.isEmpty()) return -1
            synchronized(lock) {
                if (closed) return -1
                cache[alignedStart] = fetched
            }
            fetched
        }
        val innerOffset = (position - alignedStart).toInt()
        if (innerOffset < 0 || innerOffset >= chunk.size) return -1
        val toCopy = minOf(size, chunk.size - innerOffset, (totalSize - position).toInt())
        if (toCopy <= 0) return -1
        System.arraycopy(chunk, innerOffset, buffer, offset, toCopy)
        return toCopy
    }

    fun close() {
        closed = true
        onClose()
        synchronized(lock) { cache.clear() }
    }
}

private class OkHttpRangeMediaDataSource(
    private val connection: Connection,
    private val streamPath: String,
    private val totalSize: Long,
) : MediaDataSource() {
    private val activeCalls = mutableSetOf<Call>()

    @Volatile
    private var closed = false

    private val reader = RangeByteReader(
        totalSize = totalSize,
        fetchRange = { start, endInclusive -> fetchChunk(start, endInclusive) },
        onClose = { cancelAllCalls() },
    )

    private fun fetchChunk(start: Long, endInclusive: Long): RangeFetchResult {
        if (closed) return RangeFetchResult.EndOfStream
        val call = connection.openRangeCall(streamPath, start, endInclusive)
        synchronized(activeCalls) {
            if (closed) {
                call.cancel()
                return RangeFetchResult.EndOfStream
            }
            activeCalls.add(call)
        }
        return try {
            call.execute().use { response ->
                when (response.code) {
                    206 -> {
                        val bytes = response.body?.bytes() ?: ByteArray(0)
                        RangeFetchResult.Partial(bytes)
                    }
                    200 -> {
                        val bytes = response.body?.bytes() ?: ByteArray(0)
                        RangeFetchResult.Full(bytes)
                    }
                    416 -> RangeFetchResult.EndOfStream
                    else -> RangeFetchResult.Failure(response.code, "流式读取失败（${response.code}）")
                }
            }
        } catch (error: IOException) {
            if (closed || call.isCanceled()) RangeFetchResult.EndOfStream
            else RangeFetchResult.Failure(null, error.message ?: "网络连接中断")
        } finally {
            synchronized(activeCalls) { activeCalls.remove(call) }
        }
    }

    private fun cancelAllCalls() {
        val snapshot = synchronized(activeCalls) {
            val copy = activeCalls.toList()
            activeCalls.clear()
            copy
        }
        snapshot.forEach { runCatching { it.cancel() } }
    }

    override fun readAt(position: Long, buffer: ByteArray, offset: Int, size: Int): Int =
        reader.readAt(position, buffer, offset, size)

    override fun getSize(): Long = totalSize

    override fun close() {
        closed = true
        reader.close()
    }
}

internal fun formatMediaDuration(ms: Long): String {
    val totalSeconds = (ms.coerceAtLeast(0L)) / 1000L
    val hours = totalSeconds / 3600L
    val minutes = (totalSeconds % 3600L) / 60L
    val seconds = totalSeconds % 60L
    return if (hours > 0L) {
        String.format(Locale.ROOT, "%d:%02d:%02d", hours, minutes, seconds)
    } else {
        String.format(Locale.ROOT, "%02d:%02d", minutes, seconds)
    }
}

@Composable
internal fun MediaStreamPlayerBody(
    route: Connection,
    streamPath: String,
    temporaryStreamId: String?,
    name: String,
    mimeType: String,
    sizeBytes: Long?,
    isVideo: Boolean,
    dark: Boolean,
    mono: FontFamily,
    onOpenExternal: () -> Unit,
    onShare: () -> Unit,
    onSave: (() -> Unit)?,
) {
    val colors = MaterialTheme.colorScheme
    val lifecycleOwner = LocalLifecycleOwner.current
    var retryNonce by remember(route, streamPath) { mutableIntStateOf(0) }
    var probeState by remember(route, streamPath, retryNonce) { mutableStateOf<MediaProbeResult?>(null) }
    var errorMessage by remember(route, streamPath, retryNonce) { mutableStateOf<String?>(null) }
    var prepared by remember(route, streamPath, retryNonce) { mutableStateOf(false) }
    var playing by remember(route, streamPath, retryNonce) { mutableStateOf(false) }
    var buffering by remember(route, streamPath, retryNonce) { mutableStateOf(false) }
    var muted by remember(route, streamPath, retryNonce) { mutableStateOf(false) }
    var durationMs by remember(route, streamPath, retryNonce) { mutableLongStateOf(0L) }
    var positionMs by remember(route, streamPath, retryNonce) { mutableLongStateOf(0L) }
    var isSeeking by remember(route, streamPath, retryNonce) { mutableStateOf(false) }
    var dragPositionMs by remember(route, streamPath, retryNonce) { mutableFloatStateOf(0f) }
    var videoWidth by remember(route, streamPath, retryNonce) { mutableIntStateOf(0) }
    var videoHeight by remember(route, streamPath, retryNonce) { mutableIntStateOf(0) }

    val playerHolder = remember { arrayOfNulls<MediaPlayer>(1) }
    val surfaceHolder = remember { arrayOfNulls<Surface>(1) }
    val dataSourceHolder = remember { arrayOfNulls<OkHttpRangeMediaDataSource>(1) }
    val pendingSurface = remember { arrayOfNulls<SurfaceTexture>(1) }

    LaunchedEffect(route, streamPath, retryNonce) {
        errorMessage = null
        probeState = null
        prepared = false
        playing = false
        buffering = false
        durationMs = 0L
        positionMs = 0L
        try {
            val probe = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
                route.probePath(streamPath)
            }
            if (probe.totalSize <= 0L) {
                errorMessage = "媒体文件为空，无法播放。"
            } else {
                probeState = probe
            }
        } catch (error: CancellationException) {
            throw error
        } catch (error: ApiError) {
            errorMessage = when (error.status) {
                401 -> "登录凭据已失效，请重新连接工作区。"
                403 -> "无权读取此媒体文件。"
                404 -> "媒体文件不存在或临时流已过期。"
                416 -> "请求的媒体区间无效。"
                else -> error.message ?: "无法加载媒体流（${error.status}）"
            }
        } catch (error: Exception) {
            errorMessage = error.message ?: "无法连接媒体流"
        }
    }

    val probe = probeState
    DisposableEffect(route, streamPath, probe, retryNonce) {
        var released = false
        if (probe != null) {
            val source = OkHttpRangeMediaDataSource(route, streamPath, probe.totalSize)
            val player = MediaPlayer()
            dataSourceHolder[0] = source
            playerHolder[0] = player
            try {
                player.setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(if (isVideo) AudioAttributes.CONTENT_TYPE_MOVIE else AudioAttributes.CONTENT_TYPE_MUSIC)
                        .build(),
                )
                player.setDataSource(source)
                pendingSurface[0]?.let { texture ->
                    val s = Surface(texture)
                    surfaceHolder[0]?.release()
                    surfaceHolder[0] = s
                    player.setSurface(s)
                }
                player.setOnPreparedListener { mp ->
                    if (released) return@setOnPreparedListener
                    prepared = true
                    buffering = false
                    durationMs = mp.duration.coerceAtLeast(0).toLong()
                    if (muted) mp.setVolume(0f, 0f) else mp.setVolume(1f, 1f)
                }
                player.setOnVideoSizeChangedListener { _, w, h ->
                    if (!released) {
                        videoWidth = w
                        videoHeight = h
                    }
                }
                player.setOnInfoListener { _, what, _ ->
                    if (!released) {
                        when (what) {
                            MediaPlayer.MEDIA_INFO_BUFFERING_START -> buffering = true
                            MediaPlayer.MEDIA_INFO_BUFFERING_END -> buffering = false
                        }
                    }
                    false
                }
                player.setOnCompletionListener {
                    if (!released) {
                        playing = false
                        positionMs = durationMs
                    }
                }
                player.setOnErrorListener { _, what, extra ->
                    if (!released) {
                        playing = false
                        buffering = false
                        prepared = false
                        errorMessage = "当前设备无法解码或流式播放此媒体（code=$what/$extra），可尝试外部应用打开或保存后查看。"
                    }
                    true
                }
                buffering = true
                player.prepareAsync()
            } catch (error: Exception) {
                errorMessage = "初始化播放器失败：${error.message ?: "未知错误"}"
                runCatching { source.close() }
                runCatching { player.release() }
                dataSourceHolder[0] = null
                playerHolder[0] = null
            }
        }
        onDispose {
            released = true
            val ds = dataSourceHolder[0]
            val mp = playerHolder[0]
            val sf = surfaceHolder[0]
            dataSourceHolder[0] = null
            playerHolder[0] = null
            surfaceHolder[0] = null
            runCatching { ds?.close() }
            runCatching { mp?.stop() }
            runCatching { mp?.reset() }
            runCatching { mp?.release() }
            runCatching { sf?.release() }
        }
    }

    DisposableEffect(route, temporaryStreamId) {
        onDispose {
            if (!temporaryStreamId.isNullOrBlank()) {
                route.closeMessageFileStreamAsync(temporaryStreamId)
            }
        }
    }

    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_PAUSE) {
                val mp = playerHolder[0]
                if (mp != null) {
                    runCatching {
                        if (mp.isPlaying) {
                            mp.pause()
                            playing = false
                        }
                    }
                }
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    LaunchedEffect(prepared, playing, isSeeking) {
        while (prepared && playing && !isSeeking) {
            val mp = playerHolder[0] ?: break
            val cur = runCatching { mp.currentPosition.coerceAtLeast(0).toLong() }.getOrNull() ?: break
            positionMs = cur
            delay(250)
        }
    }

    fun seekToMs(targetMs: Long) {
        val mp = playerHolder[0] ?: return
        val clamped = targetMs.coerceIn(0L, durationMs.coerceAtLeast(0L))
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                mp.seekTo(clamped, MediaPlayer.SEEK_CLOSEST)
            } else {
                mp.seekTo(clamped.toInt())
            }
            positionMs = clamped
        }
    }

    fun togglePlay() {
        val mp = playerHolder[0] ?: return
        if (!prepared) return
        runCatching {
            if (mp.isPlaying) {
                mp.pause()
                playing = false
            } else {
                if (durationMs > 0L && positionMs >= durationMs - 200L) {
                    seekToMs(0L)
                }
                mp.start()
                playing = true
            }
        }
    }

    fun toggleMute() {
        val mp = playerHolder[0]
        val next = !muted
        muted = next
        if (mp != null) {
            val vol = if (next) 0f else 1f
            runCatching { mp.setVolume(vol, vol) }
        }
    }

    val effectiveSize = probe?.totalSize ?: sizeBytes
    val metaText = listOfNotNull(
        effectiveSize?.takeIf { it > 0L }?.let(::formatAttachmentSize),
        (probe?.mimeType ?: mimeType).substringBefore(';').takeIf(String::isNotBlank),
        if (probe?.supportsRanges == true) "Range 流式" else null,
    ).joinToString(" · ")

    Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Box(
            Modifier.fillMaxWidth().weight(1f),
            contentAlignment = Alignment.Center,
        ) {
            val error = errorMessage
            if (error != null) {
                Surface(
                    Modifier.fillMaxWidth().padding(horizontal = 4.dp),
                    shape = RoundedCornerShape(14.dp),
                    color = colors.errorContainer,
                    border = BorderStroke(1.dp, colors.error.copy(alpha = 0.45f)),
                ) {
                    Column(
                        Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text("无法播放媒体", style = MaterialTheme.typography.titleSmall, color = colors.onErrorContainer)
                        Text(error, style = MaterialTheme.typography.bodySmall, color = colors.onErrorContainer)
                        Row(
                            Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Button(onClick = onOpenExternal, colors = inverseButtonColors()) {
                                Text("外部应用打开")
                            }
                            OutlinedButton(onClick = { retryNonce++ }, colors = neutralOutlineColors()) {
                                Text("重试")
                            }
                        }
                    }
                }
            } else if (isVideo) {
                Box(
                    Modifier.fillMaxSize()
                        .clip(RoundedCornerShape(14.dp))
                        .background(Color(0xFF0B0B0C))
                        .clickable { togglePlay() },
                    contentAlignment = Alignment.Center,
                ) {
                    val ratio = if (videoWidth > 0 && videoHeight > 0) {
                        videoWidth.toFloat() / videoHeight.toFloat()
                    } else 16f / 9f
                    AndroidView(
                        factory = { ctx ->
                            TextureView(ctx).apply {
                                surfaceTextureListener = object : TextureView.SurfaceTextureListener {
                                    override fun onSurfaceTextureAvailable(texture: SurfaceTexture, width: Int, height: Int) {
                                        pendingSurface[0] = texture
                                        val s = Surface(texture)
                                        surfaceHolder[0]?.release()
                                        surfaceHolder[0] = s
                                        runCatching { playerHolder[0]?.setSurface(s) }
                                    }

                                    override fun onSurfaceTextureSizeChanged(texture: SurfaceTexture, width: Int, height: Int) = Unit

                                    override fun onSurfaceTextureDestroyed(texture: SurfaceTexture): Boolean {
                                        pendingSurface[0] = null
                                        runCatching { playerHolder[0]?.setSurface(null) }
                                        surfaceHolder[0]?.release()
                                        surfaceHolder[0] = null
                                        return true
                                    }

                                    override fun onSurfaceTextureUpdated(texture: SurfaceTexture) = Unit
                                }
                            }
                        },
                        modifier = Modifier.fillMaxWidth().aspectRatio(ratio.coerceIn(0.35f, 4f)),
                    )
                    if (!prepared || buffering) {
                        CircularProgressIndicator(Modifier.size(32.dp), color = Color.White, strokeWidth = 2.5.dp)
                    }
                }
            } else {
                Surface(
                    Modifier.fillMaxWidth().padding(horizontal = 8.dp),
                    shape = RoundedCornerShape(18.dp),
                    color = colors.surfaceContainer,
                    border = BorderStroke(1.dp, colors.outlineVariant),
                ) {
                    Column(
                        Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 36.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Box(
                            Modifier.size(72.dp)
                                .clip(CircleShape)
                                .background(colors.surfaceContainerHigh),
                            contentAlignment = Alignment.Center,
                        ) {
                            FileChipGlyph(
                                FileChipIconKind.AUDIO,
                                if (dark) Color(0xFF22D3EE) else Color(0xFF0891B2),
                                Modifier.size(34.dp),
                            )
                        }
                        Text(
                            name,
                            style = MaterialTheme.typography.titleMedium,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (metaText.isNotEmpty()) {
                            Text(
                                metaText,
                                style = MaterialTheme.typography.labelSmall.copy(fontFamily = mono, fontFeatureSettings = "tnum"),
                                color = colors.onSurfaceVariant,
                            )
                        }
                        if (!prepared || buffering) {
                            LinearProgressIndicator(Modifier.fillMaxWidth(0.6f))
                        }
                    }
                }
            }
        }

        if (errorMessage == null) {
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                val displayPos = if (isSeeking) dragPositionMs.toLong() else positionMs
                Slider(
                    value = if (durationMs > 0L) displayPos.toFloat().coerceIn(0f, durationMs.toFloat()) else 0f,
                    onValueChange = { next ->
                        isSeeking = true
                        dragPositionMs = next
                    },
                    onValueChangeFinished = {
                        val target = dragPositionMs.toLong()
                        isSeeking = false
                        seekToMs(target)
                    },
                    valueRange = 0f..durationMs.coerceAtLeast(1L).toFloat(),
                    enabled = prepared && durationMs > 0L,
                )
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    MonoLabel(formatMediaDuration(displayPos))
                    if (isVideo && metaText.isNotEmpty()) {
                        Text(
                            metaText,
                            style = MaterialTheme.typography.labelSmall.copy(fontFamily = mono, fontFeatureSettings = "tnum"),
                            color = colors.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    MonoLabel(formatMediaDuration(durationMs))
                }
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TextButton(
                        onClick = { seekToMs(positionMs - 10_000L) },
                        enabled = prepared,
                        colors = neutralTextColors(),
                    ) { Text("-10s") }
                    Button(
                        onClick = ::togglePlay,
                        enabled = prepared,
                        colors = inverseButtonColors(),
                        contentPadding = PaddingValues(horizontal = 24.dp, vertical = 10.dp),
                    ) {
                        Text(if (playing) "暂停" else "播放")
                    }
                    TextButton(
                        onClick = { seekToMs(positionMs + 10_000L) },
                        enabled = prepared,
                        colors = neutralTextColors(),
                    ) { Text("+10s") }
                    TextButton(
                        onClick = ::toggleMute,
                        enabled = prepared,
                        colors = neutralTextColors(),
                    ) { Text(if (muted) "取消静音" else "静音") }
                }
            }
        }

        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TextButton(onClick = onOpenExternal, colors = neutralTextColors()) { Text("外部应用打开") }
            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                TextButton(onClick = onShare, colors = neutralTextColors()) { Text("分享") }
                if (onSave != null) {
                    TextButton(onClick = onSave, colors = neutralTextColors()) { Text("保存文件") }
                }
            }
        }
    }
}
