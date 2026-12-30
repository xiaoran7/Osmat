package dev.tanner.osmat.keepalive

import android.animation.ValueAnimator
import android.content.ComponentCallbacks
import android.content.Context
import android.content.res.Configuration
import android.graphics.Rect
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowInsets
import android.view.WindowManager
import android.view.animation.PathInterpolator
import android.view.inputmethod.InputMethodManager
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
    private val onDockChanged: (Dock) -> Unit = {},
    private val onLayoutChanged: () -> Unit = {},
) : FrameLayout(context) {
    enum class Dock { NONE, LEFT, RIGHT }

    internal data class WindowFrame(
        val x: Int,
        val y: Int,
        val width: Int,
        val height: Int,
        val contentLeftMargin: Int,
        val handleTopMargin: Int,
        val handleOnRight: Boolean,
        val contentVisible: Boolean,
        val handleVisible: Boolean,
    )

    internal data class TransitionPlan(
        val nextDock: Dock,
        val visualEdge: Dock,
        val opening: Boolean,
        val startProgress: Float,
        val targetProgress: Float,
        val durationMs: Long,
    )

    internal data class ImeInsetAction(
        val targetY: Int,
        val bottomPadding: Int,
    )

    internal data class DragCoordinates(
        val panelLeft: Int,
        val panelTop: Int,
        val windowY: Int,
    )

    private fun currentDisplayMetrics() = context.applicationContext.resources.displayMetrics
    private fun dp(value: Int) = (value * currentDisplayMetrics().density).roundToInt()
    private val displayBounds = Rect()
    private val safeBounds = Rect()
    private val panel = Rect()
    private var dock = Dock.RIGHT
    private var visualEdge = Dock.RIGHT
    private var handleTop = Int.MIN_VALUE
    private var savedHeightFraction = 0.5f
    private var lastLandscape: Boolean? = null
    private var collapseProgress = 1f
    private var motion: ValueAnimator? = null
    private val slop = ViewConfiguration.get(context).scaledTouchSlop
    private val mainHandler = Handler(Looper.getMainLooper())
    private val displayManager = context.applicationContext.getSystemService(DisplayManager::class.java)
    private var displayCallbacksRegistered = false
    private val metricsSyncRunnable = Runnable {
        if (!isAttachedToWindow) return@Runnable
        val (nextDisplay, nextSafe) = readCurrentBounds()
        if (nextDisplay != displayBounds || nextSafe != safeBounds) {
            resize(savedHeightFraction)
        }
    }
    private val displayListener = object : DisplayManager.DisplayListener {
        override fun onDisplayAdded(displayId: Int) = Unit
        override fun onDisplayRemoved(displayId: Int) = Unit
        override fun onDisplayChanged(displayId: Int) {
            val currentDisplayId = display?.displayId
            if (currentDisplayId != null && displayId != currentDisplayId) return
            scheduleMetricsSync()
        }
    }
    private val appComponentCallbacks = object : ComponentCallbacks {
        override fun onConfigurationChanged(newConfig: Configuration) = scheduleMetricsSync()
        @Deprecated("Deprecated in Java")
        override fun onLowMemory() = Unit
    }
    private val handleWidth get() = resolveHandleDimensions(safeBounds.width(), safeBounds.height(), currentDisplayMetrics().density).first
    private val handleHeight get() = resolveHandleDimensions(safeBounds.width(), safeBounds.height(), currentDisplayMetrics().density).second
    private lateinit var controls: WorkOverlayControls
    val content = LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL
        clipToOutline = true
    }

    fun setup(
        buttons: WorkOverlayControls,
        initialDock: Dock,
        heightFraction: Float,
        startExpanded: Boolean = false,
    ) {
        controls = buttons
        val initialState = resolveInitialOverlayState(initialDock, startExpanded)
        dock = initialState.dock
        visualEdge = initialState.visualEdge
        collapseProgress = initialState.collapseProgress
        content.addView(buttons.toolbar)
        addView(content)
        addView(buttons.handle)
        buttons.handle.setOnClickListener { transition(Dock.NONE) }
        resize(heightFraction)
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (event.keyCode != KeyEvent.KEYCODE_BACK) return super.dispatchKeyEvent(event)
        if (event.action == KeyEvent.ACTION_UP && !event.isCanceled) controls.back.performClick()
        return true
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        scheduleMetricsSync()
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        if (!displayCallbacksRegistered) {
            displayCallbacksRegistered = true
            displayManager?.registerDisplayListener(displayListener, mainHandler)
            context.applicationContext.registerComponentCallbacks(appComponentCallbacks)
        }
    }

    private fun scheduleMetricsSync() {
        removeCallbacks(metricsSyncRunnable)
        post(metricsSyncRunnable)
    }

    private fun readCurrentBounds(): Pair<Rect, Rect> {
        val metrics = currentDisplayMetrics()
        val nextDisplay = Rect(0, 0, metrics.widthPixels, metrics.heightPixels)
        val nextSafe = Rect(nextDisplay)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val window = manager.currentWindowMetrics
            val bars = window.windowInsets.getInsetsIgnoringVisibility(
                WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout(),
            )
            nextDisplay.set(window.bounds)
            nextSafe.set(
                window.bounds.left + bars.left,
                window.bounds.top + bars.top,
                window.bounds.right - bars.right,
                window.bounds.bottom - bars.bottom,
            )
        }
        return nextDisplay to nextSafe
    }

    fun handleHeightFraction(): Float {
        val travel = safeBounds.height() - handleHeight
        if (travel <= 0 || handleTop == Int.MIN_VALUE) return savedHeightFraction
        return ((handleTop - safeBounds.top).toFloat() / travel).coerceIn(0f, 1f)
    }

    private fun resize(heightFraction: Float = handleHeightFraction()) {
        val prevWidth = safeBounds.width()
        val prevLeft = panel.left - safeBounds.left
        val prevSpan = (prevWidth - panel.width()).coerceAtLeast(0)
        val horizontalFraction = if (!panel.isEmpty && prevSpan > 0) {
            (prevLeft.toFloat() / prevSpan).coerceIn(0f, 1f)
        } else 0.5f
        val (nextDisplay, nextSafe) = readCurrentBounds()
        displayBounds.set(nextDisplay)
        safeBounds.set(nextSafe)
        savedHeightFraction = heightFraction.coerceIn(0f, 1f)
        val isLandscape = safeBounds.width() > safeBounds.height()
        val orientationChanged = lastLandscape != null && lastLandscape != isLandscape
        lastLandscape = isLandscape
        controls.setLandscapeCompact(isLandscape)
        val (width, height) = resolvePanelDimensions(
            safeBounds.width(),
            safeBounds.height(),
            currentDisplayMetrics().density,
        )
        val nextSpan = (safeBounds.width() - width).coerceAtLeast(0)
        val x = when {
            panel.isEmpty -> safeBounds.centerX() - width / 2
            orientationChanged -> safeBounds.left + (nextSpan * horizontalFraction).roundToInt()
            else -> panel.left
        }
        val currentHandleHeight = handleHeight
        handleTop = safeBounds.top + ((safeBounds.height() - currentHandleHeight).coerceAtLeast(0) * savedHeightFraction).roundToInt()
        val y = if (dock != Dock.NONE || panel.isEmpty || orientationChanged) {
            handleTop + currentHandleHeight / 2 - height / 2
        } else panel.top
        panel.set(0, 0, width, height)
        movePanel(x, y)
        if (dock == Dock.NONE) {
            handleTop = clampHandleTop(panel.centerY() - currentHandleHeight / 2, currentHandleHeight, safeBounds.top, safeBounds.bottom)
            savedHeightFraction = handleHeightFraction()
        }
        cancelMotion()
        collapseProgress = if (dock == Dock.NONE) 0f else 1f
        resetVisualTransform()
        content.setPadding(0, 0, 0, 0)
        layoutWindow()
        onLayoutChanged()
        if (shouldRequestInsetsForDock(dock, isAttachedToWindow)) {
            requestApplyInsets()
        }
    }

    private fun movePanel(x: Int, y: Int) {
        val (left, top) = OsmatWorkOverlayManager.clampOverlayPosition(
            x, y, panel.width(), panel.height(), safeBounds.right, safeBounds.bottom, safeBounds.top, 0, safeBounds.left,
        )
        panel.offsetTo(left, top)
    }

    override fun onApplyWindowInsets(insets: WindowInsets): WindowInsets {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && dock == Dock.NONE && motion == null) {
            val ime = insets.getInsets(WindowInsets.Type.ime()).bottom
            val imeVisible = insets.isVisible(WindowInsets.Type.ime())
            val winHeight = height.takeIf { it > 0 } ?: params.height
            val action = resolveImeInsetAction(
                panelTop = panel.top,
                panelHeight = panel.height(),
                safeTop = safeBounds.top,
                safeBottom = safeBounds.bottom,
                windowY = params.y,
                windowHeight = winHeight,
                imeBottomInset = ime,
                imeVisible = imeVisible,
            )
            content.setPadding(0, 0, 0, action.bottomPadding)
            if (action.targetY != params.y) {
                params.y = action.targetY
                if (isAttachedToWindow) manager.updateViewLayout(this, params)
            }
        }
        return super.onApplyWindowInsets(insets)
    }

    // During a transition the window covers the union of both endpoints. No per-frame WebView resize.
    private fun layoutWindow(edge: Dock = dock, animating: Boolean = false) {
        val activeEdge = if (edge == Dock.NONE) visualEdge else edge
        handleTop = clampHandleTop(
            if (handleTop == Int.MIN_VALUE) panel.centerY() - handleHeight / 2 else handleTop,
            handleHeight,
            safeBounds.top,
            safeBounds.bottom,
        )
        val frame = computeWindowFrame(
            displayLeft = displayBounds.left,
            displayRight = displayBounds.right,
            safeLeft = safeBounds.left,
            safeRight = safeBounds.right,
            safeTop = safeBounds.top,
            safeBottom = safeBounds.bottom,
            panelLeft = panel.left,
            panelTop = panel.top,
            panelWidth = panel.width(),
            panelHeight = panel.height(),
            handleWidth = handleWidth,
            handleHeight = handleHeight,
            handleTop = handleTop,
            dock = edge,
            visualEdge = activeEdge,
            animating = animating,
        )
        params.x = frame.x
        params.y = frame.y
        params.width = frame.width
        params.height = frame.height
        content.visibility = if (frame.contentVisible) VISIBLE else GONE
        content.layoutParams = LayoutParams(panel.width(), panel.height(), Gravity.TOP or Gravity.LEFT).apply {
            leftMargin = frame.contentLeftMargin
        }
        controls.alignHandle(frame.handleOnRight)
        controls.handle.visibility = if (frame.handleVisible) VISIBLE else GONE
        controls.handle.layoutParams = LayoutParams(
            handleWidth,
            handleHeight,
            Gravity.TOP or if (frame.handleOnRight) Gravity.RIGHT else Gravity.LEFT,
        ).apply {
            topMargin = frame.handleTopMargin
        }
        if (isAttachedToWindow) manager.updateViewLayout(this, params)
    }

    fun collapse() {
        if (dock != Dock.NONE) return
        val target = resolveCollapseDock(panel.centerX(), safeBounds.centerX(), slop, visualEdge)
        transition(target)
    }

    private fun cancelMotion() {
        val current = motion ?: return
        motion = null
        current.removeAllListeners()
        current.cancel()
    }

    private fun resetVisualTransform() {
        content.scaleX = 1f
        content.scaleY = 1f
        content.translationX = 0f
        content.alpha = 1f
        controls.handle.alpha = 1f
    }

    internal fun dismissImeAndResetPadding() {
        runDismissImeAndResetPadding(
            clearFocus = content::clearFocus,
            hideSoftInput = {
                context.getSystemService(InputMethodManager::class.java)
                    ?.hideSoftInputFromWindow(windowToken, 0)
            },
            resetPadding = { content.setPadding(0, 0, 0, 0) },
        )
    }

    private fun transition(next: Dock) {
        val plan = computeInterruptibleTransition(
            currentDock = dock,
            nextDock = next,
            currentEdge = visualEdge,
            currentProgress = collapseProgress,
        ) ?: return
        cancelMotion()
        dock = plan.nextDock
        visualEdge = plan.visualEdge
        if (plan.nextDock != Dock.NONE) onDockChanged(plan.nextDock)
        onExpanded(plan.opening)
        if (!plan.opening) {
            dismissImeAndResetPadding()
        }
        if (!ValueAnimator.areAnimatorsEnabled() || plan.durationMs <= 0L) {
            collapseProgress = plan.targetProgress
            resetVisualTransform()
            layoutWindow()
            if (plan.opening && isAttachedToWindow) requestApplyInsets()
            return
        }
        layoutWindow(plan.visualEdge, animating = true)
        val right = plan.visualEdge == Dock.RIGHT
        val travel = if (right) safeBounds.right - panel.right else safeBounds.left - panel.left
        content.pivotX = if (right) panel.width().toFloat() else 0f
        content.pivotY = (handleTop + handleHeight / 2f - panel.top).coerceIn(0f, panel.height().toFloat())
        fun frame(progress: Float) {
            collapseProgress = progress
            content.scaleX = 1f - (1f - handleWidth.toFloat() / panel.width()) * progress
            content.scaleY = 1f - (1f - handleHeight.toFloat() / panel.height()) * progress
            content.translationX = travel * progress
            content.alpha = ((1f - progress) * 1.7f).coerceAtMost(1f)
            controls.handle.alpha = ((progress - 0.5f) * 2f).coerceAtLeast(0f)
        }
        frame(plan.startProgress)
        val animator = ValueAnimator.ofFloat(plan.startProgress, plan.targetProgress).apply {
            duration = plan.durationMs
            interpolator = PathInterpolator(0.25f, 0.1f, 0.25f, 1f)
            addUpdateListener { frame(it.animatedValue as Float) }
            doOnEnd {
                if (motion !== this) return@doOnEnd
                motion = null
                collapseProgress = plan.targetProgress
                layoutWindow()
                if (plan.opening) resetVisualTransform()
                if (plan.opening && isAttachedToWindow) requestApplyInsets()
            }
        }
        motion = animator
        animator.start()
    }

    private fun isPointInChild(child: View, x: Float, y: Float): Boolean {
        if (child.visibility != VISIBLE) return false
        val hit = Rect()
        child.getHitRect(hit)
        return hit.contains(x.roundToInt(), y.roundToInt())
    }

    override fun onInterceptTouchEvent(event: MotionEvent): Boolean {
        if (motion == null) return super.onInterceptTouchEvent(event)
        // Allow tapping handle or toolbar during an animation to interrupt and reverse smoothly.
        if (controls.handle.alpha > 0f && isPointInChild(controls.handle, event.x, event.y)) return false
        val toolbarHit = Rect()
        controls.toolbar.getHitRect(toolbarHit)
        toolbarHit.offset(content.left, content.top)
        if (content.visibility == VISIBLE && toolbarHit.contains(event.x.roundToInt(), event.y.roundToInt())) {
            return false
        }
        return true
    }

    override fun onDetachedFromWindow() {
        removeCallbacks(metricsSyncRunnable)
        if (displayCallbacksRegistered) {
            displayCallbacksRegistered = false
            displayManager?.unregisterDisplayListener(displayListener)
            context.applicationContext.unregisterComponentCallbacks(appComponentCallbacks)
        }
        cancelMotion()
        super.onDetachedFromWindow()
    }

    fun dragListener(): OnTouchListener {
        var startWindowX = 0
        var startWindowY = 0
        var startPanelTop = 0
        var startX = 0f
        var startY = 0f
        var dragging = false
        return OnTouchListener { view, event ->
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    startWindowX = params.x
                    startWindowY = params.y
                    startPanelTop = panel.top
                    startX = event.rawX
                    startY = event.rawY
                    dragging = false
                }
                MotionEvent.ACTION_MOVE, MotionEvent.ACTION_UP -> {
                    val dx = (event.rawX - startX).roundToInt()
                    val dy = (event.rawY - startY).roundToInt()
                    if (abs(dx) > slop || abs(dy) > slop) dragging = true
                    if (dragging && motion == null) {
                        if (dock == Dock.NONE) {
                            val drag = resolveDragCoordinates(
                                startWindowX = startWindowX,
                                startWindowY = startWindowY,
                                startPanelTop = startPanelTop,
                                dx = dx,
                                dy = dy,
                                slop = slop,
                                panelWidth = panel.width(),
                                panelHeight = panel.height(),
                                safeLeft = safeBounds.left,
                                safeTop = safeBounds.top,
                                safeRight = safeBounds.right,
                                safeBottom = safeBounds.bottom,
                            )
                            panel.offsetTo(drag.panelLeft, drag.panelTop)
                            handleTop = clampHandleTop(
                                panel.centerY() - handleHeight / 2,
                                handleHeight,
                                safeBounds.top,
                                safeBounds.bottom,
                            )
                            savedHeightFraction = handleHeightFraction()
                            params.x = drag.panelLeft
                            params.y = drag.windowY
                        } else if (abs(dy) > abs(dx)) {
                            handleTop = clampHandleTop(startWindowY + dy, handleHeight, safeBounds.top, safeBounds.bottom)
                            savedHeightFraction = handleHeightFraction()
                            movePanel(panel.left, handleTop + handleHeight / 2 - panel.height() / 2)
                            params.x = if (dock == Dock.RIGHT) safeBounds.right - handleWidth else safeBounds.left
                            params.y = handleTop
                        }
                        if (isAttachedToWindow) manager.updateViewLayout(this, params)
                        if (event.actionMasked == MotionEvent.ACTION_UP) {
                            val wasExpanded = dock == Dock.NONE
                            val relLeft = if (wasExpanded) panel.left - safeBounds.left else params.x - safeBounds.left
                            val activeWidth = if (wasExpanded) panel.width() else handleWidth
                            val activeSpan = safeBounds.width()
                            val nextDock = resolveDock(relLeft, activeWidth, activeSpan, slop, dx, dock, dy)
                            transition(nextDock)
                            if (wasExpanded && shouldRequestInsetsForDock(nextDock, isAttachedToWindow)) {
                                requestApplyInsets()
                            }
                        }
                    } else if (event.actionMasked == MotionEvent.ACTION_UP) {
                        if (dragging && dock != Dock.NONE) {
                            val relLeft = params.x - safeBounds.left
                            transition(resolveDock(relLeft, handleWidth, safeBounds.width(), slop, dx, dock, dy))
                        } else {
                            view.performClick()
                        }
                    }
                }
                MotionEvent.ACTION_CANCEL -> {
                    if (dragging && motion == null) {
                        dragging = false
                        layoutWindow()
                        if (shouldRequestInsetsForDock(dock, isAttachedToWindow)) {
                            requestApplyInsets()
                        }
                    }
                }
            }
            true
        }
    }

    companion object {
        internal const val TRANSITION_DURATION_MS = 260L

        internal data class InitialOverlayState(
            val dock: Dock,
            val visualEdge: Dock,
            val collapseProgress: Float,
        )

        internal fun resolveInitialOverlayState(
            initialDock: Dock,
            startExpanded: Boolean,
        ): InitialOverlayState {
            val preferredEdge = if (initialDock == Dock.NONE) Dock.RIGHT else initialDock
            val dock = if (startExpanded) Dock.NONE else preferredEdge
            return InitialOverlayState(
                dock = dock,
                visualEdge = preferredEdge,
                collapseProgress = if (dock == Dock.NONE) 0f else 1f,
            )
        }

        internal fun clampHandleTop(y: Int, handleHeight: Int, safeTop: Int, safeBottom: Int): Int {
            val maxTop = (safeBottom - handleHeight).coerceAtLeast(safeTop)
            return y.coerceIn(safeTop, maxTop)
        }

        internal fun resolveCollapseDock(panelCenterX: Int, safeCenterX: Int, slop: Int, preferredEdge: Dock): Dock = when {
            panelCenterX < safeCenterX - slop -> Dock.LEFT
            panelCenterX > safeCenterX + slop -> Dock.RIGHT
            preferredEdge == Dock.LEFT -> Dock.LEFT
            else -> Dock.RIGHT
        }

        internal fun resolvePanelDimensions(
            safeWidthPx: Int,
            safeHeightPx: Int,
            density: Float,
        ): Pair<Int, Int> {
            fun dpPx(v: Int) = (v * density).roundToInt()
            val landscape = safeWidthPx > safeHeightPx
            val width = if (landscape) {
                val target = (safeWidthPx * 0.56f).roundToInt().coerceIn(dpPx(340), dpPx(460))
                WorkOverlayControls.fitDimension(target, safeWidthPx - dpPx(24))
            } else {
                WorkOverlayControls.fitDimension(dpPx(304), safeWidthPx - dpPx(24))
            }
            val height = if (landscape) {
                WorkOverlayControls.fitDimension(dpPx(420), safeHeightPx - dpPx(16))
            } else {
                WorkOverlayControls.fitDimension(dpPx(568), safeHeightPx - dpPx(32))
            }
            return width to height
        }

        internal fun resolveHandleDimensions(
            safeWidthPx: Int,
            safeHeightPx: Int,
            density: Float,
        ): Pair<Int, Int> {
            fun dpPx(v: Int) = (v * density).roundToInt()
            val width = dpPx(28)
            val landscape = safeWidthPx > safeHeightPx && safeHeightPx > 0
            val height = if (landscape) {
                minOf(dpPx(48), (safeHeightPx * 0.24f).roundToInt().coerceAtLeast(dpPx(36)))
            } else {
                dpPx(48)
            }
            return width to height
        }

        internal fun computeWindowFrame(
            displayLeft: Int,
            displayRight: Int,
            safeTop: Int,
            safeBottom: Int,
            panelLeft: Int,
            panelTop: Int,
            panelWidth: Int,
            panelHeight: Int,
            handleWidth: Int,
            handleHeight: Int,
            handleTop: Int,
            dock: Dock,
            visualEdge: Dock,
            animating: Boolean,
            safeLeft: Int = displayLeft,
            safeRight: Int = displayRight,
        ): WindowFrame {
            val activeEdge = if (dock == Dock.NONE) visualEdge else dock
            val right = activeEdge == Dock.RIGHT
            val tucked = dock != Dock.NONE && !animating
            val edgeLeft = maxOf(displayLeft, safeLeft)
            val edgeRight = minOf(displayRight, safeRight).coerceAtLeast(edgeLeft + handleWidth)
            val edgeX = if (right) edgeRight - handleWidth else edgeLeft
            val clampedHandleTop = clampHandleTop(handleTop, handleHeight, safeTop, safeBottom)
            val panelRight = panelLeft + panelWidth
            val x = when {
                tucked -> edgeX
                animating -> minOf(panelLeft, edgeX)
                else -> panelLeft
            }
            val y = if (tucked) clampedHandleTop else panelTop
            val width = when {
                tucked -> handleWidth
                animating -> maxOf(panelRight, edgeX + handleWidth) - x
                else -> panelWidth
            }
            val height = if (tucked) handleHeight else panelHeight
            val handleTopMargin = if (tucked) 0 else (clampedHandleTop - panelTop).coerceIn(0, (panelHeight - handleHeight).coerceAtLeast(0))
            return WindowFrame(
                x = x,
                y = y,
                width = width,
                height = height,
                contentLeftMargin = panelLeft - x,
                handleTopMargin = handleTopMargin,
                handleOnRight = right,
                contentVisible = !tucked,
                handleVisible = dock != Dock.NONE || animating,
            )
        }

        internal fun computeImeAdjustment(
            panelTop: Int,
            panelHeight: Int,
            safeTop: Int,
            safeBottom: Int,
            windowY: Int,
            windowHeight: Int,
            imeBottomInset: Int,
        ): Pair<Int, Int> {
            val keyboardTop = if (imeBottomInset > 0 && windowHeight > 0) windowY + windowHeight - imeBottomInset else safeBottom
            val top = minOf(panelTop, keyboardTop - panelHeight).coerceAtLeast(safeTop)
            val overlap = (top + panelHeight - keyboardTop).coerceAtLeast(0)
            return top to overlap
        }

        internal fun resolveImeInsetAction(
            panelTop: Int,
            panelHeight: Int,
            safeTop: Int,
            safeBottom: Int,
            windowY: Int,
            windowHeight: Int,
            imeBottomInset: Int,
            imeVisible: Boolean,
        ): ImeInsetAction {
            if (imeVisible && imeBottomInset <= 0) {
                return ImeInsetAction(targetY = windowY, bottomPadding = 0)
            }
            val (top, overlap) = computeImeAdjustment(
                panelTop = panelTop,
                panelHeight = panelHeight,
                safeTop = safeTop,
                safeBottom = safeBottom,
                windowY = windowY,
                windowHeight = windowHeight,
                imeBottomInset = imeBottomInset,
            )
            return ImeInsetAction(targetY = top, bottomPadding = overlap)
        }

        internal fun shouldRequestInsetsForDock(dock: Dock, attachedToWindow: Boolean): Boolean =
            dock == Dock.NONE && attachedToWindow

        internal fun resolveDragCoordinates(
            startWindowX: Int,
            startWindowY: Int,
            startPanelTop: Int,
            dx: Int,
            dy: Int,
            slop: Int,
            panelWidth: Int,
            panelHeight: Int,
            safeLeft: Int,
            safeTop: Int,
            safeRight: Int,
            safeBottom: Int,
        ): DragCoordinates {
            fun clamp(x: Int, y: Int) = OsmatWorkOverlayManager.clampOverlayPosition(
                x = x,
                y = y,
                viewWidthPx = panelWidth,
                viewHeightPx = panelHeight,
                screenWidthPx = safeRight,
                screenHeightPx = safeBottom,
                topMinPx = safeTop,
                edgeMarginPx = 0,
                leftMinPx = safeLeft,
            )
            val preserveRestingTop = startWindowY != startPanelTop && abs(dy) <= slop
            val (clampedLeft, clampedWindowY) = clamp(
                startWindowX + dx,
                if (preserveRestingTop) startWindowY else startWindowY + dy,
            )
            val clampedPanelTop = if (preserveRestingTop) clamp(clampedLeft, startPanelTop).second else clampedWindowY
            return DragCoordinates(
                panelLeft = clampedLeft,
                panelTop = clampedPanelTop,
                windowY = clampedWindowY,
            )
        }

        internal fun runDismissImeAndResetPadding(
            clearFocus: () -> Unit,
            hideSoftInput: () -> Unit,
            resetPadding: () -> Unit,
        ) {
            clearFocus()
            hideSoftInput()
            resetPadding()
        }

        internal fun computeInterruptibleTransition(
            currentDock: Dock,
            nextDock: Dock,
            currentEdge: Dock,
            currentProgress: Float,
            baseDurationMs: Long = TRANSITION_DURATION_MS,
        ): TransitionPlan? {
            if (nextDock == currentDock) return null
            val opening = nextDock == Dock.NONE
            val edge = when {
                opening -> if (currentDock != Dock.NONE) currentDock else currentEdge
                else -> nextDock
            }.let { if (it == Dock.NONE) Dock.RIGHT else it }
            val start = currentProgress.coerceIn(0f, 1f)
            val target = if (opening) 0f else 1f
            val distance = abs(target - start)
            val durationMs = if (distance <= 0.001f) 0L else (baseDurationMs * distance).roundToInt().toLong().coerceAtLeast(16L)
            return TransitionPlan(
                nextDock = nextDock,
                visualEdge = edge,
                opening = opening,
                startProgress = start,
                targetProgress = target,
                durationMs = durationMs,
            )
        }

        internal fun resolveDock(
            left: Int,
            width: Int,
            screenWidth: Int,
            slop: Int,
            dx: Int,
            current: Dock,
            dy: Int = 0,
        ): Dock = when {
            abs(dx) <= slop * 2 || abs(dx) < abs(dy) -> current
            current == Dock.LEFT -> if (dx > 0) Dock.NONE else Dock.LEFT
            current == Dock.RIGHT -> if (dx < 0) Dock.NONE else Dock.RIGHT
            dx < 0 && left <= slop -> Dock.LEFT
            dx > 0 && left + width >= screenWidth - slop -> Dock.RIGHT
            else -> Dock.NONE
        }
    }
}
