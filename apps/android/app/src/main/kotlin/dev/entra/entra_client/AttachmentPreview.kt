package dev.entra.entra_client

import android.graphics.BitmapFactory
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.rememberTransformableState
import androidx.compose.foundation.gestures.transformable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import org.json.JSONObject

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
internal fun MessageAttachments(
    model: Workbench,
    files: List<JSONObject>,
    openImage: (List<JSONObject>, Int) -> Unit,
    downloadFile: (JSONObject) -> Unit,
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
            FileAttachmentTile(file) { downloadFile(file) }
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
            value = thumbnails.withPermit { model.readImage(id, 480) }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
        }
    }
    val colors = MaterialTheme.colorScheme
    Box(modifier.height(112.dp).clip(RoundedCornerShape(10.dp))
        .background(colors.surfaceContainerHigh)
        .onGloballyPositioned { visible = !it.boundsInWindow().isEmpty }
        .clickable(role = Role.Button, onClick = open), contentAlignment = Alignment.Center) {
        val bitmap = preview
        if (bitmap != null) {
            Image(bitmap, name, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
        } else {
            Column(Modifier.padding(8.dp), horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(4.dp)) {
                MobileIcon(R.drawable.kubai_grid, 18.dp, colors.onSurfaceVariant)
                Text(name, style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant,
                    maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}

@Composable
private fun FileAttachmentTile(file: JSONObject, open: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val name = file.string("displayName") ?: file.text("name").ifBlank { "附件" }
    val size = (file.opt("sizeBytes") as? Number)?.toLong() ?: (file.opt("size") as? Number)?.toLong()
    val mime = file.string("mimeType")?.substringBefore(';')?.takeIf(String::isNotBlank)
    val meta = listOfNotNull(size?.takeIf { it > 0 }?.let(::formatAttachmentSize), mime).joinToString(" · ")
    Surface(
        onClick = open,
        modifier = Modifier.widthIn(min = 180.dp, max = 300.dp),
        shape = RoundedCornerShape(12.dp),
        color = colors.surfaceContainer,
        border = BorderStroke(1.dp, colors.outlineVariant),
    ) {
        Row(Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Box(Modifier.size(34.dp).clip(RoundedCornerShape(8.dp)).background(colors.surfaceContainerHigh),
                contentAlignment = Alignment.Center) {
                MobileIcon(R.drawable.kubai_folder, 18.dp, colors.onSurfaceVariant)
            }
            Column(Modifier.weight(1f)) {
                Text(name, style = MaterialTheme.typography.bodySmall, color = colors.onSurface,
                    maxLines = 2, overflow = TextOverflow.Ellipsis)
                if (meta.isNotEmpty()) {
                    Text(meta, style = MaterialTheme.typography.labelSmall, color = colors.onSurfaceVariant,
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            MobileIcon(R.drawable.kubai_download, 16.dp, colors.onSurfaceVariant)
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
            value = thumbnails.withPermit { model.readImage(id, if (compact) 192 else 640) }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
        }
    }
    Row(Modifier.onGloballyPositioned { visible = !it.boundsInWindow().isEmpty }
        .clickable { open(file) }.padding(if (compact) 12.dp else 4.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
        preview?.let { bitmap ->
            Image(bitmap, name, (if (compact) Modifier.size(44.dp) else Modifier.sizeIn(maxWidth = 220.dp, maxHeight = 180.dp))
                .clip(RoundedCornerShape(10.dp)), contentScale = if (compact) ContentScale.Crop else ContentScale.Fit)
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
    close: () -> Unit,
) {
    if (files.isEmpty()) return
    var index by remember(files, initialIndex) { mutableIntStateOf(initialIndex.coerceIn(0, files.lastIndex)) }
    val file = files[index.coerceIn(0, files.lastIndex)]
    val id = file.text("id")
    val name = file.string("displayName") ?: file.text("name")
    var loading by remember(id) { mutableStateOf(true) }
    val image by produceState<ImageBitmap?>(null, model, id, model.connected) {
        loading = true
        try {
            value = model.readImage(id, 3072)
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            value = null
        } finally { loading = false }
    }
    var zoom by remember(id) { mutableFloatStateOf(1f) }
    var offset by remember(id) { mutableStateOf(Offset.Zero) }
    Dialog(onDismissRequest = close, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(Modifier.fillMaxSize()) {
            Column(Modifier.safeDrawingPadding().padding(12.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(name, Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                    if (files.size > 1) {
                        Text("${index + 1} / ${files.size}",
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    TextButton(close, colors = neutralTextColors()) { Text("关闭") }
                }
                BoxWithConstraints(Modifier.fillMaxWidth().weight(1f).clipToBounds(), contentAlignment = Alignment.Center) {
                    val width = constraints.maxWidth
                    val height = constraints.maxHeight
                    val clampOffset: (Offset, Float, ImageBitmap) -> Offset = { next, targetZoom, bitmap ->
                        val fit = minOf(width.toFloat() / bitmap.width, height.toFloat() / bitmap.height)
                        val dx = (bitmap.width * fit * targetZoom - width).coerceAtLeast(0f) / 2
                        val dy = (bitmap.height * fit * targetZoom - height).coerceAtLeast(0f) / 2
                        Offset(next.x.coerceIn(-dx, dx), next.y.coerceIn(-dy, dy))
                    }
                    val transform = rememberTransformableState { scale, pan, _ ->
                        val nextZoom = (zoom * scale).coerceIn(1f, 8f)
                        zoom = nextZoom
                        val bitmap = image ?: return@rememberTransformableState
                        offset = clampOffset(offset + pan, nextZoom, bitmap)
                    }
                    image?.let { bitmap ->
                        Image(bitmap, name, Modifier.fillMaxSize()
                            .pointerInput(id) {
                                detectTapGestures(onDoubleTap = {
                                    if (zoom > 1.05f) {
                                        zoom = 1f
                                        offset = Offset.Zero
                                    } else {
                                        zoom = 2.5f
                                        offset = Offset.Zero
                                    }
                                })
                            }
                            .transformable(transform)
                            .graphicsLayer {
                                scaleX = zoom
                                scaleY = zoom
                                translationX = offset.x
                                translationY = offset.y
                            })
                    } ?: if (loading) CircularProgressIndicator() else Text("无法预览图片，可保存后查看")
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                    TextButton({ zoom = 1f; offset = Offset.Zero }, enabled = zoom != 1f, colors = neutralTextColors()) { Text("适应窗口") }
                    if (files.size > 1) {
                        Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                            TextButton({ index = (index - 1).coerceAtLeast(0) }, enabled = index > 0, colors = neutralTextColors()) { Text("上一张") }
                            TextButton({ index = (index + 1).coerceAtMost(files.lastIndex) }, enabled = index < files.lastIndex, colors = neutralTextColors()) { Text("下一张") }
                        }
                    }
                    TextButton({ save(file) }, colors = neutralTextColors()) { Text("保存图片") }
                }
            }
        }
    }
}
