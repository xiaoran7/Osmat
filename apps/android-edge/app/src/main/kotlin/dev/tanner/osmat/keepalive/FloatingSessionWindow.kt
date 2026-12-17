package dev.tanner.osmat.keepalive

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.WebView
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import dev.tanner.osmat.MainActivity
import dev.tanner.osmat.R
import kotlin.math.roundToInt

internal class FloatingSessionWindow(
    private val owner: MainActivity,
    private val browser: WebView,
    private val session: String,
    private val onBack: () -> Unit,
) {
    private val parent = browser.parent as FrameLayout
    private val originalLayout = browser.layoutParams
    private val manager = owner.applicationContext.getSystemService(WindowManager::class.java)
    private val density = owner.resources.displayMetrics.density
    private fun dp(value: Int) = (value * density).roundToInt()
    private val dark = owner.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
    private val ink = if (dark) Color.rgb(234, 239, 246) else Color.rgb(40, 53, 70)
    private var preferredHeight = 0
    private val params = WindowManager.LayoutParams(
        1, ViewGroup.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
        WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED,
        PixelFormat.TRANSLUCENT,
    ).apply {
        gravity = Gravity.TOP or Gravity.START
        softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE
        title = "Osmat Session"
    }
    private val root = object : LinearLayout(owner) {
        override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
            val height = minOf(preferredHeight, MeasureSpec.getSize(heightMeasureSpec))
            super.onMeasure(widthMeasureSpec, MeasureSpec.makeMeasureSpec(height, MeasureSpec.EXACTLY))
        }

        override fun dispatchKeyEvent(event: KeyEvent): Boolean {
            if (event.keyCode != KeyEvent.KEYCODE_BACK) return super.dispatchKeyEvent(event)
            if (event.action == KeyEvent.ACTION_UP && !event.isCanceled) {
                browser.evaluateJavascript("Boolean(window.__osmatHandleAndroidBack?.())") { handled ->
                    if (isAttachedToWindow && handled != "true") onBack()
                }
            }
            return true
        }

        override fun onConfigurationChanged(newConfig: Configuration) {
            super.onConfigurationChanged(newConfig)
            post { if (isAttachedToWindow) resize() }
        }
    }.apply {
        orientation = LinearLayout.VERTICAL
        background = GradientDrawable().apply {
            cornerRadius = dp(20).toFloat()
            setColor(if (dark) Color.rgb(24, 30, 39) else Color.rgb(247, 249, 252))
        }
        clipToOutline = true
        elevation = dp(12).toFloat()
    }

    private fun resize() {
        val metrics = owner.resources.displayMetrics
        val width = metrics.widthPixels
        val height = metrics.heightPixels
        params.width = (width - dp(20)).coerceIn(1, dp(580))
        preferredHeight = (height * 0.75f).roundToInt().coerceIn(1, dp(780))
        params.x = (width - params.width) / 2
        params.y = (height - preferredHeight) / 3
        if (root.isAttachedToWindow) manager.updateViewLayout(root, params)
    }

    private fun action(label: Int, click: () -> Unit) = TextView(owner).apply {
        setText(label)
        textSize = 14f
        setTextColor(ink)
        gravity = Gravity.CENTER
        layoutParams = LinearLayout.LayoutParams(dp(74), dp(44))
        setOnClickListener { click() }
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun toolbar() = LinearLayout(owner).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        addView(action(R.string.work_back, onBack))
        addView(FrameLayout(owner).apply {
            contentDescription = owner.getString(R.string.work_move)
            addView(View(owner).apply {
                background = GradientDrawable().apply {
                    cornerRadius = dp(2).toFloat()
                    setColor(if (dark) Color.rgb(99, 110, 124) else Color.rgb(178, 189, 202))
                }
            }, FrameLayout.LayoutParams(dp(40), dp(4), Gravity.CENTER))
            var offsetX = 0f
            var offsetY = 0f
            setOnTouchListener { _, event ->
                when (event.actionMasked) {
                    MotionEvent.ACTION_DOWN -> {
                        offsetX = event.rawX - params.x
                        offsetY = event.rawY - params.y
                    }
                    MotionEvent.ACTION_MOVE -> {
                        val bounds = resources.displayMetrics
                        params.x = (event.rawX - offsetX).roundToInt().coerceIn(0, (bounds.widthPixels - params.width).coerceAtLeast(0))
                        params.y = (event.rawY - offsetY).roundToInt().coerceIn(0, (bounds.heightPixels - root.height).coerceAtLeast(0))
                        manager.updateViewLayout(root, params)
                    }
                }
                true
            }
        }, LinearLayout.LayoutParams(0, dp(44), 1f))
        addView(action(R.string.work_fullscreen) {
            owner.startActivity(Intent(owner, MainActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            })
        })
    }

    fun show() {
        resize()
        root.addView(toolbar())
        manager.addView(root, params)
        parent.removeView(browser)
        root.addView(browser, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        browser.onResume()
        browser.requestFocus()
        browser.post { if (browser.parent === root) owner.openOverlaySession(session) }
    }

    fun hideForCapture(hidden: Boolean) {
        if (!root.isAttachedToWindow) return
        root.visibility = if (hidden) View.INVISIBLE else View.VISIBLE
        val mask = WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
        params.flags = if (hidden) params.flags or mask else params.flags and mask.inv()
        manager.updateViewLayout(root, params)
    }

    fun close() {
        if (browser.parent === root) root.removeView(browser)
        if (browser.parent == null) parent.addView(browser, originalLayout)
        if (root.isAttachedToWindow) manager.removeViewImmediate(root)
        owner.pushSafeAreaInsetsToWebView()
        parent.requestApplyInsets()
    }
}
