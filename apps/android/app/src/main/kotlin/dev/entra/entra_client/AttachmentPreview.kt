package dev.entra.entra_client

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.VectorConverter
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.FileProvider
import kotlin.math.abs
import kotlin.math.ceil
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import org.json.JSONObject

internal sealed interface PreviewTarget {
    data class ImageGallery(val files: List<JSONObject>, val initialIndex: Int) : PreviewTarget
    data class Artifact(val file: JSONObject) : PreviewTarget
    data class MessageFile(val messageId: String, val link: ParsedFileLink) : PreviewTarget
    data class WebPage(val url: String) : PreviewTarget
}

internal sealed class ArtifactPreviewState {
    data object Loading : ArtifactPreviewState()
    class Ready(
        val artifactId: String,
        val name: String,
        val mimeType: String,
        val bytes: ByteArray?,
        val textContent: String?,
        val image: ImageBitmap?,
        val sizeBytes: Long?,
    ) : ArtifactPreviewState()

    data class MediaStream(
        val route: Connection,
        val streamPath: String,
        val name: String,
        val mimeType: String,
        val sizeBytes: Long?,
        val artifactId: String,
    ) : ArtifactPreviewState()

    data class Binary(
        val artifactId: String,
        val name: String,
        val mimeType: String,
        val sizeBytes: Long?,
    ) : ArtifactPreviewState()

    data class Failed(val status: Int?, val reason: String) : ArtifactPreviewState()
}

internal data class ImagePanBounds(val maxX: Float, val maxY: Float)

internal fun computeImagePanBounds(
    viewportWidth: Float,
    viewportHeight: Float,
    imageWidth: Float,
    imageHeight: Float,
    zoom: Float,
    rotationQuarterTurns: Int,
): ImagePanBounds {
    if (viewportWidth <= 0f || viewportHeight <= 0f || imageWidth <= 0f || imageHeight <= 0f || zoom <= 1f) {
        return ImagePanBounds(0f, 0f)
    }
    val rotated = (abs(rotationQuarterTurns) % 2) == 1
    val effW = if (rotated) imageHeight else imageWidth
    val effH = if (rotated) imageWidth else imageHeight
    val fit = minOf(viewportWidth / effW, viewportHeight / effH)
    val maxX = ((effW * fit * zoom) - viewportWidth).coerceAtLeast(0f) / 2f
    val maxY = ((effH * fit * zoom) - viewportHeight).coerceAtLeast(0f) / 2f
    return ImagePanBounds(maxX, maxY)
}

internal fun Modifier.drawCheckerboard(dark: Boolean, tileSize: Dp = 12.dp): Modifier = drawBehind {
    val lightTile = if (dark) Color(0xFF232329) else Color(0xFFF0F0F3)
    val darkTile = if (dark) Color(0xFF1A1A1E) else Color(0xFFE4E4E9)
    drawRect(darkTile)
    val tilePx = tileSize.toPx().coerceAtLeast(2f)
    val cols = ceil(size.width / tilePx).toInt()
    val rows = ceil(size.height / tilePx).toInt()
    for (r in 0 until rows) {
        for (c in 0 until cols) {
            if ((r + c) % 2 == 0) {
                drawRect(
                    color = lightTile,
                    topLeft = Offset(c * tilePx, r * tilePx),
                    size = Size(tilePx, tilePx),
                )
            }
        }
    }
}

internal fun JSONObject.previewImage() = text("mimeType").substringBefore(';').lowercase() in previewImageMimes

internal fun decodeAttachment(bytes: ByteArray, maxSide: Int): ImageBitmap? {
    val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
    if (options.outWidth <= 0 || options.outHeight <= 0) return null
    options.inJustDecodeBounds = false
    options.inSampleSize = 1
    while (maxOf(options.outWidth, options.outHeight) / options.inSampleSize > maxSide) options.inSampleSize *= 2
    return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)?.asImageBitmap()
}

private val thumbnails = Semaphore(3)

@Composable
internal fun FullScreenPreviewContainer(
    title: String,
    subtitle: String? = null,
    leading: @Composable (() -> Unit)? = null,
    onBack: (() -> Unit)? = null,
    close: () -> Unit,
    trailing: @Composable (RowScope.() -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val dismissThresholdPx = with(LocalDensity.current) { 96.dp.toPx() }
    var dragOffsetY by remember { mutableFloatStateOf(0f) }

    Dialog(
        onDismissRequest = close,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        OverlaySystemBars()
        Surface(
            Modifier.fillMaxSize().graphicsLayer { translationY = dragOffsetY.coerceAtLeast(0f) },
            color = colors.surface,
            contentColor = colors.onSurface,
        ) {
            Column(Modifier.fillMaxSize().safeDrawingPadding().padding(horizontal = 12.dp, vertical = 6.dp)) {
                Column(
                    Modifier.fillMaxWidth()
                        .pointerInput(close, dismissThresholdPx) {
                            detectVerticalDragGestures(
                                onDragEnd = {
                                    if (dragOffsetY > dismissThresholdPx) {
                                        dragOffsetY = 0f
                                        close()
                                    } else {
                                        dragOffsetY = 0f
                                    }
                                },
                                onDragCancel = { dragOffsetY = 0f },
                                onVerticalDrag = { _, dragAmount ->
                                    val next = dragOffsetY + dragAmount
                                    dragOffsetY = next.coerceAtLeast(0f)
                                },
                            )
                        },
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Box(
                        Modifier.padding(top = 2.dp, bottom = 8.dp)
                            .width(36.dp)
                            .height(4.dp)
                            .clip(CircleShape)
                            .background(colors.outline),
                    )
                    Row(
                        Modifier.fillMaxWidth().heightIn(min = 44.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        HeaderButton(
                            label = if (onBack != null) "返回" else "关闭",
                            icon = if (onBack != null) R.drawable.kubai_arrow_left else R.drawable.kubai_x,
                            onClick = onBack ?: close,
                        )
                        leading?.invoke()
                        Column(Modifier.weight(1f)) {
                            Text(
                                title,
                                style = MaterialTheme.typography.titleMedium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            if (!subtitle.isNullOrBlank()) {
                                Text(
                                    subtitle,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = colors.onSurfaceVariant,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                        if (trailing != null) {
                            trailing()
                        } else if (onBack != null) {
                            HeaderButton("关闭", R.drawable.kubai_x, close)
                        }
                    }
                }
                Spacer(Modifier.height(8.dp))
                Column(Modifier.fillMaxWidth().weight(1f), content = content)
            }
        }
    }
}

@Composable
internal fun ZoomableViewport(
    contentKey: Any,
    contentWidth: Float,
    contentHeight: Float,
    dark: Boolean,
    quarterTurns: Int = 0,
    resetSignal: Int = 0,
    onZoomChanged: (Float) -> Unit = {},
    modifier: Modifier = Modifier,
    content: @Composable BoxScope.() -> Unit,
) {
    val scope = rememberCoroutineScope()
    val zoom = remember(contentKey) { Animatable(1f) }
    val offset = remember(contentKey) { Animatable(Offset.Zero, Offset.VectorConverter) }
    val animatedRotation by animateFloatAsState(
        targetValue = quarterTurns * 90f,
        animationSpec = tween(durationMillis = 180),
        label = "preview_rotation",
    )

    LaunchedEffect(zoom.value) {
        onZoomChanged(zoom.value)
    }
    LaunchedEffect(resetSignal) {
        if (resetSignal > 0) {
            launch { zoom.animateTo(1f, tween(180)) }
            launch { offset.animateTo(Offset.Zero, tween(180)) }
        }
    }

    BoxWithConstraints(
        modifier.clip(RoundedCornerShape(12.dp)).drawCheckerboard(dark).clipToBounds(),
        contentAlignment = Alignment.Center,
    ) {
        val vpW = constraints.maxWidth.toFloat()
        val vpH = constraints.maxHeight.toFloat()

        LaunchedEffect(quarterTurns, vpW, vpH) {
            val bounds = computeImagePanBounds(vpW, vpH, contentWidth, contentHeight, zoom.value, quarterTurns)
            offset.snapTo(Offset(offset.value.x.coerceIn(-bounds.maxX, bounds.maxX), offset.value.y.coerceIn(-bounds.maxY, bounds.maxY)))
        }

        Box(
            Modifier.fillMaxSize()
                .pointerInput(contentKey, vpW, vpH, contentWidth, contentHeight, quarterTurns) {
                    detectTapGestures(
                        onDoubleTap = { tap ->
                            scope.launch {
                                if (zoom.value > 1.05f) {
                                    launch { zoom.animateTo(1f, tween(180)) }
                                    launch { offset.animateTo(Offset.Zero, tween(180)) }
                                } else {
                                    val targetZoom = 2.5f
                                    val bounds = computeImagePanBounds(vpW, vpH, contentWidth, contentHeight, targetZoom, quarterTurns)
                                    val focusX = (vpW / 2f - tap.x) * (targetZoom - 1f) * 0.5f
                                    val focusY = (vpH / 2f - tap.y) * (targetZoom - 1f) * 0.5f
                                    val targetOffset = Offset(
                                        focusX.coerceIn(-bounds.maxX, bounds.maxX),
                                        focusY.coerceIn(-bounds.maxY, bounds.maxY),
                                    )
                                    launch { zoom.animateTo(targetZoom, tween(180)) }
                                    launch { offset.animateTo(targetOffset, tween(180)) }
                                }
                            }
                        },
                    )
                }
                .pointerInput(contentKey, vpW, vpH, contentWidth, contentHeight, quarterTurns) {
                    awaitEachGesture {
                        awaitFirstDown(requireUnconsumed = false)
                        do {
                            val event = awaitPointerEvent()
                            val pressed = event.changes.filter { it.pressed }
                            if (pressed.size >= 2) {
                                val zoomChange = event.calculateZoom()
                                val panChange = event.calculatePan()
                                val nextZoom = (zoom.value * zoomChange).coerceIn(1f, 8f)
                                val bounds = computeImagePanBounds(vpW, vpH, contentWidth, contentHeight, nextZoom, quarterTurns)
                                val nextOffset = if (nextZoom <= 1.01f) {
                                    Offset.Zero
                                } else {
                                    Offset(
                                        (offset.value.x + panChange.x).coerceIn(-bounds.maxX, bounds.maxX),
                                        (offset.value.y + panChange.y).coerceIn(-bounds.maxY, bounds.maxY),
                                    )
                                }
                                scope.launch {
                                    zoom.snapTo(nextZoom)
                                    offset.snapTo(nextOffset)
                                }
                                event.changes.forEach { it.consume() }
                            } else if (pressed.size == 1 && zoom.value > 1.01f) {
                                val panChange = event.calculatePan()
                                if (panChange != Offset.Zero) {
                                    val bounds = computeImagePanBounds(vpW, vpH, contentWidth, contentHeight, zoom.value, quarterTurns)
                                    val nextOffset = Offset(
                                        (offset.value.x + panChange.x).coerceIn(-bounds.maxX, bounds.maxX),
                                        (offset.value.y + panChange.y).coerceIn(-bounds.maxY, bounds.maxY),
                                    )
                                    scope.launch { offset.snapTo(nextOffset) }
                                    event.changes.forEach { it.consume() }
                                }
                            }
                        } while (event.changes.any { it.pressed })
                    }
                }
                .graphicsLayer {
                    scaleX = zoom.value
                    scaleY = zoom.value
                    translationX = offset.value.x
                    translationY = offset.value.y
                    rotationZ = animatedRotation
                },
            contentAlignment = Alignment.Center,
            content = content,
        )
    }
}

@Composable
internal fun MessageAttachments(
    model: Workbench,
    files: List<JSONObject>,
    openImage: (List<JSONObject>, Int) -> Unit,
    openFile: (JSONObject) -> Unit,
) {
    if (files.isEmpty()) return
    val images = files.filter { it.previewImage() }
    val others = files.filterNot { it.previewImage() }
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        when (images.size) {
            0 -> Unit
            1 -> MessageAttachment(model, images.first(), { openImage(images, 0) })
            else -> Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                for (row in images.chunked(2).withIndex()) {
                    val baseIndex = row.index * 2
                    Row(Modifier.widthIn(max = 320.dp).fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        for ((offset, img) in row.value.withIndex()) {
                            AttachmentGridTile(model, img, Modifier.weight(1f)) {
                                openImage(images, baseIndex + offset)
                            }
                        }
                        if (row.value.size == 1) Spacer(Modifier.weight(1f))
                    }
                }
            }
        }
        for (file in others) {
            FileAttachmentTile(file) { openFile(file) }
        }
    }
}

@Composable
private fun AttachmentGridTile(model: Workbench, file: JSONObject, modifier: Modifier = Modifier, open: () -> Unit) {
    val name = file.string("displayName") ?: file.text("name")
    val id = file.text("id")
    var visible by remember(id) { mutableStateOf(false) }
    val preview by produceState<ImageBitmap?>(null, model, id, visible, model.connected) {
        value = null
        if (visible && model.connected) try {
            value = thumbnails.withPermit { model.readImagePreview(id, 480) }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
        }
    }
    val colors = MaterialTheme.colorScheme
    Box(
        modifier.height(112.dp).clip(RoundedCornerShape(10.dp))
            .background(colors.surfaceContainerHigh)
            .onGloballyPositioned { visible = !it.boundsInWindow().isEmpty }
            .clickable(role = Role.Button, onClick = open),
        contentAlignment = Alignment.Center,
    ) {
        val bitmap = preview
        if (bitmap != null) {
            Image(bitmap, name, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
        } else {
            Column(
                Modifier.padding(8.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                MobileIcon(R.drawable.kubai_grid, 18.dp, colors.onSurfaceVariant)
                Text(
                    name,
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.onSurfaceVariant,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
private fun FileAttachmentTile(file: JSONObject, open: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val dark = LocalDarkAppearance.current
    val name = file.string("displayName") ?: file.text("name").ifBlank { "附件" }
    val size = (file.opt("sizeBytes") as? Number)?.toLong() ?: (file.opt("size") as? Number)?.toLong()
    val mime = file.string("mimeType")?.substringBefore(';')?.takeIf(String::isNotBlank)
    val chipStyle = remember(name) { classifyFileChip(name) }
    val kind = remember(name, mime) { classifyPreviewKind(name, mime) }
    val actionHint = when (kind) {
        PreviewKind.AUDIO, PreviewKind.VIDEO -> "流式播放"
        PreviewKind.BINARY -> "预览/下载"
        else -> "预览"
    }
    val meta = listOfNotNull(size?.takeIf { it > 0 }?.let(::formatAttachmentSize), mime, actionHint).joinToString(" · ")
    Surface(
        onClick = open,
        modifier = Modifier.widthIn(min = 180.dp, max = 300.dp),
        shape = RoundedCornerShape(12.dp),
        color = colors.surfaceContainer,
        border = BorderStroke(1.dp, colors.outlineVariant),
    ) {
        Row(
            Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Box(
                Modifier.size(34.dp).clip(RoundedCornerShape(8.dp)).background(colors.surfaceContainerHigh),
                contentAlignment = Alignment.Center,
            ) {
                FileChipGlyph(chipStyle.iconKind, chipStyle.color(dark), Modifier.size(18.dp))
            }
            Column(Modifier.weight(1f)) {
                Text(
                    name,
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.onSurface,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                if (meta.isNotEmpty()) {
                    Text(
                        meta,
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            MobileIcon(R.drawable.kubai_chevron_right, 16.dp, colors.onSurfaceVariant)
        }
    }
}

@Composable
internal fun MessageAttachment(model: Workbench, file: JSONObject, open: (JSONObject) -> Unit, compact: Boolean = false) {
    val name = file.string("displayName") ?: file.text("name")
    if (!file.previewImage()) {
        if (compact) TextButton({ open(file) }, colors = neutralTextColors()) { Text(name) }
        else FileAttachmentTile(file) { open(file) }
        return
    }
    val id = file.text("id")
    var visible by remember(id) { mutableStateOf(false) }
    val preview by produceState<ImageBitmap?>(null, model, id, visible, model.connected) {
        value = null
        if (visible && model.connected) try {
            value = thumbnails.withPermit { model.readImagePreview(id, if (compact) 192 else 640) }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
        }
    }
    Row(
        Modifier.onGloballyPositioned { visible = !it.boundsInWindow().isEmpty }
            .clickable { open(file) }
            .padding(if (compact) 12.dp else 4.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        preview?.let { bitmap ->
            Image(
                bitmap,
                name,
                (if (compact) Modifier.size(44.dp) else Modifier.sizeIn(maxWidth = 220.dp, maxHeight = 180.dp))
                    .clip(RoundedCornerShape(10.dp)),
                contentScale = if (compact) ContentScale.Crop else ContentScale.Fit,
            )
        }
        if (compact || preview == null) Column(Modifier.weight(1f)) {
            Text(name, maxLines = 2, overflow = TextOverflow.Ellipsis)
            file.string("conversationTitle")?.let {
                Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

@Composable
internal fun AttachmentViewer(
    model: Workbench,
    files: List<JSONObject>,
    initialIndex: Int,
    save: (JSONObject) -> Unit,
    onOpenExternal: (JSONObject) -> Unit = {},
    onShare: (JSONObject) -> Unit = {},
    close: () -> Unit,
) {
    if (files.isEmpty()) return
    val dark = LocalDarkAppearance.current
    val scope = rememberCoroutineScope()
    val safeInitial = initialIndex.coerceIn(0, files.lastIndex)
    val pagerState = rememberPagerState(initialPage = safeInitial) { files.size }
    val rotations = remember(files) { mutableStateMapOf<Int, Int>() }
    val pageZooms = remember(files) { mutableStateMapOf<Int, Float>() }
    var resetCounter by remember(files) { mutableIntStateOf(0) }

    val currentIndex = pagerState.currentPage.coerceIn(0, files.lastIndex)
    val currentFile = files[currentIndex]
    val currentName = currentFile.string("displayName") ?: currentFile.text("name")
    val currentZoom = pageZooms[currentIndex] ?: 1f
    val currentTurns = rotations[currentIndex] ?: 0

    FullScreenPreviewContainer(
        title = currentName,
        subtitle = if (files.size > 1) "${currentIndex + 1} / ${files.size}" else null,
        close = close,
        trailing = {
            TextButton(
                onClick = { onShare(currentFile) },
                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                colors = neutralTextColors(),
            ) { Text("分享", style = MaterialTheme.typography.labelSmall) }
        },
    ) {
        HorizontalPager(
            state = pagerState,
            userScrollEnabled = currentZoom <= 1.01f,
            modifier = Modifier.fillMaxWidth().weight(1f),
            pageSpacing = 12.dp,
        ) { page ->
            val file = files[page]
            val id = file.text("id")
            val name = file.string("displayName") ?: file.text("name")
            var loading by remember(id) { mutableStateOf(true) }
            val image by produceState<ImageBitmap?>(null, model, id, model.connected) {
                loading = true
                try {
                    value = model.readImagePreview(id, 3072)
                } catch (e: Exception) {
                    if (e is CancellationException) throw e
                    value = null
                } finally {
                    loading = false
                }
            }
            val bitmap = image
            val turns = rotations[page] ?: 0
            if (bitmap != null) {
                ZoomableViewport(
                    contentKey = id,
                    contentWidth = bitmap.width.toFloat(),
                    contentHeight = bitmap.height.toFloat(),
                    dark = dark,
                    quarterTurns = turns,
                    resetSignal = if (page == currentIndex) resetCounter else 0,
                    onZoomChanged = { z -> pageZooms[page] = z },
                    modifier = Modifier.fillMaxSize(),
                ) {
                    Image(
                        bitmap = bitmap,
                        contentDescription = name,
                        modifier = Modifier.fillMaxSize(),
                        contentScale = ContentScale.Fit,
                    )
                }
            } else {
                Box(
                    Modifier.fillMaxSize().clip(RoundedCornerShape(12.dp)).drawCheckerboard(dark),
                    contentAlignment = Alignment.Center,
                ) {
                    if (loading) {
                        CircularProgressIndicator(Modifier.size(28.dp), strokeWidth = 2.5.dp)
                    } else {
                        Text(
                            "无法预览图片，可保存或外部打开查看",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            textAlign = TextAlign.Center,
                        )
                    }
                }
            }
        }
        Spacer(Modifier.height(8.dp))
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(2.dp), verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = { rotations[currentIndex] = currentTurns - 1 }) {
                    Box(Modifier.graphicsLayer { scaleX = -1f }) {
                        MobileIcon(R.drawable.kubai_rotate_cw, 18.dp, MaterialTheme.colorScheme.onSurface, "逆时针旋转 90°")
                    }
                }
                IconButton(onClick = { rotations[currentIndex] = currentTurns + 1 }) {
                    MobileIcon(R.drawable.kubai_rotate_cw, 18.dp, MaterialTheme.colorScheme.onSurface, "顺时针旋转 90°")
                }
                TextButton(
                    onClick = {
                        rotations[currentIndex] = 0
                        resetCounter++
                    },
                    enabled = currentZoom > 1.01f || currentTurns % 4 != 0,
                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                    colors = neutralTextColors(),
                ) { Text("适应", style = MaterialTheme.typography.labelSmall) }
            }
            if (files.size > 1) {
                Row(horizontalArrangement = Arrangement.spacedBy(2.dp), verticalAlignment = Alignment.CenterVertically) {
                    TextButton(
                        onClick = { scope.launch { pagerState.animateScrollToPage((currentIndex - 1).coerceAtLeast(0)) } },
                        enabled = currentIndex > 0,
                        contentPadding = PaddingValues(horizontal = 6.dp, vertical = 2.dp),
                        colors = neutralTextColors(),
                    ) { Text("上一张", style = MaterialTheme.typography.labelSmall) }
                    TextButton(
                        onClick = { scope.launch { pagerState.animateScrollToPage((currentIndex + 1).coerceAtMost(files.lastIndex)) } },
                        enabled = currentIndex < files.lastIndex,
                        contentPadding = PaddingValues(horizontal = 6.dp, vertical = 2.dp),
                        colors = neutralTextColors(),
                    ) { Text("下一张", style = MaterialTheme.typography.labelSmall) }
                }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(2.dp), verticalAlignment = Alignment.CenterVertically) {
                TextButton(
                    onClick = { onOpenExternal(currentFile) },
                    contentPadding = PaddingValues(horizontal = 6.dp, vertical = 2.dp),
                    colors = neutralTextColors(),
                ) { Text("打开", style = MaterialTheme.typography.labelSmall) }
                TextButton(
                    onClick = { save(currentFile) },
                    contentPadding = PaddingValues(horizontal = 6.dp, vertical = 2.dp),
                    colors = neutralTextColors(),
                ) { Text("保存", style = MaterialTheme.typography.labelSmall) }
            }
        }
    }
}

@Composable
internal fun FullScreenArtifactPreview(
    model: Workbench,
    file: JSONObject,
    saveArtifact: (JSONObject) -> Unit,
    onOpenExternal: (fileName: String, mimeType: String, artifactId: String?, route: Connection?, streamPath: String?, inlineBytes: ByteArray?) -> Unit,
    onShare: (fileName: String, mimeType: String, artifactId: String?, route: Connection?, streamPath: String?, inlineBytes: ByteArray?) -> Unit,
    onOpenWebLink: (String) -> Unit,
    onNotice: (String) -> Unit,
    close: () -> Unit,
) {
    val colors = MaterialTheme.colorScheme
    val dark = LocalDarkAppearance.current
    val mono = LocalEntraMono.current
    val fileId = file.text("id")
    val name = file.string("displayName") ?: file.text("name").ifBlank { "附件" }
    val mime = file.string("mimeType")?.substringBefore(';')?.trim()?.takeIf(String::isNotBlank)
        ?: "application/octet-stream"
    val chipStyle = remember(name) { classifyFileChip(name) }
    var attempt by remember(fileId) { mutableIntStateOf(0) }
    val state by produceState<ArtifactPreviewState>(
        initialValue = ArtifactPreviewState.Loading,
        model,
        fileId,
        attempt,
    ) {
        value = ArtifactPreviewState.Loading
        value = model.loadArtifactPreview(file)
    }

    var quarterTurns by remember(fileId) { mutableIntStateOf(0) }
    var resetCounter by remember(fileId) { mutableIntStateOf(0) }

    FullScreenPreviewContainer(
        title = name,
        subtitle = mime,
        leading = { FileChipGlyph(chipStyle.iconKind, chipStyle.color(dark), Modifier.size(16.dp)) },
        close = close,
        trailing = {
            val current = state
            if (current is ArtifactPreviewState.Ready && current.image != null) {
                IconButton(onClick = { quarterTurns++ }) {
                    MobileIcon(R.drawable.kubai_rotate_cw, 18.dp, colors.onSurface, "旋转 90°")
                }
            }
            TextButton(
                onClick = {
                    val stream = (current as? ArtifactPreviewState.MediaStream)
                    val readyBytes = (current as? ArtifactPreviewState.Ready)?.bytes
                    onShare(name, mime, fileId, stream?.route, stream?.streamPath, readyBytes)
                },
                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                colors = neutralTextColors(),
            ) { Text("分享", style = MaterialTheme.typography.labelSmall) }
        },
    ) {
        when (val current = state) {
            ArtifactPreviewState.Loading -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    CircularProgressIndicator(Modifier.size(28.dp), strokeWidth = 2.5.dp)
                    Text("正在加载附件…", style = MaterialTheme.typography.bodySmall, color = colors.onSurfaceVariant)
                }
            }
            is ArtifactPreviewState.Failed -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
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
                        Text(current.reason, style = MaterialTheme.typography.bodyMedium, color = colors.onErrorContainer)
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Button(onClick = { saveArtifact(file) }, colors = inverseButtonColors()) { Text("保存文件") }
                            OutlinedButton(onClick = { attempt++ }, colors = neutralOutlineColors()) { Text("重试") }
                        }
                    }
                }
            }
            is ArtifactPreviewState.MediaStream -> {
                val isVideo = classifyPreviewKind(current.name, current.mimeType) == PreviewKind.VIDEO
                MediaStreamPlayerBody(
                    route = current.route,
                    streamPath = current.streamPath,
                    temporaryStreamId = null,
                    name = current.name,
                    mimeType = current.mimeType,
                    sizeBytes = current.sizeBytes,
                    isVideo = isVideo,
                    dark = dark,
                    mono = mono,
                    onOpenExternal = {
                        onOpenExternal(current.name, current.mimeType, current.artifactId, current.route, current.streamPath, null)
                    },
                    onShare = {
                        onShare(current.name, current.mimeType, current.artifactId, current.route, current.streamPath, null)
                    },
                    onSave = { saveArtifact(file) },
                )
            }
            is ArtifactPreviewState.Binary -> {
                Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.SpaceBetween) {
                    Box(Modifier.fillMaxWidth().weight(1f), contentAlignment = Alignment.Center) {
                        Column(
                            Modifier.padding(24.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            FileChipGlyph(chipStyle.iconKind, chipStyle.color(dark), Modifier.size(36.dp))
                            Text(current.name, style = MaterialTheme.typography.titleMedium, textAlign = TextAlign.Center)
                            Text(
                                listOfNotNull(
                                    current.sizeBytes?.takeIf { it > 0L }?.let(::formatAttachmentSize),
                                    current.mimeType,
                                ).joinToString(" · "),
                                style = MaterialTheme.typography.labelSmall.copy(fontFamily = mono),
                                color = colors.onSurfaceVariant,
                            )
                            Text(
                                "暂不支持内置预览此文件格式，可调用外部应用打开或保存。",
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.onSurfaceVariant,
                                textAlign = TextAlign.Center,
                            )
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Button(
                                    onClick = { onOpenExternal(current.name, current.mimeType, current.artifactId, null, null, null) },
                                    colors = inverseButtonColors(),
                                ) { Text("外部应用打开") }
                                OutlinedButton(
                                    onClick = { saveArtifact(file) },
                                    colors = neutralOutlineColors(),
                                ) { Text("保存文件") }
                            }
                        }
                    }
                }
            }
            is ArtifactPreviewState.Ready -> {
                Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Box(Modifier.fillMaxWidth().weight(1f)) {
                        if (current.image != null) {
                            ZoomableViewport(
                                contentKey = current.artifactId,
                                contentWidth = current.image.width.toFloat(),
                                contentHeight = current.image.height.toFloat(),
                                dark = dark,
                                quarterTurns = quarterTurns,
                                resetSignal = resetCounter,
                                modifier = Modifier.fillMaxSize(),
                            ) {
                                Image(
                                    bitmap = current.image,
                                    contentDescription = current.name,
                                    modifier = Modifier.fillMaxSize(),
                                    contentScale = ContentScale.Fit,
                                )
                            }
                        } else if (current.textContent != null) {
                            StructuredTextPreviewBody(
                                name = current.name,
                                mimeType = current.mimeType,
                                text = current.textContent,
                                lineRange = null,
                                dark = dark,
                                mono = mono,
                                onWebLink = onOpenWebLink,
                                onCopied = { onNotice("已复制内容") },
                            )
                        }
                    }
                    Row(
                        Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (current.image != null) {
                            TextButton(
                                onClick = {
                                    quarterTurns = 0
                                    resetCounter++
                                },
                                colors = neutralTextColors(),
                            ) { Text("适应窗口") }
                        } else {
                            TextButton(
                                onClick = { onOpenExternal(current.name, current.mimeType, current.artifactId, null, null, current.bytes) },
                                colors = neutralTextColors(),
                            ) { Text("外部应用打开") }
                        }
                        TextButton(onClick = { saveArtifact(file) }, colors = neutralTextColors()) {
                            Text("保存文件")
                        }
                    }
                }
            }
        }
    }
}

@Composable
internal fun FullScreenPreviewHost(
    model: Workbench,
    target: PreviewTarget,
    saveArtifact: (JSONObject) -> Unit,
    onOpenWebLink: (String) -> Unit,
    onNotice: (String) -> Unit,
    close: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    val launchExternal: (Boolean, String, String, String?, Connection?, String?, ByteArray?) -> Unit =
        { openMode, fileName, mimeType, artifactId, route, streamPath, inlineBytes ->
            scope.launch {
                onNotice(if (openMode) "正在准备打开文件…" else "正在准备分享文件…")
                try {
                    val file = model.prepareExternalShareFile(artifactId, route, streamPath, fileName, inlineBytes)
                    val uri = FileProvider.getUriForFile(context, "${context.packageName}.updates", file)
                    val normalizedMime = normalizeAttachmentMime(mimeType)
                    val intent = if (openMode) {
                        Intent(Intent.ACTION_VIEW)
                            .setDataAndType(uri, normalizedMime)
                            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    } else {
                        val send = Intent(Intent.ACTION_SEND)
                            .setType(normalizedMime)
                            .putExtra(Intent.EXTRA_STREAM, uri)
                            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                        Intent.createChooser(send, fileName)
                    }
                    context.startActivity(intent)
                } catch (error: CancellationException) {
                    throw error
                } catch (_: ActivityNotFoundException) {
                    onNotice("未找到可处理此文件的外部应用")
                } catch (_: SecurityException) {
                    onNotice("系统拒绝打开此文件")
                } catch (error: Exception) {
                    onNotice(error.message ?: "无法准备文件")
                }
            }
        }

    when (target) {
        is PreviewTarget.ImageGallery -> AttachmentViewer(
            model = model,
            files = target.files,
            initialIndex = target.initialIndex,
            save = saveArtifact,
            onOpenExternal = { file ->
                val name = file.string("displayName") ?: file.text("name").ifBlank { "image" }
                val mime = file.string("mimeType") ?: "image/*"
                launchExternal(true, name, mime, file.text("id"), null, null, null)
            },
            onShare = { file ->
                val name = file.string("displayName") ?: file.text("name").ifBlank { "image" }
                val mime = file.string("mimeType") ?: "image/*"
                launchExternal(false, name, mime, file.text("id"), null, null, null)
            },
            close = close,
        )
        is PreviewTarget.Artifact -> FullScreenArtifactPreview(
            model = model,
            file = target.file,
            saveArtifact = saveArtifact,
            onOpenExternal = { name, mime, id, route, path, bytes ->
                launchExternal(true, name, mime, id, route, path, bytes)
            },
            onShare = { name, mime, id, route, path, bytes ->
                launchExternal(false, name, mime, id, route, path, bytes)
            },
            onOpenWebLink = onOpenWebLink,
            onNotice = onNotice,
            close = close,
        )
        is PreviewTarget.MessageFile -> MessageFilePreviewDialog(
            model = model,
            messageId = target.messageId,
            link = target.link,
            saveArtifact = saveArtifact,
            onOpenExternal = { name, mime, id, route, path, bytes ->
                launchExternal(true, name, mime, id, route, path, bytes)
            },
            onShare = { name, mime, id, route, path, bytes ->
                launchExternal(false, name, mime, id, route, path, bytes)
            },
            onOpenWebLink = onOpenWebLink,
            onCopied = { onNotice("已复制路径") },
            close = close,
        )
        is PreviewTarget.WebPage -> WebReaderSheet(
            model = model,
            initialUrl = target.url,
            onNotice = onNotice,
            close = close,
        )
    }
}
