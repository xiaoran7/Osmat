package dev.tanner.osmat.keepalive

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import kotlinx.coroutines.delay
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Native Android Floating Work Overlay Coordinator (`TYPE_APPLICATION_OVERLAY`) for Osmat Edge.
 * Tracks live on-device and optional remote agent runs, renders via [OsmatWorkOverlayView]
 * whenever Osmat moves to background during active work, and temporarily hides itself during
 * Display 0 screenshots so phone automation never captures or taps its own overlay.
 *
 * Author: Tanner
 */
object OsmatWorkOverlayManager {

    private const val PREFS_NAME = "osmat_overlay_prefs"
    private const val KEY_ENABLED = "work_overlay_enabled"
    private const val KEY_POS_X = "overlay_pos_x"
    private const val KEY_POS_Y = "overlay_pos_y"
    private const val MAX_STEPS = 8
    private const val FINISH_DISPLAY_MS = 4_500L
    private const val TICK_INTERVAL_MS = 1_000L

    enum class RunPhase { IDLE, RUNNING, APPROVAL, COMPLETED, FAILED }

    data class OverlayStep(
        val id: String,
        val label: String,
        val status: String,
    )

    data class OverlaySnapshot(
        val phase: RunPhase = RunPhase.IDLE,
        val activeRunId: String? = null,
        val title: String = "Osmat",
        val statusLabel: String = "",
        val previewSnippet: String = "",
        val startedAtMs: Long = 0L,
        val steps: List<OverlayStep> = emptyList(),
        val isRemote: Boolean = false,
    )

    private val json = Json { ignoreUnknownKeys = true }
    private val stateLock = Any()
    private val mainHandler: Handler? by lazy { runCatching { Looper.getMainLooper()?.let(::Handler) }.getOrNull() }
    private val stealthHideDepth = AtomicInteger(0)
    private val tickerRunning = AtomicBoolean(false)

    @Volatile private var appContext: Context? = null
    @Volatile private var appInForeground: Boolean = true
    @Volatile private var expanded: Boolean = false
    @Volatile private var onAbortCallback: (() -> Unit)? = null

    private var localState = OverlaySnapshot()
    private var remoteState = OverlaySnapshot()
    private var finishDismissTask: Runnable? = null

    private val viewHost = OsmatWorkOverlayView(
        prefsName = PREFS_NAME,
        keyPosX = KEY_POS_X,
        keyPosY = KEY_POS_Y,
        onAbort = { onAbortCallback?.invoke() },
        onToggleExpand = {
            expanded = !expanded
            renderOverlayOnMain()
        },
    )

    private val tickRunnable = object : Runnable {
        override fun run() {
            if (!tickerRunning.get()) return
            renderOverlayOnMain()
            mainHandler?.postDelayed(this, TICK_INTERVAL_MS)
        }
    }

    fun isOverlayPermissionGranted(context: Context): Boolean =
        runCatching { Settings.canDrawOverlays(context.applicationContext) }.getOrDefault(false)

    fun isEnabled(context: Context): Boolean =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getBoolean(KEY_ENABLED, true)

    fun setEnabled(context: Context, enabled: Boolean) {
        val ctx = context.applicationContext
        appContext = ctx
        ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit().putBoolean(KEY_ENABLED, enabled).apply()
        if (!enabled) {
            mainHandler?.post { detachOverlayOnMain() }
        } else {
            syncVisibility()
        }
    }

    fun requestOverlayPermission(context: Context): Boolean = runCatching {
        val intent = Intent(
            Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
            Uri.parse("package:${context.packageName}"),
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(intent)
        true
    }.getOrDefault(false)

    fun setAbortHandler(handler: (() -> Unit)?) {
        onAbortCallback = handler
    }

    fun onAppForegroundChanged(context: Context, inForeground: Boolean) {
        appContext = context.applicationContext
        appInForeground = inForeground
        if (inForeground) {
            expanded = false
            mainHandler?.post { detachOverlayOnMain() }
        } else {
            syncVisibility()
        }
    }

    fun onLocalRunStarted(context: Context?, runId: String, startedAtMs: Long = System.currentTimeMillis()) {
        if (context != null) appContext = context.applicationContext
        cancelFinishDismiss()
        synchronized(stateLock) {
            localState = OverlaySnapshot(
                phase = RunPhase.RUNNING,
                activeRunId = runId,
                title = "Osmat 正在工作",
                statusLabel = "正在思考",
                startedAtMs = startedAtMs,
            )
        }
        syncVisibility()
    }

    fun onLocalRunEvent(context: Context?, runId: String, event: String, dataJson: String) {
        if (context != null) appContext = context.applicationContext
        val obj = runCatching { json.parseToJsonElement(dataJson) as? JsonObject }.getOrNull()
        var scheduleDismiss = false
        synchronized(stateLock) {
            val next = reduceLocalEvent(localState, runId, event, obj)
            localState = next
            if (next.phase == RunPhase.COMPLETED || next.phase == RunPhase.FAILED) scheduleDismiss = true
        }
        if (scheduleDismiss) scheduleFinishDismiss(runId)
        syncVisibility()
    }

    fun onLocalRunFinished(context: Context?, runId: String, cancelled: Boolean) {
        if (context != null) appContext = context.applicationContext
        var shouldDismiss = false
        synchronized(stateLock) {
            if (localState.activeRunId == runId && localState.phase != RunPhase.COMPLETED && localState.phase != RunPhase.FAILED) {
                localState = localState.copy(
                    phase = if (cancelled) RunPhase.FAILED else RunPhase.COMPLETED,
                    statusLabel = if (cancelled) "已停止" else "已完成",
                )
                shouldDismiss = true
            }
        }
        if (shouldDismiss) scheduleFinishDismiss(runId)
        syncVisibility()
    }

    fun updateRemoteWorkStatus(
        context: Context,
        active: Boolean,
        title: String,
        step: String,
        startedAtMs: Long,
    ) {
        appContext = context.applicationContext
        synchronized(stateLock) {
            remoteState = if (active) {
                OverlaySnapshot(
                    phase = RunPhase.RUNNING,
                    title = title.trim().ifEmpty { "工作站任务" },
                    statusLabel = step.trim().ifEmpty { "工作站执行中" },
                    startedAtMs = if (startedAtMs > 0L) startedAtMs else System.currentTimeMillis(),
                    isRemote = true,
                )
            } else {
                OverlaySnapshot()
            }
        }
        syncVisibility()
    }

    suspend fun <T> runWithOverlayHidden(block: suspend () -> T): T {
        val depth = stealthHideDepth.incrementAndGet()
        val hadOverlay = viewHost.isAttached
        if (depth == 1 && hadOverlay) {
            setStealthHiddenSync(true)
            delay(65L)
        }
        return try {
            block()
        } finally {
            val remaining = stealthHideDepth.decrementAndGet().coerceAtLeast(0)
            if (remaining == 0 && hadOverlay) setStealthHiddenSync(false)
        }
    }

    internal fun reduceLocalEvent(
        cur: OverlaySnapshot,
        runId: String,
        event: String,
        payload: JsonObject?,
    ): OverlaySnapshot {
        val started = if (cur.startedAtMs > 0L) cur.startedAtMs else System.currentTimeMillis()
        val steps = cur.steps.toMutableList()
        return when (event) {
            "run_start" -> cur.copy(
                phase = RunPhase.RUNNING,
                activeRunId = runId,
                startedAtMs = started,
                statusLabel = "正在思考",
            )
            "tool_start" -> {
                val toolName = payload?.get("toolName")?.jsonPrimitive?.contentOrNull
                    ?: payload?.get("name")?.jsonPrimitive?.contentOrNull
                    ?: "tool"
                val callId = payload?.get("toolCallId")?.jsonPrimitive?.contentOrNull ?: "t_${steps.size}"
                val friendly = humanizeOverlayTool(toolName)
                if (steps.none { it.id == callId }) {
                    steps.add(OverlayStep(callId, friendly, "running"))
                    while (steps.size > MAX_STEPS) steps.removeAt(0)
                }
                cur.copy(phase = RunPhase.RUNNING, activeRunId = runId, startedAtMs = started, statusLabel = friendly, steps = steps)
            }
            "tool_end" -> {
                val callId = payload?.get("toolCallId")?.jsonPrimitive?.contentOrNull.orEmpty()
                val status = payload?.get("status")?.jsonPrimitive?.contentOrNull ?: "completed"
                val idx = steps.indexOfLast { it.id == callId }
                if (idx >= 0) steps[idx] = steps[idx].copy(status = status)
                cur.copy(steps = steps)
            }
            "text_delta" -> {
                val delta = payload?.get("delta")?.jsonPrimitive?.contentOrNull.orEmpty()
                val nextSnippet = (cur.previewSnippet + delta).replace(Regex("\\s+"), " ").trim().takeLast(96)
                val nextStatus = if (cur.statusLabel == "正在思考" || cur.statusLabel.isBlank()) "正在回复" else cur.statusLabel
                cur.copy(phase = RunPhase.RUNNING, statusLabel = nextStatus, previewSnippet = nextSnippet)
            }
            "approval_needed" -> {
                val toolName = payload?.get("toolName")?.jsonPrimitive?.contentOrNull ?: "操作"
                cur.copy(phase = RunPhase.APPROVAL, statusLabel = "需确认 · ${humanizeOverlayTool(toolName)}")
            }
            "approval_resolved" -> cur.copy(phase = RunPhase.RUNNING, statusLabel = "继续执行中")
            "run_done" -> cur.copy(phase = RunPhase.COMPLETED, statusLabel = "已完成")
            "run_error" -> {
                val code = payload?.get("code")?.jsonPrimitive?.contentOrNull.orEmpty()
                cur.copy(phase = RunPhase.FAILED, statusLabel = if (code == "RUN_ABORTED") "已停止" else "执行异常")
            }
            else -> cur
        }
    }

    internal fun humanizeOverlayTool(raw: String): String = when (raw.trim().lowercase()) {
        "phone_screen_observe" -> "观察手机屏幕"
        "phone_act" -> "操作手机界面"
        "phone_launch_app" -> "打开手机应用"
        "phone_assist_read" -> "读取屏幕文字"
        "android_notifications_read" -> "查看手机通知"
        "media_control" -> "控制媒体播放"
        "termux_exec", "bash", "run_command" -> "执行终端命令"
        "web_search" -> "检索网页信息"
        "web_fetch" -> "读取网页内容"
        "read_file" -> "读取文件"
        "write_file", "edit_file" -> "修改文件"
        "dovet_deliver" -> "Dovet 传输"
        else -> raw.trim().ifEmpty { "执行工具" }
    }

    internal fun formatOverlayElapsed(elapsedSec: Long): String {
        val s = elapsedSec.coerceAtLeast(0L)
        return when {
            s < 60L -> "${s}s"
            s < 3600L -> "${s / 60L}m${(s % 60L).toString().padStart(2, '0')}s"
            else -> "${s / 3600L}h${((s % 3600L) / 60L).toString().padStart(2, '0')}m"
        }
    }

    internal fun clampOverlayPosition(
        x: Int,
        y: Int,
        viewWidthPx: Int,
        viewHeightPx: Int,
        screenWidthPx: Int,
        screenHeightPx: Int,
        topMinPx: Int,
        edgeMarginPx: Int,
    ): Pair<Int, Int> {
        val minX = edgeMarginPx.coerceAtLeast(0)
        val maxX = (screenWidthPx - viewWidthPx - edgeMarginPx).coerceAtLeast(minX)
        val minY = topMinPx.coerceAtLeast(0)
        val maxY = (screenHeightPx - viewHeightPx - edgeMarginPx).coerceAtLeast(minY)
        return x.coerceIn(minX, maxX) to y.coerceIn(minY, maxY)
    }

    private fun setStealthHiddenSync(hidden: Boolean) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            viewHost.setStealthInvisible(hidden)
            return
        }
        val handler = mainHandler ?: return
        val latch = CountDownLatch(1)
        handler.post { viewHost.setStealthInvisible(hidden); latch.countDown() }
        runCatching { latch.await(150L, TimeUnit.MILLISECONDS) }
    }

    private fun currentEffectiveSnapshot(): OverlaySnapshot = synchronized(stateLock) {
        if (localState.phase != RunPhase.IDLE) localState else remoteState
    }

    private fun scheduleFinishDismiss(runId: String) {
        cancelFinishDismiss()
        val task = Runnable {
            synchronized(stateLock) {
                if (localState.activeRunId == runId && (localState.phase == RunPhase.COMPLETED || localState.phase == RunPhase.FAILED)) {
                    localState = OverlaySnapshot()
                }
            }
            syncVisibility()
        }
        finishDismissTask = task
        mainHandler?.postDelayed(task, FINISH_DISPLAY_MS)
    }

    private fun cancelFinishDismiss() {
        finishDismissTask?.let { mainHandler?.removeCallbacks(it) }
        finishDismissTask = null
    }

    private fun syncVisibility() {
        val ctx = appContext ?: return
        val snap = currentEffectiveSnapshot()
        val shouldShow = !appInForeground &&
            snap.phase != RunPhase.IDLE &&
            isEnabled(ctx) &&
            isOverlayPermissionGranted(ctx)

        mainHandler?.post {
            if (!shouldShow) {
                detachOverlayOnMain()
            } else {
                viewHost.ensureAttached(ctx, stealthHideDepth.get() > 0)
                renderOverlayOnMain()
                if (snap.phase == RunPhase.RUNNING || snap.phase == RunPhase.APPROVAL) startTickerOnMain() else stopTickerOnMain()
            }
        }
    }

    private fun startTickerOnMain() {
        if (tickerRunning.compareAndSet(false, true)) {
            mainHandler?.postDelayed(tickRunnable, TICK_INTERVAL_MS)
        }
    }

    private fun stopTickerOnMain() {
        tickerRunning.set(false)
        mainHandler?.removeCallbacks(tickRunnable)
    }

    private fun renderOverlayOnMain() {
        val ctx = appContext ?: return
        val snap = currentEffectiveSnapshot()
        if (snap.phase == RunPhase.IDLE) {
            detachOverlayOnMain()
            return
        }
        viewHost.render(ctx, snap, expanded)
    }

    private fun detachOverlayOnMain() {
        stopTickerOnMain()
        viewHost.detach()
    }
}
