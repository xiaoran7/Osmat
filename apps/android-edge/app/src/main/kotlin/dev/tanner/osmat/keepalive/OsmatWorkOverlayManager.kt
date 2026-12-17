package dev.tanner.osmat.keepalive

import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import dev.tanner.osmat.MainActivity
import dev.tanner.osmat.R
import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.push.AgentHubFcmPayloadHandler
import kotlinx.coroutines.delay
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.lang.ref.WeakReference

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
    private const val TICK_INTERVAL_MS = 1_000L

    enum class RunPhase { IDLE, RUNNING, APPROVAL, SYNCING, COMPLETED, FAILED }

    @Serializable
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
        val source: String = "",
        val progress: String = "",
        val remoteKey: String? = null,
        val sessionId: String? = null,
        val approval: WorkApproval? = null,
        val submitting: Boolean = false,
        val approvalFailed: Boolean = false,
    )

    private val json = Json { ignoreUnknownKeys = true }
    private val mainHandler: Handler? by lazy { runCatching { Looper.getMainLooper()?.let(::Handler) }.getOrNull() }
    private val stealthHideDepth = AtomicInteger(0)
    private var appContext: Context? = null
    private var activity = WeakReference<MainActivity>(null)
    private var sessionWindow: FloatingSessionWindow? = null
    @Volatile internal var showingSession = false
        private set
    private var appInForeground = true
    private var expandedRun: String? = null
    private var showTools = true
    private var onAbortCallback: ((String) -> Unit)? = null
    private var runRegistry: AndroidRunRegistry? = null
    private val localRuns = linkedMapOf<String, OverlaySnapshot>()
    private var selectedRun: String? = null
    private val dismissedRuns = mutableSetOf<String>()
    private var displayedRun: String? = null
    @Volatile private var visibleRemoteKey: String? = null
    private fun remoteSnapshot(ctx: Context, work: RemoteWork) = OverlaySnapshot(
                phase = when {
                    work.waiting -> RunPhase.APPROVAL
                    work.running && !work.reconnecting -> RunPhase.RUNNING
                    else -> RunPhase.SYNCING
                },
                activeRunId = work.overlayId,
                title = work.title.takeUnless { it.isBlank() || it == work.hubSessionId } ?: ctx.getString(R.string.work_remote),
                statusLabel = when (work.state) {
                    "waiting" -> ctx.getString(R.string.work_waiting)
                    "waiting_input" -> ctx.getString(R.string.work_input)
                    "network_lost" -> ctx.getString(R.string.work_no_network)
                    "workstation_offline" -> ctx.getString(R.string.work_pc_offline)
                    "auth" -> ctx.getString(R.string.work_sign_in)
                    "offline" -> ctx.getString(R.string.work_reconnecting)
                    "running" -> if (work.reconnecting) ctx.getString(R.string.work_reconnecting)
                        else work.step.ifBlank { ctx.getString(R.string.work_remote_running) }
                    else -> ctx.getString(R.string.work_syncing)
                },
                source = listOf(work.deviceName, work.agent).filter(String::isNotBlank).joinToString(" · "),
                progress = if (work.totalSteps > 0) ctx.getString(R.string.work_plan_progress, work.completedSteps, work.totalSteps) else "",
                steps = work.steps,
                startedAtMs = work.timerStartedAtMs,
                isRemote = true,
                remoteKey = work.key,
                approval = work.approval.takeIf { work.waiting },
                submitting = work.submitting,
                approvalFailed = work.approvalFailed,
            )

    private var suggestedRun: String? = null
    private val remote = RemoteWorkMonitor(
        dismissed = dismissedRuns,
        onChange = { work ->
            suggestedRun = work?.overlayId
            syncVisibility()
        },
        onFinish = { work ->
            appContext?.let { ctx ->
                if (OsmatNotificationHelper.shouldNotifyTask(ctx) &&
                    !AgentHubFcmPayloadHandler.duplicateCompletion(work.key, work.turnId)) {
                    OsmatNotificationHelper.postAlertNotification(
                        ctx, work.title.ifBlank { ctx.getString(R.string.work_remote) },
                        ctx.getString(if (work.failed) R.string.work_failed else R.string.work_done), work.key,
                    )
                }
            }
        },
    )

    private val viewHost = OsmatWorkOverlayView(
        prefsName = PREFS_NAME,
        keyPosX = KEY_POS_X,
        keyPosY = KEY_POS_Y,
        onAbort = { runId -> onAbortCallback?.invoke(runId) },
        onDecision = ::decide,
        onSelect = ::openSessionWindow,
        onClose = {
            displayedRun?.let(dismissedRuns::add)
            expandedRun = null
            remote.publish()
        },
        onToggleExpand = {
            expandedRun = displayedRun.takeUnless { it == expandedRun }
            if (expandedRun != null) selectedRun = expandedRun
            syncVisibility()
        },
    )

    private val tickRunnable = object : Runnable {
        override fun run() {
            if (!viewHost.isAttached) return
            if (!appInForeground && appContext?.let(::isOverlayPermissionGranted) == true) {
                viewHost.updateTimer()
                mainHandler?.postDelayed(this, TICK_INTERVAL_MS)
            } else detachOverlayOnMain()
        }
    }

    internal fun attachActivity(owner: MainActivity) {
        activity = WeakReference(owner)
    }

    internal fun detachActivity(owner: MainActivity) {
        if (activity.get() !== owner) return
        closeSessionWindow()
        activity.clear()
    }

    private fun openSessionWindow(snapshot: OverlaySnapshot): Boolean {
        val owner = activity.get() ?: return false
        val key = snapshot.remoteKey ?: snapshot.sessionId ?: return false
        val browser = owner.floatingBrowser() ?: return false
        if (appInForeground || !isOverlayPermissionGranted(owner) || stealthHideDepth.get() > 0 ||
            owner.getSystemService(KeyguardManager::class.java).isKeyguardLocked) return false
        selectedRun = snapshot.activeRunId
        expandedRun = selectedRun
        val window = FloatingSessionWindow(owner, browser, key, ::closeSessionWindow)
        sessionWindow = window
        showingSession = true
        return try {
            window.show()
            detachOverlayOnMain()
            visibleRemoteKey = snapshot.remoteKey
            true
        } catch (error: RuntimeException) {
            android.util.Log.w("OsmatOverlay", "Unable to show conversation", error)
            closeSessionWindow()
            false
        }
    }

    internal fun closeSessionWindow() {
        val window = sessionWindow ?: return
        sessionWindow = null
        showingSession = false
        visibleRemoteKey = null
        window.close()
        syncVisibility()
    }

    fun isOverlayPermissionGranted(context: Context): Boolean =
        runCatching { Settings.canDrawOverlays(context.applicationContext) }.getOrDefault(false)

    fun isEnabled(context: Context): Boolean =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getBoolean(KEY_ENABLED, true)

    fun setEnabled(context: Context, enabled: Boolean) {
        val ctx = context.applicationContext
        ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit().putBoolean(KEY_ENABLED, enabled).apply()
        mainHandler?.post {
            appContext = ctx
            if (enabled) dismissedRuns.clear()
            remote.publish()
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

    internal fun bind(context: Context, gateway: AgentHubGatewayClient, registry: AndroidRunRegistry) {
        appContext = context.applicationContext
        runRegistry = registry
        onAbortCallback = { runId -> registry.abortRun(runId) }
        remote.bind(gateway)
    }

    internal fun release() {
        runRegistry = null
        onAbortCallback = null
        localRuns.clear()
        remote.bind(null)
        closeSessionWindow()
        dismissedRuns.clear()
        detachOverlayOnMain()
    }

    private fun decide(snapshot: OverlaySnapshot, approved: Boolean) {
        val ctx = appContext ?: return
        val id = snapshot.activeRunId ?: return
        val request = snapshot.approval ?: return
        if (id != displayedRun || expandedRun != id || appInForeground || snapshot.submitting) return
        val locked = ctx.getSystemService(KeyguardManager::class.java)?.isKeyguardLocked != false
        if (approved && ApprovalActionReceiver.shouldBlockApprovalWhileLocked(ApprovalActionReceiver.ACTION_APPROVE, locked)) return
        if (snapshot.remoteKey != null) {
            remote.decide(snapshot.remoteKey, request, approved)
        } else {
            val current = localRuns[id] ?: return
            if (current.approval != request || current.submitting) return
            val found = runRegistry?.resolveApproval(request.id, approved)?.found == true
            localRuns[id] = current.copy(submitting = found, approvalFailed = !found)
            syncVisibility()
        }
    }

    fun onAppForegroundChanged(context: Context, inForeground: Boolean) {
        appContext = context.applicationContext
        appInForeground = inForeground
        if (inForeground) closeSessionWindow()
        remote.setBackground(!inForeground)
    }

    fun setToolActivity(enabled: Boolean) {
        mainHandler?.post {
            showTools = enabled
            syncVisibility()
        }
    }

    fun onLocalRunStarted(runId: String, sessionId: String, startedAtMs: Long) {
        mainHandler?.post {
            localRuns[runId] = OverlaySnapshot(
                phase = RunPhase.RUNNING,
                activeRunId = runId,
                sessionId = sessionId,
                title = appContext?.getString(R.string.work_local).orEmpty(),
                statusLabel = "正在思考",
                startedAtMs = startedAtMs,
            )
            syncVisibility()
        }
    }

    fun onLocalRunEvent(runId: String, event: String, dataJson: String) {
        val obj = runCatching { json.parseToJsonElement(dataJson) as? JsonObject }.getOrNull()
        mainHandler?.post {
            val current = localRuns[runId] ?: return@post
            val next = reduceLocalEvent(current, runId, event, obj)
            if (next == current) return@post
            if (next.phase == RunPhase.COMPLETED || next.phase == RunPhase.FAILED) {
                localRuns.remove(runId)
                val ctx = appContext
                if (ctx != null && obj?.get("code")?.jsonPrimitive?.contentOrNull != "RUN_ABORTED" &&
                    OsmatNotificationHelper.shouldNotifyTask(ctx)) {
                    val preview = obj?.get("text")?.jsonPrimitive?.contentOrNull.orEmpty()
                        .replace(Regex("\\s+"), " ").trim().take(120)
                    val failed = next.phase == RunPhase.FAILED
                    OsmatNotificationHelper.postAlertNotification(
                        ctx, ctx.getString(if (failed) R.string.app_name else R.string.work_reply),
                        if (failed) ctx.getString(R.string.work_failed) else preview.ifBlank { ctx.getString(R.string.work_done) },
                        next.sessionId,
                    )
                }
            } else localRuns[runId] = next
            syncVisibility()
        }
    }

    fun onLocalRunFinished(runId: String) {
        mainHandler?.post {
            if (localRuns.remove(runId) != null) syncVisibility()
        }
    }

    fun syncRemoteWork(update: String) {
        val work = runCatching { json.decodeFromString<RemoteWork>(update) }.getOrNull() ?: return
        mainHandler?.post { remote.update(work) }
    }

    fun isRemoteWorkVisible(runnerId: String, hubSessionId: String) =
        visibleRemoteKey == "ah:$runnerId::$hubSessionId"

    fun onRemotePushFinished(key: String, turnId: String, sentAtMs: Long) {
        mainHandler?.post { remote.finishFromPush(key, turnId, sentAtMs) }
    }

    fun onNetworkChanged(available: Boolean) {
        mainHandler?.post { remote.setNetworkAvailable(available) }
    }

    suspend fun <T> runWithOverlayHidden(block: suspend () -> T): T {
        val depth = stealthHideDepth.incrementAndGet()
        val hadOverlay = viewHost.isAttached
        return try {
            if (depth == 1 && hadOverlay) {
                setStealthHiddenSync(true)
                delay(65L)
            }
            block()
        } finally {
            val remaining = stealthHideDepth.decrementAndGet().coerceAtLeast(0)
            if (remaining == 0) setStealthHiddenSync(false)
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
        val next = when (event) {
            "run_start" -> cur.copy(
                phase = RunPhase.RUNNING,
                activeRunId = runId,
                startedAtMs = started,
                statusLabel = "正在思考",
                source = payload?.get("modelId")?.jsonPrimitive?.contentOrNull.orEmpty(),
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
                cur.copy(phase = RunPhase.RUNNING, activeRunId = runId, startedAtMs = started,
                    statusLabel = friendly, steps = steps, previewSnippet = "")
            }
            "tool_end" -> {
                val callId = payload?.get("toolCallId")?.jsonPrimitive?.contentOrNull.orEmpty()
                val status = payload?.get("status")?.jsonPrimitive?.contentOrNull ?: "completed"
                val idx = steps.indexOfLast { it.id == callId }
                if (idx >= 0) steps[idx] = steps[idx].copy(status = status)
                val active = steps.lastOrNull { it.status == "running" }
                cur.copy(steps = steps, statusLabel = active?.label.orEmpty())
            }
            "text_delta" -> {
                val delta = payload?.get("delta")?.jsonPrimitive?.contentOrNull.orEmpty()
                val nextSnippet = (cur.previewSnippet + delta).replace(Regex("\\s+"), " ").trim().takeLast(96)
                val nextStatus = steps.lastOrNull { it.status == "running" }?.label.orEmpty()
                cur.copy(phase = RunPhase.RUNNING, statusLabel = nextStatus, previewSnippet = nextSnippet)
            }
            "approval_needed" -> {
                val toolName = payload?.get("toolName")?.jsonPrimitive?.contentOrNull ?: "操作"
                cur.copy(phase = RunPhase.APPROVAL, statusLabel = "需确认 · ${humanizeOverlayTool(toolName)}",
                    approval = WorkApproval.local(payload), submitting = false, approvalFailed = false,
                    sessionId = cur.sessionId ?: payload?.get("sessionId")?.jsonPrimitive?.contentOrNull, previewSnippet = "")
            }
            "approval_resolved" -> {
                val resolved = payload?.get("approvalId")?.jsonPrimitive?.contentOrNull
                if (resolved != null && cur.approval?.id != resolved) cur else cur.copy(
                    phase = RunPhase.RUNNING, statusLabel = "继续执行中",
                    approval = null, submitting = false, approvalFailed = false,
                )
            }
            "run_done" -> cur.copy(phase = RunPhase.COMPLETED, statusLabel = "已完成")
            "run_error" -> {
                val code = payload?.get("code")?.jsonPrimitive?.contentOrNull.orEmpty()
                cur.copy(phase = RunPhase.FAILED, statusLabel = if (code == "RUN_ABORTED") "已停止" else "执行异常")
            }
            else -> cur
        }
        return if (cur.approval != null && next.phase == RunPhase.RUNNING && next.approval != null) {
            next.copy(phase = RunPhase.APPROVAL, statusLabel = cur.statusLabel)
        } else next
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
        leftMinPx: Int = 0,
    ): Pair<Int, Int> {
        val minX = leftMinPx + edgeMarginPx.coerceAtLeast(0)
        val maxX = (screenWidthPx - viewWidthPx - edgeMarginPx).coerceAtLeast(minX)
        val minY = topMinPx.coerceAtLeast(0)
        val maxY = (screenHeightPx - viewHeightPx - edgeMarginPx).coerceAtLeast(minY)
        return x.coerceIn(minX, maxX) to y.coerceIn(minY, maxY)
    }

    private fun setStealthHiddenSync(hidden: Boolean) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            setCaptureVisibility(hidden)
            return
        }
        val handler = mainHandler ?: return
        val latch = CountDownLatch(1)
        handler.post { try { setCaptureVisibility(hidden) } finally { latch.countDown() } }
        runCatching { latch.await(150L, TimeUnit.MILLISECONDS) }
    }

    private fun setCaptureVisibility(hidden: Boolean) {
        sessionWindow?.hideForCapture(hidden) ?: viewHost.setStealthInvisible(hidden)
    }

    private fun syncVisibility() {
        val ctx = appContext ?: return
        if (sessionWindow != null) {
            if (appInForeground || !isEnabled(ctx) || !isOverlayPermissionGranted(ctx)) closeSessionWindow()
            return
        }
        dismissedRuns.removeAll { it !in localRuns && !remote.isWatching(it) }
        val candidates = localRuns.values.reversed().filterNot { it.activeRunId in dismissedRuns } +
            remote.visibleWork().map { remoteSnapshot(ctx, it) }
        val selected = candidates.firstOrNull { it.activeRunId == selectedRun }
        if (selected == null) selectedRun = null
        val snap = selected ?: candidates.firstOrNull { it.approval != null } ?: candidates.firstOrNull { !it.isRemote }
            ?: candidates.firstOrNull { it.activeRunId == suggestedRun } ?: candidates.firstOrNull()
        if (expandedRun != null) expandedRun = snap?.activeRunId
        if (appInForeground || snap == null ||
            !isEnabled(ctx) || !isOverlayPermissionGranted(ctx)) {
            detachOverlayOnMain()
            return
        }
        displayedRun = snap.activeRunId
        val attached = viewHost.isAttached
        viewHost.ensureAttached(ctx, stealthHideDepth.get() > 0)
        visibleRemoteKey = snap.remoteKey.takeIf { viewHost.isAttached && snap.phase == RunPhase.RUNNING }
        val visible = if (snap.isRemote || showTools) snap else snap.copy(
            statusLabel = if (snap.phase == RunPhase.APPROVAL) ctx.getString(R.string.work_waiting) else "",
            steps = emptyList(),
        )
        viewHost.render(ctx, visible, expandedRun != null, candidates)
        if (!attached && viewHost.isAttached) mainHandler?.postDelayed(tickRunnable, TICK_INTERVAL_MS)
    }

    private fun detachOverlayOnMain() {
        visibleRemoteKey = null
        mainHandler?.removeCallbacks(tickRunnable)
        displayedRun = null
        viewHost.detach()
    }
}
