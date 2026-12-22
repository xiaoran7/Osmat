package dev.tanner.osmat.keepalive

import android.animation.ValueAnimator
import android.content.Context
import android.content.res.Configuration
import android.graphics.Rect
import android.os.Build
import android.view.Gravity
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowInsets
import android.view.WindowManager
import android.view.animation.PathInterpolator
import android.widget.FrameLayout
import android.widget.LinearLayout
import androidx.core.animation.doOnEnd
import kotlin.math.abs
import kotlin.math.roundToInt

/** The panel always keeps its measured size. Only the handle owns a touch region when tucked. */
internal class OsmatWorkOverlayView(
    context: Context,
    private val manager: WindowManager,
    private val params: WindowManager.LayoutParams,
    private val onExpanded: (Boolean) -> Unit,
) : FrameLayout(context) {
    enum class Dock { NONE, LEFT, RIGHT }

    private fun dp(value: Int) = (value * resources.displayMetrics.density).roundToInt()
    private val bounds = Rect()
    private val panel = Rect()
    private var dock = Dock.NONE
    private var motion: ValueAnimator? = null
    private val slop = ViewConfiguration.get(context).scaledTouchSlop
    private val handleWidth get() = dp(36)
    private val handleHeight get() = dp(60)
    private lateinit var controls: WorkOverlayControls
    val content = LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL
        clipToOutline = true
    }

    fun setup(buttons: WorkOverlayControls) {
        controls = buttons
        content.addView(buttons.toolbar)
        addView(content)
        addView(buttons.handle)
        buttons.handle.setOnClickListener { transition(Dock.NONE) }
        resize()
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (event.keyCode != KeyEvent.KEYCODE_BACK) return super.dispatchKeyEvent(event)
        if (event.action == KeyEvent.ACTION_UP && !event.isCanceled) controls.back.performClick()
        return true
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        post { if (isAttachedToWindow) resize() }
    }

    private fun resize() {
        val metrics = resources.displayMetrics
        bounds.set(0, 0, metrics.widthPixels, metrics.heightPixels)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val window = manager.currentWindowMetrics
            val bars = window.windowInsets.getInsetsIgnoringVisibility(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
            bounds.set(window.bounds)
            bounds.inset(bars.left, bars.top, bars.right, bars.bottom)
        }
        val width = WorkOverlayControls.fitDimension(dp(312), bounds.width() - dp(32))
        val height = WorkOverlayControls.fitDimension(dp(468), bounds.height() - dp(32))
        val x = if (panel.isEmpty) bounds.centerX() - width / 2 else panel.left
        val y = if (panel.isEmpty) bounds.centerY() - height / 2 else panel.top
        panel.set(0, 0, width, height)
        movePanel(x, y)
        motion?.end()
        layoutWindow()
    }

    private fun movePanel(x: Int, y: Int) {
        val (left, top) = OsmatWorkOverlayManager.clampOverlayPosition(
            x, y, panel.width(), panel.height(), bounds.right, bounds.bottom, bounds.top, 0, bounds.left,
        )
        panel.offsetTo(left, top)
    }

    override fun onApplyWindowInsets(insets: WindowInsets): WindowInsets {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && dock == Dock.NONE) {
            val ime = insets.getInsets(WindowInsets.Type.ime()).bottom
            if (insets.isVisible(WindowInsets.Type.ime()) && ime == 0) return super.onApplyWindowInsets(insets)
            // Overlay insets are relative to this window. Lift it before reducing the inner viewport.
            val keyboardTop = if (ime > 0) params.y + height - ime else bounds.bottom
            val top = minOf(panel.top, keyboardTop - panel.height()).coerceAtLeast(bounds.top)
            val overlap = (top + panel.height() - keyboardTop).coerceAtLeast(0)
            content.setPadding(0, 0, 0, overlap)
            if (top != params.y) {
                params.y = top
                manager.updateViewLayout(this, params)
            }
        }
        return super.onApplyWindowInsets(insets)
    }

    // During a transition the window covers the union of both endpoints. No per-frame WebView resize.
    private fun layoutWindow(edge: Dock = dock, animating: Boolean = false) {
        val right = edge == Dock.RIGHT
        val tucked = edge != Dock.NONE && !animating
        val edgeX = if (right) bounds.right - handleWidth else bounds.left
        params.x = when {
            tucked -> edgeX
            animating -> minOf(panel.left, edgeX)
            else -> panel.left
        }
        params.y = if (tucked) panel.centerY() - handleHeight / 2 else panel.top
        params.width = when {
            tucked -> handleWidth
            animating -> maxOf(panel.right, edgeX + handleWidth) - params.x
            else -> panel.width()
        }
        params.height = if (tucked) handleHeight else panel.height()
        content.visibility = if (tucked) GONE else VISIBLE
        content.layoutParams = LayoutParams(panel.width(), panel.height(), Gravity.TOP or Gravity.LEFT).apply {
            leftMargin = panel.left - params.x
        }
        controls.alignHandle(right)
        controls.handle.visibility = if (edge == Dock.NONE) GONE else VISIBLE
        controls.handle.layoutParams = LayoutParams(handleWidth, handleHeight,
            Gravity.CENTER_VERTICAL or if (right) Gravity.RIGHT else Gravity.LEFT)
        if (isAttachedToWindow) manager.updateViewLayout(this, params)
    }

    fun collapse() {
        transition(if (panel.centerX() < bounds.centerX()) Dock.LEFT else Dock.RIGHT)
    }

    private fun transition(next: Dock) {
        if (motion != null || next == dock) return
        val opening = next == Dock.NONE
        val edge = if (opening) dock else next
        dock = next
        onExpanded(opening)
        if (!opening) {
            content.clearFocus()
            context.getSystemService(android.view.inputmethod.InputMethodManager::class.java)
                .hideSoftInputFromWindow(windowToken, 0)
            content.setPadding(0, 0, 0, 0)
        }
        if (!ValueAnimator.areAnimatorsEnabled()) {
            layoutWindow()
            return
        }
        layoutWindow(edge, animating = true)
        val right = edge == Dock.RIGHT
        val travel = if (right) bounds.right - panel.right else bounds.left - panel.left
        content.pivotX = if (right) panel.width().toFloat() else 0f
        content.pivotY = panel.height() / 2f
        fun frame(progress: Float) {
            val scale = 1f - 0.86f * progress
            content.scaleX = scale
            content.scaleY = scale
            content.translationX = travel * progress
            content.alpha = ((1f - progress) * 1.7f).coerceAtMost(1f)
            controls.handle.alpha = ((progress - 0.5f) * 2f).coerceAtLeast(0f)
        }
        frame(if (opening) 1f else 0f)
        motion = ValueAnimator.ofFloat(0f, 1f).apply {
            duration = 260
            interpolator = PathInterpolator(0.25f, 0.1f, 0.25f, 1f)
            addUpdateListener {
                val value = it.animatedValue as Float
                frame(if (opening) 1f - value else value)
            }
            doOnEnd {
                motion = null
                layoutWindow()
                frame(0f)
                controls.handle.alpha = 1f
            }
        }
        motion?.start()
    }

    override fun onInterceptTouchEvent(event: MotionEvent) = motion != null || super.onInterceptTouchEvent(event)

    override fun onDetachedFromWindow() {
        motion?.removeAllListeners()
        motion?.cancel()
        super.onDetachedFromWindow()
    }

    fun dragListener(): OnTouchListener {
        var x = 0
        var y = 0
        var startX = 0f
        var startY = 0f
        var dragging = false
        return OnTouchListener { view, event ->
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    x = params.x
                    y = params.y
                    startX = event.rawX
                    startY = event.rawY
                    dragging = false
                }
                MotionEvent.ACTION_MOVE, MotionEvent.ACTION_UP -> {
                    val dx = (event.rawX - startX).roundToInt()
                    val dy = (event.rawY - startY).roundToInt()
                    if (abs(dx) > slop || abs(dy) > slop) dragging = true
                    if (dragging) {
                        if (dock == Dock.NONE) {
                            movePanel(x + dx, y + dy)
                            params.x = panel.left
                            params.y = panel.top
                        } else {
                            movePanel(panel.left, y + dy + handleHeight / 2 - panel.height() / 2)
                            params.y = panel.centerY() - handleHeight / 2
                        }
                        manager.updateViewLayout(this, params)
                        if (event.actionMasked == MotionEvent.ACTION_UP) {
                            transition(resolveDock(x + dx - bounds.left, width, bounds.width(), slop, dx, dock))
                        }
                    } else if (event.actionMasked == MotionEvent.ACTION_UP) view.performClick()
                }
            }
            true
        }
    }

    companion object {
        internal fun resolveDock(left: Int, width: Int, screenWidth: Int, slop: Int, dx: Int, current: Dock): Dock = when {
            abs(dx) <= slop -> current
            current == Dock.LEFT && dx > 0 || current == Dock.RIGHT && dx < 0 -> Dock.NONE
            dx < 0 && left <= slop -> Dock.LEFT
            dx > 0 && left + width >= screenWidth - slop -> Dock.RIGHT
            else -> Dock.NONE
        }
    }
}
