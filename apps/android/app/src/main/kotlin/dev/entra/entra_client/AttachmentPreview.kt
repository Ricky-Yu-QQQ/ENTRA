package dev.entra.entra_client

import android.graphics.BitmapFactory
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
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
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import org.json.JSONObject

internal fun JSONObject.previewImage() = text("mimeType").substringBefore(';').lowercase() in
    setOf("image/jpeg", "image/png", "image/webp", "image/gif", "image/avif")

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
internal fun MessageAttachment(model: Workbench, file: JSONObject, open: (JSONObject) -> Unit, compact: Boolean = false) {
    val name = file.string("displayName") ?: file.text("name")
    if (!file.previewImage()) {
        TextButton({ open(file) }, colors = neutralTextColors()) { Text(name) }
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
internal fun AttachmentViewer(model: Workbench, file: JSONObject, save: () -> Unit, close: () -> Unit) {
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
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(name, Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                    TextButton(close, colors = neutralTextColors()) { Text("关闭") }
                }
                BoxWithConstraints(Modifier.fillMaxWidth().weight(1f).clipToBounds(), contentAlignment = Alignment.Center) {
                    val width = constraints.maxWidth
                    val height = constraints.maxHeight
                    val transform = rememberTransformableState { scale, pan, _ ->
                        zoom = (zoom * scale).coerceIn(1f, 8f)
                        val bitmap = image ?: return@rememberTransformableState
                        val fit = minOf(width.toFloat() / bitmap.width, height.toFloat() / bitmap.height)
                        val dx = (bitmap.width * fit * zoom - width).coerceAtLeast(0f) / 2
                        val dy = (bitmap.height * fit * zoom - height).coerceAtLeast(0f) / 2
                        offset = Offset((offset.x + pan.x).coerceIn(-dx, dx), (offset.y + pan.y).coerceIn(-dy, dy))
                    }
                    image?.let {
                        Image(it, name, Modifier.fillMaxSize().transformable(transform).graphicsLayer {
                            scaleX = zoom
                            scaleY = zoom
                            translationX = offset.x
                            translationY = offset.y
                        })
                    } ?: if (loading) CircularProgressIndicator() else Text("无法预览图片，可保存后查看")
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    TextButton({ zoom = 1f; offset = Offset.Zero }, enabled = zoom != 1f, colors = neutralTextColors()) { Text("适应窗口") }
                    TextButton(save, colors = neutralTextColors()) { Text("保存图片") }
                }
            }
        }
    }
}
