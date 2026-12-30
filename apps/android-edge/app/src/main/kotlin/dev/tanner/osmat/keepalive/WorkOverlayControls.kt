package dev.tanner.osmat.keepalive

import android.content.Context
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.View
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import dev.tanner.osmat.R
import kotlin.math.roundToInt

internal data class OverlayColors(val dark: Boolean, val accent: Int, val accentInk: Int) {
    val surface = if (dark) Color.rgb(14, 18, 27) else Color.rgb(247, 249, 252)
    val ink = if (dark) Color.rgb(234, 239, 246) else Color.rgb(18, 24, 33)
    val muted = if (dark) Color.rgb(170, 181, 196) else Color.rgb(85, 98, 117)

    companion object {
        fun system(ctx: Context): OverlayColors {
            val night = ctx.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
            return if (night) OverlayColors(true, Color.rgb(224, 139, 82), Color.rgb(242, 174, 114))
            else OverlayColors(false, Color.rgb(184, 89, 30), Color.rgb(158, 72, 18))
        }
    }
}

internal class WorkOverlayControls(
    private val ctx: Context,
    onBack: () -> Unit,
    onFullscreen: () -> Unit,
    onCollapse: () -> Unit,
    onClose: () -> Unit,
    onDrag: View.OnTouchListener,
) {
    private fun dp(value: Int) = (value * ctx.resources.displayMetrics.density).roundToInt()

    private fun action(label: Int, icon: Int, click: () -> Unit) = ImageButton(ctx).apply {
        contentDescription = ctx.getString(label)
        setImageResource(icon)
        val themeValue = android.util.TypedValue()
        context.theme.resolveAttribute(android.R.attr.selectableItemBackgroundBorderless, themeValue, true)
        setBackgroundResource(themeValue.resourceId)
        layoutParams = LinearLayout.LayoutParams(dp(40), dp(40))
        scaleType = ImageView.ScaleType.FIT_CENTER
        setPadding(dp(12), dp(12), dp(12), dp(12))
        setOnClickListener { click() }
    }

    val back = action(R.string.work_back, R.drawable.ic_work_expand, onBack).apply { rotation = 90f }
    private val fullscreen = action(R.string.work_fullscreen, R.drawable.ic_work_fullscreen, onFullscreen)
    private val collapse = action(R.string.work_collapse, R.drawable.ic_work_expand, onCollapse)
    private val close = action(R.string.work_close, R.drawable.ic_work_close, onClose)
    private val grip = GradientDrawable().apply { cornerRadius = dp(2).toFloat() }
    private val dragTrack = FrameLayout(ctx).apply {
        contentDescription = ctx.getString(R.string.work_move)
        setOnTouchListener(onDrag)
        addView(View(ctx).apply { background = grip }, FrameLayout.LayoutParams(dp(36), dp(4), Gravity.CENTER))
    }
    private val handleMark = ImageView(ctx).apply { setImageResource(R.drawable.ic_work_expand) }
    private val handleSurface = GradientDrawable()
    val toolbar = LinearLayout(ctx).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        setPadding(dp(6), 0, dp(6), 0)
        addView(back)
        addView(fullscreen)
        addView(dragTrack, LinearLayout.LayoutParams(0, dp(40), 1f))
        addView(collapse)
        addView(close)
    }

    fun setLandscapeCompact(compact: Boolean) {
        val buttonSize = dp(if (compact) 36 else 40)
        val iconPad = dp(if (compact) 10 else 12)
        for (button in listOf(back, fullscreen, collapse, close)) {
            val lp = button.layoutParams
            if (lp.width != buttonSize || lp.height != buttonSize) {
                lp.width = buttonSize
                lp.height = buttonSize
                button.layoutParams = lp
            }
            button.setPadding(iconPad, iconPad, iconPad, iconPad)
        }
        val trackLp = dragTrack.layoutParams
        if (trackLp.height != buttonSize) {
            trackLp.height = buttonSize
            dragTrack.layoutParams = trackLp
        }
    }
    val handle = FrameLayout(ctx).apply {
        contentDescription = ctx.getString(R.string.work_restore)
        background = handleSurface
        isFocusable = true
        setOnTouchListener(onDrag)
        addView(handleMark, FrameLayout.LayoutParams(dp(16), dp(16), Gravity.CENTER))
        visibility = View.GONE
        if (android.os.Build.VERSION.SDK_INT >= 29) {
            addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
                systemGestureExclusionRects = listOf(android.graphics.Rect(0, 0, width, height))
            }
        }
    }

    fun alignHandle(right: Boolean) {
        handleMark.rotation = if (right) 90f else -90f
        val r = dp(15).toFloat()
        handleSurface.cornerRadii = if (right) floatArrayOf(r, r, 0f, 0f, 0f, 0f, r, r)
            else floatArrayOf(0f, 0f, r, r, r, r, 0f, 0f)
        handle.invalidate()
    }

    fun applyColors(colors: OverlayColors, active: Boolean) {
        for (button in listOf(back, fullscreen, collapse, close)) button.setColorFilter(colors.muted)
        grip.setColor(if (active) colors.accentInk else colors.muted)
        grip.alpha = if (active) 255 else 110
        handleSurface.setColor(if (active) colors.accentInk else colors.surface)
        handleSurface.setStroke(dp(1), (colors.muted and 0x00ffffff) or 0x40000000)
        handleMark.setColorFilter(if (active) colors.surface else colors.muted)
    }

    companion object {
        fun fitDimension(size: Int, limit: Int) = minOf(size, limit.coerceAtLeast(1))
    }
}
