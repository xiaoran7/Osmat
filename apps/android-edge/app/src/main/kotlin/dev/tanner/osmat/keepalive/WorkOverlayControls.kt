package dev.tanner.osmat.keepalive

import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.drawable.GradientDrawable
import android.text.TextUtils
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.animation.PathInterpolator
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.TextView
import dev.tanner.osmat.R
import dev.tanner.osmat.keepalive.OsmatWorkOverlayManager.OverlaySnapshot
import kotlin.math.abs
import kotlin.math.roundToInt

internal class WorkOverlayControls(
    private val ctx: Context,
    prefsName: String,
    private val ink: Int,
    private val muted: Int,
    private val onSelect: (String) -> Unit,
) {
    private val density = ctx.resources.displayMetrics.density
    private fun dp(value: Int) = (value * density).roundToInt()
    private val prefs = ctx.getSharedPreferences(prefsName, Context.MODE_PRIVATE)
    private var width = dp(prefs.getInt("overlay_width_dp", 326))
    private var height = dp(prefs.getInt("overlay_height_dp", 0))
    private val tabs = LinearLayout(ctx)
    val strip = HorizontalScrollView(ctx).apply {
        isHorizontalScrollBarEnabled = false
        contentDescription = ctx.getString(R.string.work_sessions)
        visibility = View.GONE
        addView(tabs)
    }
    private var currentTabs = emptyList<Triple<String, String, Boolean>>()
    private var selectedId: String? = null

    fun sessions(snap: OverlaySnapshot, choices: List<OverlaySnapshot>) {
        val next = choices.mapIndexedNotNull { index, item ->
            val id = item.activeRunId ?: return@mapIndexedNotNull null
            val title = if (item.isRemote) item.title else ctx.getString(R.string.work_session_number, index + 1)
            Triple(id, title, item.approval != null)
        }
        if (next == currentTabs && selectedId == snap.activeRunId) return
        val switching = selectedId != null && selectedId != snap.activeRunId
        selectedId = snap.activeRunId
        currentTabs = next
        tabs.removeAllViews()
        strip.visibility = if (next.size > 1) View.VISIBLE else View.GONE
        if (next.size <= 1) return
        for ((id, title, pending) in next) {
            val chosen = id == selectedId
            val label = TextView(ctx).apply {
                text = if (pending) "• $title" else title
                contentDescription = title
                isSelected = chosen
                gravity = Gravity.CENTER
                textSize = 12.5f
                maxWidth = dp(158)
                maxLines = 1
                ellipsize = TextUtils.TruncateAt.END
                setTextColor(if (chosen) ink else muted)
                setPadding(dp(12), 0, dp(12), 0)
                setOnClickListener {
                    if (!chosen) {
                        performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
                        onSelect(id)
                    }
                }
                background = GradientDrawable().apply {
                    cornerRadius = dp(10).toFloat()
                    setColor(if (chosen) (ink and 0x00ffffff) or 0x18000000 else 0)
                }
            }
            tabs.addView(label, LinearLayout.LayoutParams(-2, dp(36)).apply { marginEnd = dp(4) })
            if (chosen) label.post {
                val offset = (label.left + label.width / 2 - strip.width / 2).coerceAtLeast(0)
                if (switching && ValueAnimator.areAnimatorsEnabled()) strip.smoothScrollTo(offset, 0)
                else strip.scrollTo(offset, 0)
            }
        }
    }

    fun width(bounds: Rect) = fitDimension(width, dp(268), bounds.width() - dp(16))

    fun heightSpec(bounds: Rect): Int {
        val limit = (bounds.height() - dp(16)).coerceAtLeast(1)
        val minimum = dp(if (strip.visibility == View.VISIBLE) 224 else 184)
        return if (height == 0) View.MeasureSpec.makeMeasureSpec(limit, View.MeasureSpec.AT_MOST)
        else View.MeasureSpec.makeMeasureSpec(fitDimension(height, minimum, limit), View.MeasureSpec.EXACTLY)
    }

    @SuppressLint("ClickableViewAccessibility")
    fun resizeHandle(card: View, bounds: () -> Rect, resize: () -> Unit): View {
        val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = muted
            strokeWidth = 1.7f * density
            strokeCap = Paint.Cap.ROUND
        }
        return object : View(ctx) {
            private val slop = ViewConfiguration.get(ctx).scaledTouchSlop
            private var startX = 0f
            private var startY = 0f
            private var startWidth = 0
            private var startHeight = 0
            private var moved = false

            init {
                contentDescription = ctx.getString(R.string.work_resize)
                layoutParams = LinearLayout.LayoutParams(dp(36), dp(44))
                setOnClickListener {
                    widthReset()
                    resize()
                    performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
                }
            }

            override fun onDraw(canvas: Canvas) {
                val edge = width - dp(5).toFloat()
                val bottom = height - dp(7).toFloat()
                for (length in intArrayOf(dp(6), dp(12))) canvas.drawLine(edge - length, bottom, edge, bottom - length, paint)
            }

            override fun onTouchEvent(event: MotionEvent): Boolean {
                val deltaX = (event.rawX - startX).roundToInt()
                val deltaY = (event.rawY - startY).roundToInt()
                when (event.actionMasked) {
                    MotionEvent.ACTION_DOWN -> {
                        startX = event.rawX
                        startY = event.rawY
                        startWidth = card.width
                        startHeight = card.height
                        moved = false
                        isPressed = true
                    }
                    MotionEvent.ACTION_MOVE -> {
                        if (!moved && maxOf(abs(deltaX), abs(deltaY)) > slop) {
                            moved = true
                            performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
                        }
                        if (moved) {
                            val area = bounds()
                            this@WorkOverlayControls.width = fitDimension(startWidth + deltaX, dp(268), area.width() - dp(16))
                            this@WorkOverlayControls.height = fitDimension(startHeight + deltaY, dp(184), area.height() - dp(16))
                            resize()
                        }
                    }
                    MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                        isPressed = false
                        if (moved) saveSize() else if (event.actionMasked == MotionEvent.ACTION_UP) performClick()
                    }
                }
                return true
            }
        }
    }

    private fun widthReset() {
        width = dp(326)
        height = 0
        saveSize()
    }

    private fun saveSize() {
        prefs.edit().putInt("overlay_width_dp", (width / density).roundToInt())
            .putInt("overlay_height_dp", (height / density).roundToInt()).apply()
    }

    companion object {
        fun fitDimension(value: Int, minimum: Int, limit: Int) = minOf(maxOf(minimum, value), limit.coerceAtLeast(1))
    }
}

internal class WorkOverlayMotion {
    private val easing = PathInterpolator(0.2f, 0f, 0f, 1f)
    private var shown: View? = null

    fun show(target: View, modes: List<View>, right: Boolean, opening: Boolean) {
        if (target == shown) return
        val previous = shown
        shown = target
        val animate = previous != null && target.isAttachedToWindow && ValueAnimator.areAnimatorsEnabled()
        for (mode in modes) {
            mode.animate().cancel()
            mode.pivotX = if (right) mode.width.toFloat() else 0f
            mode.pivotY = 0f
            when {
                mode == target -> {
                    if (mode.visibility != View.VISIBLE && animate) {
                        mode.alpha = 0f
                        mode.scaleX = if (opening) 0.88f else 0.94f
                        mode.scaleY = if (opening) 0.72f else 0.94f
                    }
                    mode.visibility = View.VISIBLE
                    if (animate) {
                        mode.animate().alpha(1f).scaleX(1f).scaleY(1f).setDuration(if (opening) 260 else 210)
                            .setInterpolator(easing).start()
                    } else {
                        mode.alpha = 1f
                        mode.scaleX = 1f
                        mode.scaleY = 1f
                    }
                }
                mode == previous && animate -> {
                    mode.animate().alpha(0f).scaleX(0.92f).scaleY(if (opening) 0.9f else 0.76f)
                        .setDuration(if (opening) 115 else 155).setInterpolator(easing)
                        .withEndAction { if (mode != shown) mode.visibility = View.GONE }.start()
                }
                else -> mode.visibility = View.GONE
            }
        }
        target.bringToFront()
    }

    fun clear() {
        shown = null
    }
}
