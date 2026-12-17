package dev.tanner.osmat.keepalive

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Rect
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
import android.view.ViewConfiguration
import android.view.WindowInsets
import android.view.WindowManager
import android.widget.ImageButton
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import dev.tanner.osmat.MainActivity
import dev.tanner.osmat.R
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
    private val onAbort: (String) -> Unit,
    private val onDecision: (OsmatWorkOverlayManager.OverlaySnapshot, Boolean) -> Unit,
    private val onSelect: (OsmatWorkOverlayManager.OverlaySnapshot) -> Boolean,
    private val onClose: () -> Unit,
    private val onToggleExpand: () -> Unit,
) {
    private var windowManager: WindowManager? = null
    private var windowParams: WindowManager.LayoutParams? = null
    private var overlayRoot: FrameLayout? = null
    private var controls: WorkOverlayControls? = null
    private val motion = WorkOverlayMotion()
    private var pillContainer: LinearLayout? = null
    private var pillDotView: View? = null
    private var pillStatusText: TextView? = null
    private var pillTimerText: TextView? = null
    private var handle: LinearLayout? = null
    private var dock = Dock.NONE
    private var anchorX = 0
    private var anchorY = 0
    private var dragging = false
    private var expanded = false
    private var lastRender: OsmatWorkOverlayManager.OverlaySnapshot? = null
    private var startedAtMs = 0L
    private var cardContainer: LinearLayout? = null
    private var cardDotView: View? = null
    private var cardTitleText: TextView? = null
    private var cardTimerText: TextView? = null
    private var cardStepsList: LinearLayout? = null
    private var cardSnippetText: TextView? = null
    private var cardStopBtn: TextView? = null
    private var cardOpenBtn: TextView? = null
    private var cardAllowBtn: TextView? = null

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
        val primaryBg = Color.rgb(34, 116, 82)
        val widgets = WorkOverlayControls(ctx, prefsName, inkColor, mutedColor) { openConversation(ctx, it) }
        controls = widgets

        fun closeButton() = ImageButton(ctx).apply {
            contentDescription = ctx.getString(R.string.work_close)
            setImageResource(R.drawable.ic_work_close)
            setColorFilter(inkColor)
            background = null
            layoutParams = LinearLayout.LayoutParams(dp(ctx, 40), dp(ctx, 40))
            setPadding(dp(ctx, 10), dp(ctx, 10), dp(ctx, 10), dp(ctx, 10))
            setOnClickListener { onClose() }
        }
        val root = object : FrameLayout(ctx) {
            override fun onInterceptTouchEvent(event: MotionEvent): Boolean =
                (event.actionMasked == MotionEvent.ACTION_DOWN && (0 until childCount).count { getChildAt(it).visibility == View.VISIBLE } > 1)
                    || super.onInterceptTouchEvent(event)

            override fun onConfigurationChanged(newConfig: Configuration) {
                super.onConfigurationChanged(newConfig)
                post { fitContent(ctx) }
            }
        }.apply {
            visibility = if (initiallyHidden) View.INVISIBLE else View.VISIBLE
            addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
                if (!dragging) clampAttachedWindow(ctx)
            }
            setOnApplyWindowInsetsListener { _, insets ->
                post { fitContent(ctx) }
                insets
            }
        }

        val pill = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(ctx, 14), dp(ctx, 2), dp(ctx, 2), dp(ctx, 2))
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
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            maxWidth = dp(ctx, 152)
        }
        val pTimer = TextView(ctx).apply {
            setTextColor(mutedColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            typeface = Typeface.MONOSPACE
            setPadding(dp(ctx, 8), 0, 0, 0)
        }
        val more = ImageView(ctx).apply {
            setImageResource(R.drawable.ic_work_expand)
            setColorFilter(mutedColor)
            contentDescription = ctx.getString(R.string.work_details)
            layoutParams = LinearLayout.LayoutParams(dp(ctx, 16), dp(ctx, 16)).apply { marginStart = dp(ctx, 6) }
        }
        pill.addView(pDot); pill.addView(pStatus); pill.addView(pTimer); pill.addView(more); pill.addView(closeButton())
        val tab = LinearLayout(ctx).apply {
            contentDescription = ctx.getString(R.string.work_restore)
            gravity = Gravity.CENTER
            visibility = View.GONE
            layoutParams = LinearLayout.LayoutParams(dp(ctx, 28), dp(ctx, 56))
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
                    systemGestureExclusionRects = listOf(Rect(0, 0, width, height))
                }
            }
            background = GradientDrawable().apply {
                cornerRadius = dp(ctx, 10).toFloat()
                setColor(bgColor)
                setStroke(dp(ctx, 1), borderColor)
            }
            addView(View(ctx).apply {
                layoutParams = LinearLayout.LayoutParams(dp(ctx, 4), dp(ctx, 26))
            })
        }

        val card = object : LinearLayout(ctx) {
            override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
                super.onMeasure(widthMeasureSpec, widgets.heightSpec(screenBounds(ctx)))
            }
        }.apply {
            orientation = LinearLayout.VERTICAL
            visibility = View.GONE
            setPadding(dp(ctx, 14), dp(ctx, 4), dp(ctx, 10), dp(ctx, 12))
            elevation = dp(ctx, 10).toFloat()
            layoutParams = FrameLayout.LayoutParams(widgets.width(screenBounds(ctx)), FrameLayout.LayoutParams.WRAP_CONTENT)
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
            setText(R.string.work_collapse)
            minimumHeight = dp(ctx, 40)
            gravity = Gravity.CENTER
            setTextColor(mutedColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            setPadding(dp(ctx, 8), dp(ctx, 4), dp(ctx, 6), dp(ctx, 4))
            setOnClickListener { performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK); onToggleExpand() }
        }
        header.addView(cDot); header.addView(cTitle); header.addView(cTimer); header.addView(collapseBtn); header.addView(closeButton())

        val stepsList = LinearLayout(ctx).apply { orientation = LinearLayout.VERTICAL; setPadding(0, dp(ctx, 8), 0, dp(ctx, 4)) }
        val stepsScroll = ScrollView(ctx).apply {
            isVerticalScrollBarEnabled = false
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            addView(stepsList)
        }
        val snippet = TextView(ctx).apply {
            setTextColor(mutedColor); setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            maxLines = 12; ellipsize = TextUtils.TruncateAt.END
            setLineSpacing(dp(ctx, 2).toFloat(), 1f)
            setPadding(0, dp(ctx, 4), 0, dp(ctx, 8)); visibility = View.GONE
        }
        val footer = LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL; gravity = Gravity.END; setPadding(0, dp(ctx, 6), 0, 0)
        }
        val cStop = TextView(ctx).apply {
            setText(R.string.work_stop); setTextColor(accentRed); setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            minimumHeight = dp(ctx, 44); gravity = Gravity.CENTER
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            setPadding(dp(ctx, 12), dp(ctx, 6), dp(ctx, 12), dp(ctx, 6))
            background = GradientDrawable().apply { cornerRadius = dp(ctx, 14).toFloat(); setColor(accentBg) }
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                marginEnd = dp(ctx, 8)
            }
            filterTouchesWhenObscured = true
        }
        val allow = TextView(ctx).apply {
            setText(R.string.work_allow_once)
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            minimumHeight = dp(ctx, 44)
            gravity = Gravity.CENTER
            setPadding(dp(ctx, 12), dp(ctx, 6), dp(ctx, 12), dp(ctx, 6))
            background = GradientDrawable().apply { cornerRadius = dp(ctx, 14).toFloat(); setColor(primaryBg) }
            filterTouchesWhenObscured = true
            visibility = View.GONE
        }
        val openAppBtn = TextView(ctx).apply {
            setText(R.string.work_open); setTextColor(inkColor); setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            minimumHeight = dp(ctx, 44); gravity = Gravity.CENTER_VERTICAL or Gravity.START
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            setPadding(0, dp(ctx, 6), dp(ctx, 4), dp(ctx, 6))
            setOnClickListener { lastRender?.let { openConversation(ctx, it) } }
        }
        footer.addView(openAppBtn, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
            marginEnd = dp(ctx, 8)
        })
        footer.addView(cStop); footer.addView(allow)
        footer.addView(widgets.resizeHandle(card, { screenBounds(ctx) }, { fitContent(ctx) }))
        card.addView(header); card.addView(widgets.strip); card.addView(stepsScroll); card.addView(footer)
        root.addView(pill); root.addView(card); root.addView(tab)

        val prefs = ctx.getSharedPreferences(prefsName, Context.MODE_PRIVATE)
        dock = Dock.entries.firstOrNull { it.name == prefs.getString(KEY_DOCK, null) } ?: Dock.NONE
        anchorX = prefs.getInt(keyPosX, dp(ctx, 14))
        anchorY = prefs.getInt(keyPosY, dp(ctx, 88))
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
            gravity = Gravity.TOP or Gravity.LEFT
            x = anchorX
            y = anchorY
        }

        val dragListener = createDragTouchListener(ctx, params)
        pill.setOnTouchListener(dragListener)
        header.setOnTouchListener(dragListener)
        tab.setOnTouchListener(dragListener)
        pill.setOnClickListener { it.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK); onToggleExpand() }
        header.setOnClickListener { lastRender?.let { openConversation(ctx, it) } }
        tab.setOnClickListener { it.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK); setDock(ctx, Dock.NONE) }

        runCatching {
            wm.addView(root, params)
            windowParams = params
            overlayRoot = root; pillContainer = pill; pillDotView = pDot; pillStatusText = pStatus
            pillTimerText = pTimer; handle = tab; cardContainer = card; cardDotView = cDot
            cardTitleText = cTitle; cardTimerText = cTimer; cardStepsList = stepsList
            cardSnippetText = snippet; cardStopBtn = cStop; cardAllowBtn = allow; cardOpenBtn = openAppBtn
        }.onFailure { err ->
            Log.w(TAG, "Unable to attach floating work overlay", err)
        }
    }

    fun render(ctx: Context, snap: OsmatWorkOverlayManager.OverlaySnapshot, expanded: Boolean,
               choices: List<OsmatWorkOverlayManager.OverlaySnapshot>) {
        if (overlayRoot == null) return
        controls?.sessions(snap, choices)
        val previous = lastRender
        lastRender = snap
        if (previous != null && this.expanded == expanded &&
            previous.previewSnippet.isBlank() == snap.previewSnippet.isBlank() &&
            previous.copy(previewSnippet = snap.previewSnippet) == snap) {
            if (expanded && snap.approval == null) cardSnippetText?.text = snap.previewSnippet
            return
        }
        val dotColor = when (snap.phase) {
            OsmatWorkOverlayManager.RunPhase.RUNNING -> Color.rgb(45, 138, 98)
            OsmatWorkOverlayManager.RunPhase.APPROVAL -> Color.rgb(217, 119, 6)
            OsmatWorkOverlayManager.RunPhase.SYNCING -> Color.rgb(120, 133, 147)
            OsmatWorkOverlayManager.RunPhase.COMPLETED -> Color.rgb(22, 163, 74)
            OsmatWorkOverlayManager.RunPhase.FAILED -> Color.rgb(220, 38, 38)
            OsmatWorkOverlayManager.RunPhase.IDLE -> Color.GRAY
        }
        val dotBg = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(dotColor) }
        val syncing = snap.phase == OsmatWorkOverlayManager.RunPhase.SYNCING
        val running = snap.phase == OsmatWorkOverlayManager.RunPhase.RUNNING
        startedAtMs = if (running) snap.startedAtMs else 0L
        val timerVisibility = if (startedAtMs > 0) View.VISIBLE else View.GONE
        pillTimerText?.visibility = timerVisibility
        cardTimerText?.visibility = timerVisibility
        val approval = snap.approval.takeIf { snap.phase == OsmatWorkOverlayManager.RunPhase.APPROVAL }
        val canAbort = !snap.isRemote && running

        this.expanded = expanded
        showCurrentMode()
        updateTimer()
        handle?.getChildAt(0)?.background = GradientDrawable().apply {
            cornerRadius = dp(ctx, 2).toFloat()
            setColor(dotColor)
        }
        pillDotView?.background = dotBg
        val status = snap.statusLabel.ifBlank {
            ctx.getString(if (snap.previewSnippet.isBlank()) R.string.work_processing else R.string.work_replying)
        }
        val heading = when {
            approval == null -> status
            snap.submitting -> ctx.getString(R.string.work_submitting)
            approval.tool.isBlank() -> ctx.getString(R.string.work_waiting)
            else -> ctx.getString(R.string.work_approval_title, OsmatWorkOverlayManager.humanizeOverlayTool(approval.tool))
        }
        pillStatusText?.text = heading
        pillContainer?.contentDescription = listOf(snap.title, heading, ctx.getString(R.string.work_details)).joinToString(", ")

        if (!expanded) return
        cardDotView?.background = dotBg.constantState?.newDrawable() ?: dotBg
        cardTitleText?.text = snap.title.ifBlank { heading }
        cardTitleText?.contentDescription = "${snap.title}，$heading"
        cardOpenBtn?.apply {
            tag = snap.remoteKey ?: snap.sessionId
            setText(if (tag == null) R.string.work_open else R.string.work_open_session)
        }
        cardStopBtn?.apply {
            visibility = if (canAbort || approval?.canDecline == true) View.VISIBLE else View.GONE
            setText(if (approval != null) R.string.approval_action_deny else R.string.work_stop)
            isEnabled = !snap.submitting
            alpha = if (isEnabled) 1f else 0.5f
            setOnClickListener {
                performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
                if (approval != null) onDecision(snap, false) else snap.activeRunId?.let(onAbort)
            }
        }
        cardAllowBtn?.apply {
            visibility = if (approval?.canApprove == true) View.VISIBLE else View.GONE
            isEnabled = !snap.submitting
            alpha = if (isEnabled) 1f else 0.5f
            setOnClickListener { onDecision(snap, true) }
        }

        val list = cardStepsList ?: return
        if (previous != null && previous.activeRunId != snap.activeRunId && android.animation.ValueAnimator.areAnimatorsEnabled()) {
            list.animate().cancel()
            list.alpha = 0.35f
            list.translationX = dp(ctx, 12).toFloat()
            list.animate().alpha(1f).translationX(0f).setDuration(190).start()
        }
        if (previous?.activeRunId != snap.activeRunId || previous?.approval?.id != approval?.id) {
            (list.parent as? ScrollView)?.scrollTo(0, 0)
        }
        list.removeAllViews()
        val dark = isDarkMode(ctx)
        val rowInk = if (dark) Color.rgb(226, 232, 229) else Color.rgb(30, 46, 38)
        val rowMuted = if (dark) Color.rgb(156, 173, 165) else Color.rgb(79, 97, 89)
        fun addDetail(value: String, primary: Boolean = false) {
            if (value.isBlank()) return
            list.addView(TextView(ctx).apply {
                text = value
                setTextColor(if (primary) rowInk else rowMuted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, if (primary) 14f else 12f)
                maxLines = if (primary) 2 else 1
                ellipsize = TextUtils.TruncateAt.END
                setPadding(0, dp(ctx, 2), 0, dp(ctx, 2))
            })
        }
        if (snap.title.isNotBlank() && snap.title != heading) addDetail(heading, primary = true)
        addDetail(snap.source)
        if (approval != null) {
            val risk = when (approval.risk.lowercase()) {
                "critical", "high" -> R.string.work_risk_high
                "medium" -> R.string.work_risk_medium
                "low" -> R.string.work_risk_low
                else -> null
            }
            if (risk != null) addDetail(ctx.getString(risk))
            list.addView(TextView(ctx).apply {
                text = listOf(approval.reason, approval.target).filter(String::isNotBlank).distinct().joinToString("\n")
                setTextColor(rowInk)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                setPadding(0, dp(ctx, 6), 0, dp(ctx, 4))
            })
            cardSnippetText?.apply {
                list.addView(this)
                visibility = if (snap.approvalFailed) View.VISIBLE else View.GONE
                setText(R.string.work_approval_failed)
            }
            return
        }
        if (syncing) addDetail(ctx.getString(R.string.work_sync_hint))
        addDetail(snap.progress)
        for (step in snap.steps.takeLast(4)) {
            val row = LinearLayout(ctx).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(0, dp(ctx, 3), 0, dp(ctx, 3))
            }
            val stColor = when {
                step.status == "running" && running -> if (dark) Color.rgb(104, 211, 161) else Color.rgb(29, 105, 75)
                step.status == "failed" || step.status == "blocked" -> if (dark) Color.rgb(252, 148, 148) else Color.rgb(178, 38, 48)
                else -> rowMuted
            }
            val stTag = when (step.status) {
                "running" -> if (running) R.string.work_in_progress else R.string.work_previous
                "failed" -> R.string.work_step_failed
                "blocked" -> R.string.work_step_blocked
                "completed" -> R.string.work_step_done
                "pending" -> R.string.work_pending
                "skipped" -> R.string.work_skipped
                else -> R.string.work_previous
            }
            row.addView(TextView(ctx).apply {
                text = step.label
                setTextColor(if (step.status == "running") rowInk else rowMuted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                maxLines = if (step.status == "running") 2 else 1
                ellipsize = TextUtils.TruncateAt.END
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            })
            row.addView(TextView(ctx).apply {
                setText(stTag)
                setTextColor(stColor)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                setPadding(dp(ctx, 8), 0, 0, 0)
            })
            list.addView(row)
        }
        cardSnippetText?.apply {
            list.addView(this)
            text = snap.previewSnippet
            visibility = if (snap.previewSnippet.isNotBlank()) View.VISIBLE else View.GONE
        }
    }

    fun detach() {
        val view = overlayRoot ?: return
        motion.clear()
        for (index in 0 until view.childCount) view.getChildAt(index).animate().cancel()
        controls = null
        dragging = false
        lastRender = null
        windowParams = null
        overlayRoot = null; pillContainer = null; pillDotView = null; pillStatusText = null
        pillTimerText = null; handle = null; cardContainer = null; cardDotView = null
        cardTitleText = null; cardTimerText = null; cardStepsList = null
        cardSnippetText = null; cardStopBtn = null; cardOpenBtn = null; cardAllowBtn = null
        runCatching { windowManager?.removeViewImmediate(view) }
    }

    fun updateTimer() {
        if (dock != Dock.NONE || startedAtMs <= 0L) return
        val label = OsmatWorkOverlayManager.formatOverlayElapsed((System.currentTimeMillis() - startedAtMs) / 1000L)
        if (expanded) cardTimerText?.text = label else pillTimerText?.text = label
    }

    private fun showCurrentMode() {
        val root = overlayRoot ?: return
        val target = when {
            dock != Dock.NONE -> handle
            expanded -> cardContainer
            else -> pillContainer
        } ?: return
        val right = dock == Dock.RIGHT || (dock == Dock.NONE && anchorX > screenBounds(root.context).centerX())
        val modes = listOfNotNull(handle, pillContainer, cardContainer)
        for (mode in modes) {
            val layout = mode.layoutParams as FrameLayout.LayoutParams
            layout.gravity = Gravity.TOP or if (right) Gravity.RIGHT else Gravity.LEFT
        }
        motion.show(target, modes, right, target == cardContainer)
    }

    private fun setDock(ctx: Context, side: Dock) {
        dock = side
        showCurrentMode()
        updateTimer()
        clampAttachedWindow(ctx)
        ctx.getSharedPreferences(prefsName, Context.MODE_PRIVATE).edit()
            .putString(KEY_DOCK, dock.name).putInt(keyPosX, anchorX).putInt(keyPosY, anchorY).apply()
    }

    private fun fitContent(ctx: Context) {
        val card = cardContainer ?: return
        card.layoutParams.width = controls?.width(screenBounds(ctx)) ?: return
        card.requestLayout()
        if (!dragging) clampAttachedWindow(ctx)
    }

    private fun screenBounds(ctx: Context): Rect {
        val manager = windowManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && manager != null) {
            val metrics = manager.currentWindowMetrics
            val bars = metrics.windowInsets.getInsetsIgnoringVisibility(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
            val ime = maxOf(metrics.windowInsets.getInsets(WindowInsets.Type.ime()).bottom,
                overlayRoot?.rootWindowInsets?.getInsets(WindowInsets.Type.ime())?.bottom ?: 0)
            return Rect(metrics.bounds).apply { inset(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime)) }
        }
        val metrics = ctx.resources.displayMetrics
        return Rect(0, 0, metrics.widthPixels, metrics.heightPixels)
    }

    private fun clampAttachedWindow(ctx: Context) {
        val root = overlayRoot ?: return
        val lp = windowParams ?: return
        if (root.width == 0 || root.height == 0) return
        val bounds = screenBounds(ctx)
        val clamped = OsmatWorkOverlayManager.clampOverlayPosition(
            x = if (dragging) lp.x else when (dock) {
                Dock.LEFT -> bounds.left
                Dock.RIGHT -> bounds.right - root.width
                Dock.NONE -> anchorX
            },
            y = if (dragging) lp.y else anchorY,
            viewWidthPx = root.width,
            viewHeightPx = root.height,
            screenWidthPx = bounds.right,
            screenHeightPx = bounds.bottom,
            topMinPx = bounds.top,
            leftMinPx = bounds.left,
            edgeMarginPx = if (!dragging && dock == Dock.NONE) dp(ctx, 8) else 0,
        )
        if (dragging || clamped.first != lp.x || clamped.second != lp.y) {
            lp.x = clamped.first
            lp.y = clamped.second
            runCatching { windowManager?.updateViewLayout(root, lp) }
        }
    }

    private fun createDragTouchListener(ctx: Context, params: WindowManager.LayoutParams): View.OnTouchListener {
        var initX = 0; var initY = 0; var touchX = 0f; var touchY = 0f
        val slopPx = ViewConfiguration.get(ctx).scaledTouchSlop
        return View.OnTouchListener { v, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    if (android.animation.ValueAnimator.areAnimatorsEnabled()) v.animate().scaleX(0.975f).scaleY(0.975f).setDuration(85).start()
                    initX = params.x; initY = params.y; touchX = ev.rawX; touchY = ev.rawY; dragging = false; true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = (ev.rawX - touchX).toInt(); val dy = (ev.rawY - touchY).toInt()
                    if (abs(dx) > slopPx || abs(dy) > slopPx) dragging = true
                    if (dragging) {
                        params.x = initX + dx
                        params.y = initY + dy
                        clampAttachedWindow(ctx)
                    }
                    true
                }
                MotionEvent.ACTION_UP -> {
                    v.animate().scaleX(1f).scaleY(1f).setDuration(135).start()
                    if (dragging) {
                        val root = overlayRoot ?: return@OnTouchListener false
                        val dx = (ev.rawX - touchX).toInt()
                        params.x = initX + dx
                        params.y = initY + (ev.rawY - touchY).toInt()
                        clampAttachedWindow(ctx)
                        dragging = false
                        val bounds = screenBounds(ctx)
                        val side = resolveDock(initX + dx - bounds.left, root.width, bounds.width(), slopPx, dx, dock)
                        if (abs(dx) > slopPx) anchorX = if (side == Dock.RIGHT) bounds.right else params.x
                        anchorY = params.y
                        setDock(ctx, side)
                    } else {
                        v.performClick()
                    }
                    true
                }
                MotionEvent.ACTION_CANCEL -> {
                    v.animate().scaleX(1f).scaleY(1f).setDuration(135).start()
                    dragging = false
                    clampAttachedWindow(ctx)
                    true
                }
                else -> false
            }
        }
    }

    private fun openConversation(ctx: Context, snapshot: OsmatWorkOverlayManager.OverlaySnapshot) {
        if (onSelect(snapshot)) return
        val sessionKey = snapshot.remoteKey ?: snapshot.sessionId
        runCatching {
            val intent = Intent(ctx, MainActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT)
                if (!sessionKey.isNullOrEmpty()) putExtra(OsmatNotificationHelper.EXTRA_SESSION_ID, sessionKey)
            }
            ctx.startActivity(intent)
        }
    }

    private fun dp(ctx: Context, v: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), ctx.resources.displayMetrics).toInt()

    private fun isDarkMode(ctx: Context): Boolean =
        (ctx.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES

    internal enum class Dock { NONE, LEFT, RIGHT }

    companion object {
        private const val KEY_DOCK = "overlay_dock"
        internal fun resolveDock(left: Int, width: Int, screenWidth: Int, slop: Int, dx: Int, current: Dock): Dock = when {
            abs(dx) <= slop -> current
            dx < 0 && left <= slop -> Dock.LEFT
            dx > 0 && left + width >= screenWidth - slop -> Dock.RIGHT
            else -> Dock.NONE
        }
        private const val TAG = "OsmatWorkOverlayView"
    }
}
