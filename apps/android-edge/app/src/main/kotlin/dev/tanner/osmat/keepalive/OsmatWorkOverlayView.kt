package dev.tanner.osmat.keepalive

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.text.TextUtils
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import dev.tanner.osmat.MainActivity
import kotlin.math.abs

/**
 * Android `WindowManager` View Host for [OsmatWorkOverlayManager].
 * Renders the draggable compact live pill and expandable mini process card without stealing focus.
 *
 * Author: Tanner
 */
internal class OsmatWorkOverlayView(
    private val prefsName: String,
    private val keyPosX: String,
    private val keyPosY: String,
    private val onAbort: () -> Unit,
    private val onToggleExpand: () -> Unit,
) {
    private var windowManager: WindowManager? = null
    private var windowParams: WindowManager.LayoutParams? = null
    private var overlayRoot: LinearLayout? = null
    private var pillContainer: LinearLayout? = null
    private var pillDotView: View? = null
    private var pillStatusText: TextView? = null
    private var pillTimerText: TextView? = null
    private var pillStopBtn: TextView? = null
    private var cardContainer: LinearLayout? = null
    private var cardDotView: View? = null
    private var cardTitleText: TextView? = null
    private var cardTimerText: TextView? = null
    private var cardStepsList: LinearLayout? = null
    private var cardSnippetText: TextView? = null
    private var cardStopBtn: TextView? = null

    val isAttached: Boolean
        get() = overlayRoot != null

    fun setStealthInvisible(hidden: Boolean) {
        runCatching {
            val root = overlayRoot ?: return
            root.visibility = if (hidden) View.INVISIBLE else View.VISIBLE
            val lp = windowParams ?: return
            val nextFlags = if (hidden) {
                lp.flags or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
            } else {
                lp.flags and WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE.inv()
            }
            if (nextFlags != lp.flags) {
                lp.flags = nextFlags
                windowManager?.updateViewLayout(root, lp)
            }
        }
    }

    @SuppressLint("ClickableViewAccessibility")
    fun ensureAttached(ctx: Context, initiallyHidden: Boolean) {
        if (overlayRoot != null) return
        val wm = ctx.getSystemService(Context.WINDOW_SERVICE) as? WindowManager ?: return
        windowManager = wm
        val dark = isDarkMode(ctx)
        val bgColor = if (dark) Color.argb(238, 22, 29, 26) else Color.argb(244, 250, 252, 251)
        val borderColor = if (dark) Color.argb(66, 255, 255, 255) else Color.argb(38, 22, 34, 28)
        val inkColor = if (dark) Color.rgb(241, 245, 243) else Color.rgb(22, 34, 28)
        val mutedColor = if (dark) Color.rgb(156, 173, 165) else Color.rgb(92, 110, 101)
        val accentBg = if (dark) Color.argb(56, 220, 68, 76) else Color.argb(26, 201, 56, 66)
        val accentRed = if (dark) Color.rgb(248, 113, 113) else Color.rgb(201, 56, 66)
        val primaryBg = if (dark) Color.rgb(45, 138, 98) else Color.rgb(34, 116, 82)

        val root = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            visibility = if (initiallyHidden) View.INVISIBLE else View.VISIBLE
        }

        val pill = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(ctx, 12), dp(ctx, 8), dp(ctx, 8), dp(ctx, 8))
            elevation = dp(ctx, 8).toFloat()
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(ctx, 22).toFloat()
                setColor(bgColor)
                setStroke(dp(ctx, 1), borderColor)
            }
        }
        val pDot = View(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(dp(ctx, 8), dp(ctx, 8)).apply { marginEnd = dp(ctx, 8) }
        }
        val pStatus = TextView(ctx).apply {
            setTextColor(inkColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            maxWidth = dp(ctx, 152)
        }
        val pTimer = TextView(ctx).apply {
            setTextColor(mutedColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            typeface = Typeface.MONOSPACE
            setPadding(dp(ctx, 7), 0, dp(ctx, 8), 0)
        }
        val pStop = TextView(ctx).apply {
            text = "■"
            gravity = Gravity.CENTER
            setTextColor(accentRed)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 10f)
            layoutParams = LinearLayout.LayoutParams(dp(ctx, 26), dp(ctx, 26))
            background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(accentBg) }
            setOnClickListener {
                performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
                onAbort()
            }
        }
        pill.addView(pDot); pill.addView(pStatus); pill.addView(pTimer); pill.addView(pStop)

        val card = LinearLayout(ctx).apply {
            orientation = LinearLayout.VERTICAL
            visibility = View.GONE
            setPadding(dp(ctx, 14), dp(ctx, 12), dp(ctx, 14), dp(ctx, 12))
            elevation = dp(ctx, 10).toFloat()
            layoutParams = LinearLayout.LayoutParams(dp(ctx, 286), LinearLayout.LayoutParams.WRAP_CONTENT)
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(ctx, 18).toFloat()
                setColor(bgColor)
                setStroke(dp(ctx, 1), borderColor)
            }
        }
        val header = LinearLayout(ctx).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        val cDot = View(ctx).apply {
            layoutParams = LinearLayout.LayoutParams(dp(ctx, 8), dp(ctx, 8)).apply { marginEnd = dp(ctx, 8) }
        }
        val cTitle = TextView(ctx).apply {
            setTextColor(inkColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        val cTimer = TextView(ctx).apply {
            setTextColor(mutedColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            typeface = Typeface.MONOSPACE
            setPadding(dp(ctx, 6), 0, dp(ctx, 8), 0)
        }
        val collapseBtn = TextView(ctx).apply {
            text = "收起"
            setTextColor(mutedColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            setPadding(dp(ctx, 8), dp(ctx, 4), dp(ctx, 6), dp(ctx, 4))
            setOnClickListener { onToggleExpand() }
        }
        header.addView(cDot); header.addView(cTitle); header.addView(cTimer); header.addView(collapseBtn)

        val stepsList = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPadding(0, dp(ctx, 8), 0, dp(ctx, 4)) }
        val stepsScroll = ScrollView(ctx).apply {
            isVerticalScrollBarEnabled = false
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
            addView(stepsList)
        }
        val snippet = TextView(ctx).apply {
            setTextColor(mutedColor); setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            maxLines = 2; ellipsize = TextUtils.TruncateAt.END
            setPadding(0, dp(ctx, 4), 0, dp(ctx, 8)); visibility = View.GONE
        }
        val footer = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.END; setPadding(0, dp(ctx, 6), 0, 0)
        }
        val cStop = TextView(ctx).apply {
            text = "停止任务"; setTextColor(accentRed); setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            setPadding(dp(ctx, 12), dp(ctx, 6), dp(ctx, 12), dp(ctx, 6))
            background = GradientDrawable().apply { cornerRadius = dp(ctx, 14).toFloat(); setColor(accentBg) }
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                marginEnd = dp(ctx, 8)
            }
            setOnClickListener {
                performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
                onAbort()
            }
        }
        val openAppBtn = TextView(ctx).apply {
            text = "返回 Osmat"; setTextColor(Color.WHITE); setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            setPadding(dp(ctx, 12), dp(ctx, 6), dp(ctx, 12), dp(ctx, 6))
            background = GradientDrawable().apply { cornerRadius = dp(ctx, 14).toFloat(); setColor(primaryBg) }
            setOnClickListener { openMainApp(ctx) }
        }
        footer.addView(cStop); footer.addView(openAppBtn)
        card.addView(header); card.addView(stepsScroll); card.addView(snippet); card.addView(footer)
        root.addView(pill); root.addView(card)

        val prefs = ctx.getSharedPreferences(prefsName, Context.MODE_PRIVATE)
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
            @Suppress("DEPRECATION") WindowManager.LayoutParams.TYPE_PHONE
        }
        val params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            type,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
                (if (initiallyHidden) WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE else 0),
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            val dm = ctx.resources.displayMetrics
            val clamped = OsmatWorkOverlayManager.clampOverlayPosition(
                x = prefs.getInt(keyPosX, dp(ctx, 14)),
                y = prefs.getInt(keyPosY, dp(ctx, 88)),
                viewWidthPx = dp(ctx, 196),
                viewHeightPx = dp(ctx, 48),
                screenWidthPx = dm.widthPixels,
                screenHeightPx = dm.heightPixels,
                topMinPx = dp(ctx, 24),
                edgeMarginPx = dp(ctx, 8),
            )
            x = clamped.first
            y = clamped.second
        }

        val dragListener = createDragTouchListener(ctx, params)
        pill.setOnTouchListener(dragListener)
        header.setOnTouchListener(dragListener)

        runCatching {
            wm.addView(root, params)
            windowParams = params
            overlayRoot = root; pillContainer = pill; pillDotView = pDot; pillStatusText = pStatus
            pillTimerText = pTimer; pillStopBtn = pStop; cardContainer = card; cardDotView = cDot
            cardTitleText = cTitle; cardTimerText = cTimer; cardStepsList = stepsList
            cardSnippetText = snippet; cardStopBtn = cStop
        }.onFailure { err ->
            Log.w(TAG, "Unable to attach floating work overlay", err)
        }
    }

    fun render(ctx: Context, snap: OsmatWorkOverlayManager.OverlaySnapshot, expanded: Boolean) {
        if (overlayRoot == null) return
        val dotColor = when (snap.phase) {
            OsmatWorkOverlayManager.RunPhase.RUNNING -> Color.rgb(45, 138, 98)
            OsmatWorkOverlayManager.RunPhase.APPROVAL -> Color.rgb(217, 119, 6)
            OsmatWorkOverlayManager.RunPhase.COMPLETED -> Color.rgb(22, 163, 74)
            OsmatWorkOverlayManager.RunPhase.FAILED -> Color.rgb(220, 38, 38)
            OsmatWorkOverlayManager.RunPhase.IDLE -> Color.GRAY
        }
        val dotBg = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(dotColor) }
        val elapsedStr = if (snap.startedAtMs > 0L) {
            OsmatWorkOverlayManager.formatOverlayElapsed((System.currentTimeMillis() - snap.startedAtMs) / 1000L)
        } else ""
        val canAbort = !snap.isRemote && (snap.phase == OsmatWorkOverlayManager.RunPhase.RUNNING || snap.phase == OsmatWorkOverlayManager.RunPhase.APPROVAL)

        pillContainer?.visibility = if (expanded) View.GONE else View.VISIBLE
        cardContainer?.visibility = if (expanded) View.VISIBLE else View.GONE
        clampAttachedWindow(ctx, expanded)
        pillDotView?.background = dotBg
        pillStatusText?.text = snap.statusLabel.ifBlank { snap.title }
        pillTimerText?.text = elapsedStr
        pillStopBtn?.visibility = if (canAbort) View.VISIBLE else View.GONE

        if (!expanded) return
        cardDotView?.background = dotBg.constantState?.newDrawable() ?: dotBg
        cardTitleText?.text = snap.title
        cardTimerText?.text = elapsedStr
        cardStopBtn?.visibility = if (canAbort) View.VISIBLE else View.GONE

        val list = cardStepsList ?: return
        list.removeAllViews()
        val dark = isDarkMode(ctx)
        val rowInk = if (dark) Color.rgb(226, 232, 229) else Color.rgb(30, 46, 38)
        val rowMuted = if (dark) Color.rgb(148, 163, 155) else Color.rgb(100, 116, 108)
        val shownSteps = snap.steps.takeLast(6)
        if (shownSteps.isEmpty()) {
            list.addView(TextView(ctx).apply {
                text = snap.statusLabel.ifBlank { "正在处理中…" }
                setTextColor(rowInk); setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                setPadding(0, dp(ctx, 2), 0, dp(ctx, 2))
            })
        } else {
            for (step in shownSteps) {
                val row = LinearLayout(ctx).apply {
                    orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL
                    setPadding(0, dp(ctx, 3), 0, dp(ctx, 3))
                }
                val stColor = when (step.status) {
                    "running" -> Color.rgb(45, 138, 98)
                    "failed", "blocked" -> Color.rgb(220, 38, 38)
                    else -> rowMuted
                }
                val stTag = when (step.status) {
                    "running" -> "进行中"; "failed" -> "失败"; "blocked" -> "拦截"; else -> "完成"
                }
                row.addView(TextView(ctx).apply {
                    text = step.label
                    setTextColor(if (step.status == "running") rowInk else rowMuted)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                    maxLines = 1; ellipsize = TextUtils.TruncateAt.END
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                })
                row.addView(TextView(ctx).apply {
                    text = stTag; setTextColor(stColor); setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
                    setPadding(dp(ctx, 8), 0, 0, 0)
                })
                list.addView(row)
            }
        }
        cardSnippetText?.apply {
            text = snap.previewSnippet
            visibility = if (snap.previewSnippet.isNotBlank()) View.VISIBLE else View.GONE
        }
    }

    fun detach() {
        val view = overlayRoot ?: return
        windowParams = null
        overlayRoot = null; pillContainer = null; pillDotView = null; pillStatusText = null
        pillTimerText = null; pillStopBtn = null; cardContainer = null; cardDotView = null
        cardTitleText = null; cardTimerText = null; cardStepsList = null
        cardSnippetText = null; cardStopBtn = null
        runCatching { windowManager?.removeViewImmediate(view) }
    }

    private fun clampAttachedWindow(ctx: Context, expanded: Boolean) {
        val root = overlayRoot ?: return
        val lp = windowParams ?: return
        val dm = ctx.resources.displayMetrics
        val estW = if (expanded) dp(ctx, 290) else root.width.takeIf { it > 0 } ?: dp(ctx, 196)
        val estH = if (expanded) dp(ctx, 220) else root.height.takeIf { it > 0 } ?: dp(ctx, 48)
        val clamped = OsmatWorkOverlayManager.clampOverlayPosition(
            x = lp.x,
            y = lp.y,
            viewWidthPx = estW,
            viewHeightPx = estH,
            screenWidthPx = dm.widthPixels,
            screenHeightPx = dm.heightPixels,
            topMinPx = dp(ctx, 24),
            edgeMarginPx = dp(ctx, 8),
        )
        if (clamped.first != lp.x || clamped.second != lp.y) {
            lp.x = clamped.first
            lp.y = clamped.second
            runCatching { windowManager?.updateViewLayout(root, lp) }
        }
    }

    private fun createDragTouchListener(ctx: Context, params: WindowManager.LayoutParams): View.OnTouchListener {
        var initX = 0; var initY = 0; var touchX = 0f; var touchY = 0f; var dragged = false
        val slopPx = dp(ctx, 10)
        return View.OnTouchListener { v, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    initX = params.x; initY = params.y; touchX = ev.rawX; touchY = ev.rawY; dragged = false; true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = (ev.rawX - touchX).toInt(); val dy = (ev.rawY - touchY).toInt()
                    if (abs(dx) > slopPx || abs(dy) > slopPx) dragged = true
                    if (dragged) {
                        val dm = ctx.resources.displayMetrics
                        val curW = overlayRoot?.width?.takeIf { it > 0 } ?: dp(ctx, 196)
                        val curH = overlayRoot?.height?.takeIf { it > 0 } ?: dp(ctx, 48)
                        val clamped = OsmatWorkOverlayManager.clampOverlayPosition(
                            x = initX + dx,
                            y = initY + dy,
                            viewWidthPx = curW,
                            viewHeightPx = curH,
                            screenWidthPx = dm.widthPixels,
                            screenHeightPx = dm.heightPixels,
                            topMinPx = dp(ctx, 24),
                            edgeMarginPx = dp(ctx, 8),
                        )
                        params.x = clamped.first
                        params.y = clamped.second
                        runCatching { overlayRoot?.let { windowManager?.updateViewLayout(it, params) } }
                    }
                    true
                }
                MotionEvent.ACTION_UP -> {
                    if (dragged) {
                        ctx.getSharedPreferences(prefsName, Context.MODE_PRIVATE)
                            .edit().putInt(keyPosX, params.x).putInt(keyPosY, params.y).apply()
                    } else {
                        v.performClick(); onToggleExpand()
                    }
                    true
                }
                else -> false
            }
        }
    }

    private fun openMainApp(ctx: Context) {
        runCatching {
            val intent = Intent(ctx, MainActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT)
            }
            ctx.startActivity(intent)
        }
    }

    private fun dp(ctx: Context, v: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), ctx.resources.displayMetrics).toInt()

    private fun isDarkMode(ctx: Context): Boolean =
        (ctx.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES

    companion object {
        private const val TAG = "OsmatWorkOverlayView"
    }
}
