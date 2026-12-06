package dev.entra.entra_client

import android.content.res.AssetManager
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import org.json.JSONObject

internal data class WorkbenchEntry(val id: String, val label: String)

internal class WorkbenchNavigation(assets: AssetManager) {
    private val config = assets.open("workbench.json").bufferedReader().use { JSONObject(it.readText()) }
    private fun entries(key: String) = config.objects(key).map {
        WorkbenchEntry(it.getString("id"), it.getString("zh"))
    }

    val conversations = entries("conversations")
    val workspace = entries("workspace")
    val settings = entries("settings")
    val assistant = entries("assistant")
    val assistantTabs = entries("assistantTabs")
    val channelTabs = entries("channelTabs")
    val avatarColors = config.getJSONObject("avatarColors").let { colors ->
        colors.keys().asSequence().associateWith { Color(android.graphics.Color.parseColor(colors.getString(it))) }
    }
}

internal val LocalWorkbenchNavigation = staticCompositionLocalOf<WorkbenchNavigation> {
    error("Workbench navigation must be provided by NativeActivity")
}
