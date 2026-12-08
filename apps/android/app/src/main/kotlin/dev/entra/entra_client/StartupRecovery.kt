package dev.entra.entra_client

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.os.PersistableBundle
import android.view.View
import android.widget.Button
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.updatePadding

internal fun ComponentActivity.startupRecovery(report: String, retry: () -> Unit): View =
    layoutInflater.inflate(R.layout.startup_recovery, null).apply {
        // Base views let recovery render even if Compose or the workbench cannot initialize.
        val horizontalPadding = paddingLeft
        val verticalPadding = paddingTop
        ViewCompat.setOnApplyWindowInsetsListener(this) { view, insets ->
            val visible = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            view.updatePadding(
                left = horizontalPadding + visible.left, right = horizontalPadding + visible.right,
                top = verticalPadding + visible.top, bottom = verticalPadding + visible.bottom,
            )
            insets
        }
        ViewCompat.setAccessibilityHeading(findViewById(R.id.startup_title), true)
        findViewById<TextView>(R.id.startup_report).text = report
        findViewById<Button>(R.id.startup_copy).setOnClickListener { button ->
            val clip = ClipData.newPlainText(getString(R.string.startup_copy_label), report)
            clip.description.extras = PersistableBundle().apply {
                putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
            }
            getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
            (button as Button).setText(R.string.startup_copied)
        }
        findViewById<Button>(R.id.startup_retry).setOnClickListener { button ->
            button.isEnabled = false
            retry()
        }
    }
