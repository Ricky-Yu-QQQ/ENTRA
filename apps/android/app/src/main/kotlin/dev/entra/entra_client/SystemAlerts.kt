package dev.entra.entra_client

import android.Manifest
import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import org.json.JSONObject

internal fun shouldAttemptNotification(item: JSONObject, previous: String?): Boolean =
    !item.optBoolean("read") && item.optInt("version") > 0 &&
        item.string("messageId")?.let { it.isNotBlank() && it != previous } == true

internal const val notificationExtra = "entra.alert"

internal fun postSystemAlert(app: Application, tag: String, token: String): String {
    val manager = app.getSystemService(NotificationManager::class.java)
    if (Build.VERSION.SDK_INT >= 33 &&
        app.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return "denied"
    if (!manager.areNotificationsEnabled()) return "denied"
    val channel = "assistant_updates"
    if (Build.VERSION.SDK_INT >= 26) {
        manager.createNotificationChannel(NotificationChannel(channel, "助手消息", NotificationManager.IMPORTANCE_DEFAULT))
        if (manager.getNotificationChannel(channel)?.importance == NotificationManager.IMPORTANCE_NONE) return "denied"
    }
    val intent = Intent(app, NativeActivity::class.java)
        .setAction(token)
        .putExtra(notificationExtra, token)
        .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    val open = PendingIntent.getActivity(app, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    val card = NotificationCompat.Builder(app, channel)
        .setSmallIcon(R.drawable.ic_entra)
        .setContentTitle("ENTRA")
        .setContentText("有新的助手消息")
        .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
        .setContentIntent(open)
        .setAutoCancel(true)
        .build()
    manager.notify(tag, 1, card)
    return "shown"
}
