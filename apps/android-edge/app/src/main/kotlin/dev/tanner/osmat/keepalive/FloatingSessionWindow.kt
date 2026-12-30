package dev.tanner.osmat.keepalive

import android.content.Intent
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Looper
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
    private val initialDock: OsmatWorkOverlayView.Dock = OsmatWorkOverlayView.Dock.RIGHT,
    private val initialHeightFraction: Float = 0.5f,
    private val onExpanded: (Boolean) -> Unit,
    private val onDockChanged: (OsmatWorkOverlayView.Dock) -> Unit = {},
    private val onClose: () -> Unit,
) {
    private val parent = browser.parent as FrameLayout
    private val originalLayout = browser.layoutParams
    private val manager = owner.applicationContext.getSystemService(WindowManager::class.java)
    private var active = false
    private var expanded = initialDock == OsmatWorkOverlayView.Dock.NONE
    private val params = WindowManager.LayoutParams(
        WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
        WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
            WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED,
        PixelFormat.TRANSLUCENT,
    ).apply {
        gravity = Gravity.TOP or Gravity.LEFT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) setCanPlayMoveAnimation(false)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            layoutInDisplayCutoutMode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
            } else {
                WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            fitInsetsTypes = 0
        }
        softInputMode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING
            else WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE
        title = "Osmat Session"
    }
    private val root = OsmatWorkOverlayView(
        context = owner,
        manager = manager,
        params = params,
        onExpanded = { isExpanded ->
            expanded = isExpanded
            onExpanded(isExpanded)
            updateFocusFlags()
            syncBrowserLifecycle(isExpanded)
        },
        onDockChanged = onDockChanged,
        onLayoutChanged = { owner.pushSafeAreaInsetsToWebView() },
    )
    private val controls = WorkOverlayControls(owner, ::back, ::returnToApp, root::collapse, onClose, root.dragListener())

    private fun returnToApp() {
        root.dismissImeAndResetPadding()
        owner.startActivity(Intent(owner, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP))
    }

    private fun back() {
        browser.evaluateJavascript("Boolean(window.__osmatHandleAndroidBack?.())") { handled ->
            if (root.isAttachedToWindow && expanded && handled != "true") root.collapse()
        }
    }

    private fun syncBrowserLifecycle(isExpanded: Boolean) {
        if (isExpanded) {
            runCatching {
                browser.onResume()
                browser.resumeTimers()
                browser.invalidate()
                browser.postInvalidateOnAnimation()
            }
            owner.pushSafeAreaInsetsToWebView()
        } else if (!owner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) {
            runCatching {
                browser.onPause()
                browser.pauseTimers()
            }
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

    fun show(hidden: Boolean, startExpanded: Boolean = false) {
        val startDock = if (initialDock == OsmatWorkOverlayView.Dock.NONE) OsmatWorkOverlayView.Dock.RIGHT else initialDock
        expanded = startExpanded
        root.setup(controls, startDock, initialHeightFraction, startExpanded = startExpanded)
        applyColors(palette)
        hideForCapture(hidden)
        manager.addView(root, params)
        parent.removeView(browser)
        root.content.addView(browser, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        owner.pushSafeAreaInsetsToWebView()
    }

    fun collapse() {
        val runCollapse = {
            if (root.isAttachedToWindow && expanded) root.collapse()
        }
        if (Looper.myLooper() == Looper.getMainLooper()) runCollapse()
        else owner.runOnUiThread(runCollapse)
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

    val heightFraction get() = root.handleHeightFraction()

    fun close() {
        root.dismissImeAndResetPadding()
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
