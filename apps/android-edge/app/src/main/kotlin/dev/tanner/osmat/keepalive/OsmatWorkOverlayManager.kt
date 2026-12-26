package dev.tanner.osmat.keepalive

import android.app.KeyguardManager
import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import androidx.core.content.ContextCompat
import dev.tanner.osmat.MainActivity
import dev.tanner.osmat.R
import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.push.AgentHubFcmPayloadHandler
import dev.tanner.osmat.push.OsmatPushManager
import dev.tanner.osmat.security.SessionStoreSupport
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

/** Moves the current workbench between Activity and overlay. Run events only update alerts and the handle. */
object OsmatWorkOverlayManager {

    private const val PREFS_NAME = "osmat_overlay_prefs"
    private const val KEY_ENABLED = "work_overlay_enabled"
    private const val MAX_STEPS = 8

    enum class RunPhase { RUNNING, APPROVAL, COMPLETED, FAILED }

    @Serializable
    data class OverlayStep(
        val id: String,
        val label: String,
        val status: String,
    )

    data class OverlaySnapshot(
        val phase: RunPhase = RunPhase.RUNNING,
        val title: String = "Osmat",
        val statusLabel: String = "",
        val steps: List<OverlayStep> = emptyList(),
        val sessionId: String? = null,
        val approval: WorkApproval? = null,
    )

    private val json = Json { ignoreUnknownKeys = true }
    private val mainHandler: Handler? by lazy { runCatching { Looper.getMainLooper()?.let(::Handler) }.getOrNull() }
    private val stealthHideDepth = AtomicInteger(0)
    @Volatile private var fileChooserHidden = false
    private var appContext: Context? = null
    private var activity = WeakReference<MainActivity>(null)
    @Volatile private var sessionWindow: FloatingSessionWindow? = null
    internal val hasSessionWindow get() = sessionWindow != null
    private var colors: OverlayColors? = null
    @Volatile internal var showingSession = false
        private set
    private var lastDockEdge = OsmatWorkOverlayView.Dock.RIGHT
    private var showTools = true
    private val localRuns = linkedMapOf<String, OverlaySnapshot>()
    private var screenStateReceiver: BroadcastReceiver? = null
    private val remote = RemoteWorkMonitor(
        onChange = { updateHandle() },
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
        isScreenInteractive = ::isScreenInteractiveNow,
        isFcmActive = ::isAgentHubFcmActiveNow,
        isPersistentKeepAlive = ::isPersistentKeepAliveNow,
        isOverlayVisible = { hasSessionWindow },
        onApproval = { work, approval ->
            val ctx = appContext
            ctx != null && handlePolledApproval(ctx, work, approval) != PolledApprovalResult.RETRY
        },
        onQuestion = { work, questionId ->
            val ctx = appContext
            ctx != null && handlePolledQuestion(ctx, work, questionId) != PolledApprovalResult.RETRY
        },
        onRetractNotification = { notifId ->
            retractInterventionNotification(appContext, notifId)
        },
    )

    internal enum class PolledApprovalResult {
        NOTIFIED,
        DEDUPED,
        RETRY,
    }

    internal fun handlePolledApproval(
        ctx: Context,
        work: RemoteWork,
        approval: WorkApproval,
        shouldNotify: (Context) -> Boolean = { OsmatNotificationHelper.shouldNotifyTask(it, approval = true) },
        isForeground: (String?) -> Boolean = OsmatNotificationHelper::isSessionInForeground,
        playSound: (Context) -> Boolean = OsmatNotificationHelper::playAlertSound,
        postNotification: (Context, Int, String, String, String?) -> Boolean = { context, notifId, title, body, sessionKey ->
            AgentHubFcmPayloadHandler.postNotification(
                context = context,
                notifId = notifId,
                title = title,
                body = body,
                sessionKey = sessionKey,
                isIntervention = true,
            )
        },
    ): PolledApprovalResult {
        val approvalId = approval.id.trim()
        if (approvalId.isEmpty()) return PolledApprovalResult.RETRY
        if (AgentHubFcmPayloadHandler.isCanceledTombstone("approval", approvalId)) return PolledApprovalResult.DEDUPED
        if (!shouldNotify(ctx)) return PolledApprovalResult.RETRY
        if (AgentHubFcmPayloadHandler.duplicateApproval(approvalId)) return PolledApprovalResult.DEDUPED
        val delivered = if (isForeground(work.key)) {
            playSound(ctx)
            true
        } else {
            val title = work.title.ifBlank {
                runCatching { ctx.getString(R.string.work_remote) }.getOrNull().orEmpty().ifBlank { "AgentHub 等待审批放行" }
            }
            val detail = listOfNotNull(
                approval.tool.takeIf { it.isNotBlank() }?.let(::humanizeOverlayTool),
                approval.target.takeIf { it.isNotBlank() },
                approval.reason.takeIf { it.isNotBlank() },
            ).joinToString(" · ").take(160)
            val body = detail.ifBlank {
                runCatching { ctx.getString(R.string.work_waiting) }.getOrNull().orEmpty().ifBlank { "等待你确认" }
            }
            val notifId = AgentHubFcmPayloadHandler.approvalNotificationId(approvalId)
            postNotification(ctx, notifId, title, body, work.key)
        }
        if (!delivered) {
            AgentHubFcmPayloadHandler.clearApprovalDedup(approvalId)
            return PolledApprovalResult.RETRY
        }
        return PolledApprovalResult.NOTIFIED
    }

    internal fun handlePolledQuestion(
        ctx: Context,
        work: RemoteWork,
        questionId: String,
        shouldNotify: (Context) -> Boolean = { OsmatNotificationHelper.shouldNotifyTask(it, approval = true) },
        isForeground: (String?) -> Boolean = OsmatNotificationHelper::isSessionInForeground,
        playSound: (Context) -> Boolean = OsmatNotificationHelper::playAlertSound,
        postNotification: (Context, Int, String, String, String?) -> Boolean = { context, notifId, title, body, sessionKey ->
            AgentHubFcmPayloadHandler.postNotification(
                context = context,
                notifId = notifId,
                title = title,
                body = body,
                sessionKey = sessionKey,
                isIntervention = true,
                questionId = questionId,
                turnId = work.turnId,
            )
        },
    ): PolledApprovalResult {
        val cleanId = questionId.trim()
        if (cleanId.isEmpty()) return PolledApprovalResult.RETRY
        if (AgentHubFcmPayloadHandler.isCanceledTombstone("question", cleanId, sessionKey = work.key, turnId = work.turnId)) {
            return PolledApprovalResult.DEDUPED
        }
        if (!shouldNotify(ctx)) return PolledApprovalResult.RETRY
        if (AgentHubFcmPayloadHandler.duplicateQuestion(cleanId, sessionKey = work.key, turnId = work.turnId)) {
            return PolledApprovalResult.DEDUPED
        }
        val delivered = if (isForeground(work.key)) {
            playSound(ctx)
            true
        } else {
            val title = work.title.ifBlank {
                runCatching { ctx.getString(R.string.work_remote) }.getOrNull().orEmpty().ifBlank { "AgentHub 等待你的回答" }
            }
            val body = runCatching { ctx.getString(R.string.work_waiting) }.getOrNull().orEmpty().ifBlank { "等待你回答" }
            val notifId = AgentHubFcmPayloadHandler.questionNotificationId(cleanId, work.key, work.turnId)
            postNotification(ctx, notifId, title, body, work.key)
        }
        if (!delivered) {
            AgentHubFcmPayloadHandler.clearQuestionDedup(cleanId, sessionKey = work.key, turnId = work.turnId)
            return PolledApprovalResult.RETRY
        }
        return PolledApprovalResult.NOTIFIED
    }

    internal fun retractInterventionNotification(
        ctx: Context?,
        notifId: Int,
        cancelNotification: (Context, Int) -> Unit = { context, id ->
            runCatching {
                val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                nm?.cancel(id)
            }
        },
    ) {
        AgentHubFcmPayloadHandler.untrackActiveInterventionNotification(notifId)
        if (ctx != null) {
            cancelNotification(ctx, notifId)
        }
    }

    internal fun isScreenInteractiveNow(): Boolean {
        val ctx = appContext ?: activity.get()?.applicationContext ?: return true
        val pm = ctx.getSystemService(PowerManager::class.java) ?: return true
        return runCatching { pm.isInteractive }.getOrDefault(true)
    }

    private fun isAgentHubFcmActiveNow(): Boolean {
        val ctx = appContext ?: return false
        return OsmatPushManager.isConfigured() &&
            OsmatPushManager.isAgentHubFcmSyncEnabled(ctx) &&
            OsmatPushManager.getCachedToken(ctx).isNotEmpty()
    }

    private fun isPersistentKeepAliveNow(): Boolean {
        val ctx = appContext ?: return OsmatNotificationHelper.DEFAULT_PERSISTENT_KEEPALIVE
        return OsmatNotificationHelper.isPersistentKeepAliveEnabled(ctx)
    }

    internal fun shouldCloseSessionWindowOnScreenChange(
        interactive: Boolean,
        hasSessionWindow: Boolean,
    ): Boolean = !interactive && hasSessionWindow

    internal fun onScreenInteractiveChanged(
        interactive: Boolean,
        hasOverlay: () -> Boolean = ::hasSessionWindow,
        closeOverlay: () -> Unit = ::closeSessionWindow,
        pauseStoppedWebView: () -> Unit = { activity.get()?.pauseWebViewIfStopped() },
        notifyRemote: (Boolean) -> Unit = remote::onScreenInteractiveChanged,
    ) {
        if (shouldCloseSessionWindowOnScreenChange(interactive, hasOverlay())) {
            closeOverlay()
            pauseStoppedWebView()
        }
        notifyRemote(interactive)
    }

    private fun registerScreenStateReceiver(context: Context) {
        if (screenStateReceiver != null) return
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(ctx: Context?, intent: Intent?) {
                val interactive = when (intent?.action) {
                    Intent.ACTION_SCREEN_ON -> true
                    Intent.ACTION_SCREEN_OFF -> false
                    else -> return
                }
                mainHandler?.post { onScreenInteractiveChanged(interactive) }
            }
        }
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_SCREEN_OFF)
        }
        runCatching {
            ContextCompat.registerReceiver(context.applicationContext, receiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
            screenStateReceiver = receiver
        }
    }

    private fun unregisterScreenStateReceiver() {
        val receiver = screenStateReceiver ?: return
        screenStateReceiver = null
        appContext?.let { ctx -> runCatching { ctx.unregisterReceiver(receiver) } }
    }

    internal fun attachActivity(owner: MainActivity) {
        activity = WeakReference(owner)
    }

    internal fun detachActivity(owner: MainActivity) {
        if (activity.get() !== owner) return
        closeSessionWindow()
        activity.clear()
    }

    internal fun shouldOpenSessionWindow(
        hasExistingWindow: Boolean,
        floatingSessionKey: String,
        enabled: Boolean,
        overlayPermissionGranted: Boolean,
        keyguardLocked: Boolean,
        fileChooserHidden: Boolean = false,
        screenInteractive: Boolean = true,
    ): Boolean = !fileChooserHidden &&
        !hasExistingWindow &&
        floatingSessionKey.isNotBlank() &&
        enabled &&
        overlayPermissionGranted &&
        !keyguardLocked &&
        screenInteractive

    internal fun resolveInitialDockEdge(dock: OsmatWorkOverlayView.Dock = lastDockEdge): OsmatWorkOverlayView.Dock =
        if (dock == OsmatWorkOverlayView.Dock.LEFT) {
            OsmatWorkOverlayView.Dock.LEFT
        } else {
            OsmatWorkOverlayView.Dock.RIGHT
        }

    private fun openSessionWindow() {
        val owner = activity.get() ?: return
        val keyguardLocked = owner.getSystemService(KeyguardManager::class.java)?.isKeyguardLocked == true
        if (!shouldOpenSessionWindow(
                hasExistingWindow = sessionWindow != null,
                floatingSessionKey = owner.floatingSessionKey,
                enabled = isEnabled(owner),
                overlayPermissionGranted = isOverlayPermissionGranted(owner),
                keyguardLocked = keyguardLocked,
                fileChooserHidden = fileChooserHidden,
                screenInteractive = isScreenInteractiveNow(),
            )
        ) return
        val browser = owner.floatingBrowser() ?: return
        val initialDock = resolveInitialDockEdge()
        val window = FloatingSessionWindow(
            owner = owner,
            browser = browser,
            palette = colors ?: OverlayColors.system(owner),
            initialDock = initialDock,
            onExpanded = { showingSession = it },
            onDockChanged = { edge ->
                if (edge == OsmatWorkOverlayView.Dock.LEFT || edge == OsmatWorkOverlayView.Dock.RIGHT) {
                    lastDockEdge = edge
                }
            },
            onClose = ::closeSessionWindow,
        )
        sessionWindow = window
        showingSession = false
        try {
            window.show(isOverlayHiddenNow())
            updateHandle()
        } catch (error: RuntimeException) {
            android.util.Log.w("OsmatOverlay", "Unable to show conversation", error)
            closeSessionWindow()
        }
    }

    internal fun setFileChooserHidden(hidden: Boolean) {
        fileChooserHidden = hidden
        val shouldHide = isOverlayHiddenNow()
        val restoreFocus = !hidden && !shouldHide
        if (Looper.myLooper() == Looper.getMainLooper()) {
            sessionWindow?.hideForCapture(shouldHide, restoreFocus = restoreFocus)
        } else {
            mainHandler?.post { sessionWindow?.hideForCapture(isOverlayHiddenNow(), restoreFocus = restoreFocus) }
        }
    }

    internal fun isOverlayHiddenNow(): Boolean = stealthHideDepth.get() > 0 || fileChooserHidden

    internal fun closeSessionWindow() {
        val window = sessionWindow ?: return
        sessionWindow = null
        showingSession = false
        window.close()
    }

    internal fun onSessionChanged(owner: MainActivity) {
        mainHandler?.post { if (activity.get() === owner) updateHandle() }
    }

    internal fun resolveActiveSessionKey(
        activeSessionKey: String,
        floatingSessionKey: String,
    ): String = activeSessionKey.trim().ifEmpty { floatingSessionKey.trim() }

    private fun updateHandle() {
        val window = sessionWindow ?: return
        val owner = activity.get() ?: return
        val key = resolveActiveSessionKey(OsmatNotificationHelper.activeSessionKey, owner.floatingSessionKey)
        val local = localRuns.values.lastOrNull { it.sessionId == key }
        val work = remote.visibleWork().firstOrNull { it.key == key }
        val status = when {
            local?.phase == RunPhase.APPROVAL || work?.waiting == true -> owner.getString(R.string.work_waiting)
            !showTools -> ""
            local != null -> local.statusLabel
            work != null -> work.step
            else -> ""
        }
        window.setProgress(local?.title ?: work?.title.orEmpty(), status, local != null || work?.active == true)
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
        if (!enabled) mainHandler?.post { closeSessionWindow() }
    }

    fun requestOverlayPermission(context: Context): Boolean = runCatching {
        val intent = Intent(
            Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
            Uri.parse("package:${context.packageName}"),
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(intent)
        true
    }.getOrDefault(false)

    internal fun bind(context: Context, gateway: AgentHubGatewayClient) {
        val appCtx = context.applicationContext
        appContext = appCtx
        registerScreenStateReceiver(appCtx)
        remote.bind(gateway)
    }

    internal fun release() {
        unregisterScreenStateReceiver()
        localRuns.clear()
        remote.bind(null)
        closeSessionWindow()
    }

    internal fun resetRemoteAccountState() {
        val handler = mainHandler
        if (handler != null) handler.post { remote.resetForAccountSwitch() }
        else remote.resetForAccountSwitch()
    }

    fun onAppForegroundChanged(context: Context, inForeground: Boolean) {
        appContext = context.applicationContext
        if (inForeground) closeSessionWindow() else openSessionWindow()
        remote.setBackground(!inForeground)
    }

    fun setAppearance(dark: Boolean, fill: String, ink: String) {
        val next = runCatching {
            OverlayColors(dark, android.graphics.Color.parseColor(fill), android.graphics.Color.parseColor(ink))
        }.getOrNull() ?: return
        mainHandler?.post {
            if (colors == next) return@post
            colors = next
            sessionWindow?.applyColors(next)
            updateHandle()
        }
    }

    fun setToolActivity(enabled: Boolean) {
        mainHandler?.post {
            showTools = enabled
            updateHandle()
        }
    }

    fun onLocalRunStarted(runId: String, sessionId: String, title: String?) {
        mainHandler?.post {
            localRuns[runId] = OverlaySnapshot(
                sessionId = sessionId,
                title = title?.trim()?.takeUnless(SessionStoreSupport::isPlaceholderTitle).orEmpty(),
                statusLabel = "正在思考",
            )
            updateHandle()
        }
    }

    fun onLocalRunEvent(runId: String, event: String, dataJson: String) {
        val obj = runCatching { json.parseToJsonElement(dataJson) as? JsonObject }.getOrNull()
        mainHandler?.post {
            val current = localRuns[runId] ?: return@post
            val next = reduceLocalEvent(current, event, obj)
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
            updateHandle()
        }
    }

    fun onLocalRunFinished(runId: String) {
        mainHandler?.post {
            if (localRuns.remove(runId) != null) updateHandle()
        }
    }

    fun syncRemoteWork(update: String) {
        val work = runCatching { json.decodeFromString<RemoteWork>(update) }.getOrNull() ?: return
        mainHandler?.post { remote.update(work) }
    }

    internal fun isRemoteWorkVisible(
        showingSession: Boolean,
        activeSessionKey: String,
        floatingSessionKey: String,
        runnerId: String,
        hubSessionId: String,
    ): Boolean = showingSession &&
        resolveActiveSessionKey(activeSessionKey, floatingSessionKey) == "ah:$runnerId::$hubSessionId"

    fun isRemoteWorkVisible(runnerId: String, hubSessionId: String): Boolean = isRemoteWorkVisible(
        showingSession = showingSession,
        activeSessionKey = OsmatNotificationHelper.activeSessionKey,
        floatingSessionKey = activity.get()?.floatingSessionKey.orEmpty(),
        runnerId = runnerId,
        hubSessionId = hubSessionId,
    )

    fun onRemotePushFinished(key: String, turnId: String, sentAtMs: Long) {
        mainHandler?.post { remote.finishFromPush(key, turnId, sentAtMs) }
    }

    fun onRemoteApprovalCancelled(approvalId: String, sessionKey: String? = null) {
        val cleanId = approvalId.trim()
        if (cleanId.isEmpty()) return
        val handler = mainHandler
        if (handler != null) {
            handler.post { remote.cancelApprovalFromPush(cleanId, sessionKey) }
        } else {
            remote.cancelApprovalFromPush(cleanId, sessionKey)
        }
    }

    fun onRemoteQuestionCancelled(questionId: String, sessionKey: String? = null, turnId: String = "") {
        val cleanId = questionId.trim()
        val cleanSession = sessionKey?.trim().orEmpty()
        if (cleanId.isEmpty() && cleanSession.isEmpty()) return
        val handler = mainHandler
        if (handler != null) {
            handler.post { remote.cancelQuestionFromPush(cleanId, cleanSession, turnId) }
        } else {
            remote.cancelQuestionFromPush(cleanId, cleanSession, turnId)
        }
    }

    fun onNetworkChanged(available: Boolean) {
        mainHandler?.post { remote.setNetworkAvailable(available) }
    }

    suspend fun <T> runWithOverlayHidden(block: suspend () -> T): T {
        val depth = stealthHideDepth.incrementAndGet()
        val hadOverlay = sessionWindow != null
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
        event: String,
        payload: JsonObject?,
    ): OverlaySnapshot {
        val steps = cur.steps.toMutableList()
        val next = when (event) {
            "run_start" -> cur.copy(phase = RunPhase.RUNNING, statusLabel = "正在思考")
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
                cur.copy(phase = RunPhase.RUNNING, statusLabel = friendly, steps = steps)
            }
            "tool_end" -> {
                val callId = payload?.get("toolCallId")?.jsonPrimitive?.contentOrNull.orEmpty()
                val status = payload?.get("status")?.jsonPrimitive?.contentOrNull ?: "completed"
                val idx = steps.indexOfLast { it.id == callId }
                if (idx >= 0) steps[idx] = steps[idx].copy(status = status)
                val active = steps.lastOrNull { it.status == "running" }
                cur.copy(steps = steps, statusLabel = active?.label.orEmpty())
            }
            "text_delta" -> cur.copy(phase = RunPhase.RUNNING,
                statusLabel = steps.lastOrNull { it.status == "running" }?.label.orEmpty())
            "approval_needed" -> {
                val toolName = payload?.get("toolName")?.jsonPrimitive?.contentOrNull ?: "操作"
                cur.copy(phase = RunPhase.APPROVAL, statusLabel = "需确认 · ${humanizeOverlayTool(toolName)}",
                    approval = WorkApproval.local(payload),
                    sessionId = cur.sessionId ?: payload?.get("sessionId")?.jsonPrimitive?.contentOrNull)
            }
            "approval_resolved" -> {
                val resolved = payload?.get("approvalId")?.jsonPrimitive?.contentOrNull
                if (resolved != null && cur.approval?.id != resolved) cur else cur.copy(
                    phase = RunPhase.RUNNING, statusLabel = "继续执行中",
                    approval = null,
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
        sessionWindow?.hideForCapture(hidden || fileChooserHidden)
    }
}
