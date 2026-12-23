package dev.tanner.osmat.keepalive

import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.WebView
import android.widget.FrameLayout
import android.widget.LinearLayout
import androidx.lifecycle.Lifecycle
import dev.tanner.osmat.MainActivity
import dev.tanner.osmat.R

internal class FloatingSessionWindow(
    private val owner: MainActivity,
    private val browser: WebView,
    private var palette: OverlayColors,
    private val onExpanded: (Boolean) -> Unit,
    private val onClose: () -> Unit,
) {
    private val parent = browser.parent as FrameLayout
    private val originalLayout = browser.layoutParams
    private val manager = owner.applicationContext.getSystemService(WindowManager::class.java)
    private var active = false
    private var expanded = true
    private val params = WindowManager.LayoutParams(
        WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
        WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
            WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED,
        PixelFormat.TRANSLUCENT,
    ).apply {
        gravity = Gravity.TOP or Gravity.LEFT
        softInputMode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING
            else WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE
        title = "Osmat Session"
    }
    private val root = OsmatWorkOverlayView(owner, manager, params) {
        expanded = it
        onExpanded(it)
        updateFocusFlags()
    }
    private val controls = WorkOverlayControls(owner, ::back, root::collapse, onClose, root.dragListener())

    private fun back() {
        browser.evaluateJavascript("Boolean(window.__osmatHandleAndroidBack?.())") { handled ->
            if (root.isAttachedToWindow && expanded && handled != "true") root.collapse()
        }
    }

    fun applyColors(next: OverlayColors) {
        palette = next
        root.content.background = GradientDrawable().apply {
            cornerRadius = 20 * owner.resources.displayMetrics.density
            setColor(next.surface)
        }
        controls.applyColors(next, active)
    }

    fun setProgress(title: String, status: String, running: Boolean) {
        controls.handle.contentDescription = listOf(owner.getString(R.string.work_restore), title, status)
            .filter(String::isNotBlank).joinToString("，")
        if (active != running) {
            active = running
            controls.applyColors(palette, active)
        }
    }

    fun show(hidden: Boolean) {
        root.setup(controls)
        applyColors(palette)
        hideForCapture(hidden)
        manager.addView(root, params)
        parent.removeView(browser)
        root.content.addView(browser, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        browser.onResume()
        browser.resumeTimers()
        owner.pushSafeAreaInsetsToWebView()
    }

    private fun updateFocusFlags() {
        val hidden = root.visibility != View.VISIBLE
        val mask = WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
        params.flags = (params.flags and mask.inv()) or when {
            hidden -> mask
            !expanded -> WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
            else -> 0
        }
    }

    fun hideForCapture(hidden: Boolean, restoreFocus: Boolean = false) {
        root.visibility = if (hidden) View.INVISIBLE else View.VISIBLE
        updateFocusFlags()
        if (root.isAttachedToWindow) manager.updateViewLayout(root, params)
        if (!hidden && restoreFocus && expanded && root.isAttachedToWindow) {
            runCatching {
                browser.onResume()
                browser.resumeTimers()
                browser.requestFocus()
            }
        }
    }

    fun close() {
        if (browser.parent === root.content) root.content.removeView(browser)
        if (browser.parent == null) parent.addView(browser, originalLayout)
        if (root.isAttachedToWindow) manager.removeViewImmediate(root)
        owner.pushSafeAreaInsetsToWebView()
        parent.requestApplyInsets()
        if (!owner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) {
            runCatching {
                browser.onPause()
                browser.pauseTimers()
            }
        }
    }
}
