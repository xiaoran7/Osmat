package dev.tanner.osmat.keepalive

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Binder
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import dev.tanner.osmat.MainActivity
import dev.tanner.osmat.R
import dev.tanner.osmat.agenthub.NativeAgentHubStreamPolicy
import dev.tanner.osmat.agenthub.NetworkCapabilitySnapshot
import dev.tanner.osmat.privilege.EmbeddedTermuxBootstrap
import java.security.SecureRandom

/**
 * Isolated special-use ForegroundService hosting the `127.0.0.1` [LoopbackControlServer],
 * bounded 10-minute `PARTIAL_WAKE_LOCK` (`osmat:task_run`), and lockscreen inline approvals.
 *
 * Author: Tanner
 */
class OsmatKeepAliveService : Service() {

    inner class LocalBinder : Binder() {
        val service: OsmatKeepAliveService
            get() = this@OsmatKeepAliveService
    }

    private val binder = LocalBinder()
    @Volatile
    private var loopbackServer: LoopbackControlServer? = null
    private var taskWakeLock: PowerManager.WakeLock? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var screenStateReceiver: BroadcastReceiver? = null
    private val networkLock = Any()
    private var activeNetwork: Network? = null
    private var networkWasLost: Boolean = false
    private var lastNetworkCapabilities: NetworkCapabilitySnapshot? = null
    private val wakeLockCoordinator = TaskWakeLockCoordinator(
        maxTimeoutMs = MAX_WAKE_LOCK_TIMEOUT_MS,
        onAcquireUnderlying = { clamped ->
            taskWakeLock?.acquire(clamped)
        },
        onReleaseUnderlying = {
            val wl = taskWakeLock ?: return@TaskWakeLockCoordinator
            if (wl.isHeld) wl.release()
        },
    )

    val loopbackToken: String = generateLoopbackToken()

    val boundPort: Int
        get() = loopbackServer?.boundPort ?: 0

    val loopbackBaseUrl: String
        get() = loopbackServer?.baseUrl ?: "http://127.0.0.1:${LoopbackControlServer.DEFAULT_PORT}"

    fun ensureLoopbackServerStarted(): Int =
        ensureLoopbackServerStarted(loopbackServer) { err ->
            Log.w(TAG, "Loopback server restart failed", err)
        }

    override fun onCreate() {
        super.onCreate()
        val powerManager = getSystemService(PowerManager::class.java)
        taskWakeLock = powerManager
            ?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_LOCK_TAG)
            ?.apply { setReferenceCounted(false) }

        val server = LoopbackControlServer(
            context = applicationContext,
            requestedPort = LoopbackControlServer.DEFAULT_PORT,
            streamHub = sharedStreamHub,
            authToken = loopbackToken,
            onRunWakeAcquire = { acquireBoundedTaskWakeLock() },
            onRunWakeRelease = { leaseToken -> releaseTaskWakeLock(leaseToken) },
            onInlineApprovalNeeded = { approvalId, summary, sessionId, runId ->
                postInlineApprovalNotification(approvalId, summary, sessionId, runId)
            },
        )
        runCatching { server.start() }.onFailure { err ->
            Log.w(TAG, "Loopback server failed on default port; retrying ephemeral", err)
        }
        val initialInteractive = runCatching { powerManager?.isInteractive }.getOrNull() ?: true
        server.notifyScreenInteractive(initialInteractive)
        if (OsmatNotificationHelper.isPersistentKeepAliveEnabled(applicationContext)) {
            server.startNativeKeepAliveStream()
        }
        loopbackServer = server
        OsmatWorkOverlayManager.bind(applicationContext, server.agentHubClient)
        activeInstance = this
        registerNetworkRecoveryCallback()
        registerScreenStateReceiver()

        // Existing installations also need the package scripts checked after an app update.
        server.posixShell.termuxBootstrap?.ensureInstalledAsync()
    }

    fun embeddedTermuxStatus(): EmbeddedTermuxBootstrap.BootstrapStatus? =
        loopbackServer?.posixShell?.termuxBootstrap?.status()

    fun ensureEmbeddedTermux(): EmbeddedTermuxBootstrap.BootstrapStatus? =
        loopbackServer?.posixShell?.termuxBootstrap?.ensureInstalled()

    fun ensureEmbeddedTermuxAsync(): EmbeddedTermuxBootstrap.BootstrapStatus? =
        loopbackServer?.posixShell?.termuxBootstrap?.ensureInstalledAsync()

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val persistentEnabled = OsmatNotificationHelper.isPersistentKeepAliveEnabled(applicationContext)
        val approvalId = intent?.getStringExtra(EXTRA_INLINE_APPROVAL_ID)
        val approvalSummary = intent?.getStringExtra(EXTRA_INLINE_APPROVAL_SUMMARY)
        val approvalSessionId = intent?.getStringExtra(EXTRA_INLINE_APPROVAL_SESSION_ID)
        val approvalRunId = intent?.getStringExtra(EXTRA_INLINE_APPROVAL_RUN_ID)

        ensureKeepAliveChannel()
        val port = boundPort
        val fgsType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
        } else {
            0
        }
        val enteredForeground = runCatching {
            ServiceCompat.startForeground(
                this,
                NOTIFICATION_ID,
                buildOngoingNotification(port),
                fgsType,
            )
            true
        }.onFailure { err ->
            Log.w(TAG, "startForeground denied or failed; stopping cleanly", err)
        }.getOrDefault(false)

        if (!approvalId.isNullOrBlank() && !approvalSummary.isNullOrBlank()) {
            postInlineApprovalNotification(approvalId, approvalSummary, approvalSessionId, approvalRunId)
        }

        if (!persistentEnabled || !enteredForeground || !stateLatch.onForegroundEntered()) {
            if (!enteredForeground || !persistentEnabled) {
                stateLatch.onDestroyed()
            }
            if (enteredForeground) {
                runCatching { ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE) }
                OsmatNotificationHelper.cancelPersistentKeepAliveNotification(this)
            }
            loopbackServer?.stopNativeKeepAliveStream()
            stopSelf(startId)
            return START_NOT_STICKY
        }

        loopbackServer?.startNativeKeepAliveStream()
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder = binder

    override fun onTimeout(startId: Int) {
        handleForegroundTimeout()
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        handleForegroundTimeout()
    }

    private fun handleForegroundTimeout() {
        Log.w(TAG, "Special-use FGS timeout reached; stopping cleanly")
        teardownOnForegroundTimeout(
            stateLatch = stateLatch,
            stopNativeKeepAliveStream = { loopbackServer?.stopNativeKeepAliveStream() },
            forceReleaseWakeLocks = { forceReleaseAllTaskWakeLocks() },
            stopForeground = { ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE) },
            cancelNotification = { OsmatNotificationHelper.cancelPersistentKeepAliveNotification(this) },
            stopSelf = { stopSelf() },
        )
    }

    fun ensureNativeKeepAliveRunning() {
        if (OsmatNotificationHelper.isPersistentKeepAliveEnabled(applicationContext)) {
            loopbackServer?.startNativeKeepAliveStream()
        }
    }

    fun demoteForegroundNotification() {
        loopbackServer?.stopNativeKeepAliveStream()
        val canStopImmediately = stateLatch.requestStop()
        val isStarting = stateLatch.snapshot().isStarting
        if (canStopImmediately || !isStarting) {
            runCatching {
                ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
            }
            runCatching { stopSelf() }
            OsmatNotificationHelper.cancelPersistentKeepAliveNotification(this)
        }
    }

    private fun registerNetworkRecoveryCallback() {
        val cm = getSystemService(ConnectivityManager::class.java) ?: return
        val initiallyOnline = runCatching { cm.activeNetwork != null }.getOrDefault(true)
        synchronized(networkLock) {
            activeNetwork = null
            networkWasLost = !initiallyOnline
            lastNetworkCapabilities = null
        }
        if (!initiallyOnline) {
            loopbackServer?.notifyNetworkAvailability(available = false)
        }
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                val (shouldNotify, isHandover) = synchronized(networkLock) {
                    val prev = activeNetwork
                    val wasLost = networkWasLost
                    if (prev != network) {
                        lastNetworkCapabilities = null
                    }
                    activeNetwork = network
                    networkWasLost = false
                    when {
                        wasLost -> true to false
                        prev == null -> false to false // Ignore spurious initial callback while online/connecting
                        prev != network -> true to true // Genuine handover (e.g. Wi-Fi <-> 5G)
                        else -> false to false
                    }
                }
                if (shouldNotify) {
                    loopbackServer?.notifyNetworkAvailability(available = true, networkChanged = isHandover)
                }
            }

            override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
                val validated = networkCapabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
                val captivePortal = networkCapabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_CAPTIVE_PORTAL)
                val shouldRecover = synchronized(networkLock) {
                    if (activeNetwork != null && activeNetwork != network) {
                        false
                    } else {
                        if (activeNetwork == null) activeNetwork = network
                        val transition = NativeAgentHubStreamPolicy.evaluateNetworkCapabilityTransition(
                            previous = lastNetworkCapabilities,
                            validated = validated,
                            captivePortal = captivePortal,
                        )
                        lastNetworkCapabilities = transition.nextState
                        transition.shouldTriggerRecovery
                    }
                }
                if (shouldRecover) {
                    loopbackServer?.notifyNetworkAvailability(available = true, networkChanged = true)
                }
            }

            override fun onLost(network: Network) {
                val wentOffline = synchronized(networkLock) {
                    if (activeNetwork == null || activeNetwork == network) {
                        activeNetwork = null
                        networkWasLost = true
                        lastNetworkCapabilities = null
                        true
                    } else {
                        false
                    }
                }
                if (wentOffline) {
                    loopbackServer?.notifyNetworkAvailability(available = false)
                }
            }
        }
        runCatching {
            cm.registerDefaultNetworkCallback(cb)
            networkCallback = cb
        }
    }

    private fun unregisterNetworkRecoveryCallback() {
        val cb = networkCallback ?: return
        networkCallback = null
        synchronized(networkLock) {
            activeNetwork = null
            networkWasLost = false
            lastNetworkCapabilities = null
        }
        runCatching {
            getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(cb)
        }
    }

    private fun registerScreenStateReceiver() {
        if (screenStateReceiver != null) return
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(ctx: Context?, intent: Intent?) {
                val interactive = when (intent?.action) {
                    Intent.ACTION_SCREEN_ON,
                    Intent.ACTION_USER_PRESENT,
                    -> true
                    Intent.ACTION_SCREEN_OFF -> false
                    else -> return
                }
                loopbackServer?.notifyScreenInteractive(interactive)
            }
        }
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_USER_PRESENT)
        }
        runCatching {
            ContextCompat.registerReceiver(applicationContext, receiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
            screenStateReceiver = receiver
        }
    }

    private fun unregisterScreenStateReceiver() {
        val receiver = screenStateReceiver ?: return
        screenStateReceiver = null
        runCatching { applicationContext.unregisterReceiver(receiver) }
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        super.onTaskRemoved(rootIntent)
        // Preserve healthy persistent native keep-alive sockets untouched across Recents swipe.
    }

    override fun onDestroy() {
        OsmatWorkOverlayManager.release()
        if (activeInstance === this) activeInstance = null
        unregisterScreenStateReceiver()
        unregisterNetworkRecoveryCallback()
        stateLatch.onDestroyed()
        forceReleaseAllTaskWakeLocks()
        runCatching { loopbackServer?.close() }
        loopbackServer = null
        super.onDestroy()
    }

    fun acquireBoundedTaskWakeLock(timeoutMs: Long = MAX_WAKE_LOCK_TIMEOUT_MS): Long =
        wakeLockCoordinator.acquire(timeoutMs)

    fun releaseTaskWakeLock(leaseToken: Long): Boolean =
        wakeLockCoordinator.release(leaseToken)

    private fun forceReleaseAllTaskWakeLocks() {
        wakeLockCoordinator.forceReleaseAll()
    }

    fun postInlineApprovalNotification(
        approvalId: String,
        summary: String,
        sessionId: String? = null,
        runId: String? = null,
    ) {
        if (!OsmatNotificationHelper.shouldNotifyTask(this, approval = true)) return
        val cleanSessionId = sessionId?.trim()?.takeIf { it.isNotEmpty() }
        val cleanRunId = runId?.trim()?.takeIf { it.isNotEmpty() }
        if (OsmatNotificationHelper.isSessionInForeground(cleanSessionId)) {
            OsmatNotificationHelper.playAlertSound(this)
            return
        }
        val notifId = inlineApprovalNotificationId(approvalId)
        val approvePi = buildDecisionPendingIntent(
            context = this,
            action = ApprovalActionReceiver.ACTION_APPROVE,
            approvalId = approvalId,
            notifId = notifId,
            requestCode = inlineApprovalApproveRequestCode(approvalId),
            sessionId = cleanSessionId,
            runId = cleanRunId,
        )
        val denyPi = buildDecisionPendingIntent(
            context = this,
            action = ApprovalActionReceiver.ACTION_DENY,
            approvalId = approvalId,
            notifId = notifId,
            requestCode = inlineApprovalDenyRequestCode(approvalId),
            sessionId = cleanSessionId,
            runId = cleanRunId,
        )
        val contentPi = PendingIntent.getActivity(
            this,
            inlineApprovalContentRequestCode(approvalId),
            buildInlineApprovalContentIntent(this, cleanSessionId),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val nm = OsmatNotificationHelper.ensureAlertChannel(this) ?: return
        val inlineExtras = buildInlineApprovalExtrasMap(cleanSessionId)
        val notification = OsmatNotificationHelper.applyOsmaBrand(
            this,
            NotificationCompat.Builder(this, OsmatNotificationHelper.ALERT_CHANNEL_ID),
        )
            .setContentTitle(getString(R.string.biometric_prompt_title))
            .setContentText(summary)
            .setStyle(
                NotificationCompat.BigTextStyle()
                    .setBigContentTitle(getString(R.string.biometric_prompt_title))
                    .bigText(summary),
            )
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setDefaults(NotificationCompat.DEFAULT_ALL)
            .setSilent(false)
            .setOnlyAlertOnce(false)
            .setWhen(System.currentTimeMillis())
            .setShowWhen(true)
            .setOngoing(false)
            .setAutoCancel(true)
            .setContentIntent(contentPi)
            .apply {
                if (inlineExtras.isNotEmpty()) {
                    addExtras(
                        Bundle().apply {
                            inlineExtras.forEach { (key, value) -> putString(key, value) }
                        },
                    )
                }
            }
            .addAction(buildInlineApproveAction(getString(R.string.approval_action_approve), approvePi))
            .addAction(buildInlineDenyAction(getString(R.string.approval_action_deny), denyPi))
            .build()

        nm.notify(notifId, notification)
        OsmatNotificationHelper.playFallbackSoundIfChannelMuted(this, nm)
    }

    private fun ensureKeepAliveChannel() {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        val channel = NotificationChannel(
            CHANNEL_ID,
            getString(R.string.keepalive_channel_name),
            NotificationManager.IMPORTANCE_MIN,
        ).apply {
            description = getString(R.string.keepalive_channel_desc)
            lockscreenVisibility = Notification.VISIBILITY_SECRET
            setShowBadge(false)
            enableLights(false)
            enableVibration(false)
            setSound(null, null)
        }
        manager.createNotificationChannel(channel)
    }

    private fun buildOngoingNotification(port: Int): Notification {
        val openAppIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val contentPi = PendingIntent.getActivity(
            this,
            NOTIFICATION_ID,
            openAppIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val emergencyStopIntent = Intent(this, ApprovalActionReceiver::class.java)
            .setAction(ApprovalActionReceiver.ACTION_EMERGENCY_STOP)
        val emergencyStopPi = PendingIntent.getBroadcast(
            this,
            NOTIFICATION_ID + 1,
            emergencyStopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return OsmatNotificationHelper.applyOsmaBrand(
            this,
            NotificationCompat.Builder(this, CHANNEL_ID),
        )
            .setContentTitle(getString(R.string.keepalive_notif_title))
            .setContentText(getString(R.string.keepalive_notif_body))
            .setContentIntent(contentPi)
            .addAction(0, getString(R.string.keepalive_action_emergency_stop), emergencyStopPi)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .build()
    }

    companion object {
        private const val TAG = "OsmatKeepAliveService"
        const val CHANNEL_ID = "osmat.keepalive.v1"
        const val NOTIFICATION_ID = 4391
        const val WAKE_LOCK_TAG = "osmat:task_run"
        const val MAX_WAKE_LOCK_TIMEOUT_MS = 10 * 60 * 1000L
        const val EXTRA_INLINE_APPROVAL_ID = "inline_approval_id"
        const val EXTRA_INLINE_APPROVAL_SUMMARY = "inline_approval_summary"
        const val EXTRA_INLINE_APPROVAL_SESSION_ID = "inline_approval_session_id"
        const val EXTRA_INLINE_APPROVAL_RUN_ID = "inline_approval_run_id"
        const val CONFLICT_SERVICE_UNAVAILABLE = "service_unavailable"
        internal const val INLINE_APPROVAL_NOTIF_ID_BASE = 300_000
        internal const val INLINE_APPROVAL_NOTIF_ID_RANGE = 100_000
        internal const val INLINE_APPROVAL_APPROVE_PI_BASE = 1_300_000
        internal const val INLINE_APPROVAL_DENY_PI_BASE = 1_400_000
        internal const val INLINE_APPROVAL_CONTENT_PI_BASE = 1_500_000

        private fun inlineApprovalSlot(approvalId: String): Int =
            (approvalId.trim().hashCode() and 0x7FFF_FFFF) % INLINE_APPROVAL_NOTIF_ID_RANGE

        internal fun inlineApprovalNotificationId(approvalId: String): Int =
            INLINE_APPROVAL_NOTIF_ID_BASE + inlineApprovalSlot(approvalId)

        internal fun inlineApprovalApproveRequestCode(approvalId: String): Int =
            INLINE_APPROVAL_APPROVE_PI_BASE + inlineApprovalSlot(approvalId)

        internal fun inlineApprovalDenyRequestCode(approvalId: String): Int =
            INLINE_APPROVAL_DENY_PI_BASE + inlineApprovalSlot(approvalId)

        internal fun inlineApprovalContentRequestCode(approvalId: String): Int =
            INLINE_APPROVAL_CONTENT_PI_BASE + inlineApprovalSlot(approvalId)

        internal fun buildInlineApproveAction(
            title: CharSequence,
            pendingIntent: PendingIntent?,
        ): NotificationCompat.Action =
            NotificationCompat.Action.Builder(0, title, pendingIntent)
                .setAuthenticationRequired(true)
                .build()

        internal fun buildInlineDenyAction(
            title: CharSequence,
            pendingIntent: PendingIntent?,
        ): NotificationCompat.Action =
            NotificationCompat.Action.Builder(0, title, pendingIntent)
                .setAuthenticationRequired(false)
                .build()

        internal fun buildInlineApprovalExtrasMap(sessionId: String?): Map<String, String> {
            val cleanSession = sessionId?.trim().orEmpty()
            return if (cleanSession.isNotEmpty()) {
                mapOf(OsmatNotificationHelper.EXTRA_SESSION_ID to cleanSession)
            } else {
                emptyMap()
            }
        }

        internal fun buildInlineApprovalContentIntent(context: Context, sessionId: String?): Intent =
            Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                val cleanSession = sessionId?.trim().orEmpty()
                if (cleanSession.isNotEmpty()) {
                    putExtra(OsmatNotificationHelper.EXTRA_SESSION_ID, cleanSession)
                }
            }

        val stateLatch = KeepAliveStateLatch()
        val sharedStreamHub = GatewayStreamHub()
        private val tokenRandom = SecureRandom()

        @Volatile
        private var activeInstance: OsmatKeepAliveService? = null

        internal fun buildDecisionExtrasMap(
            approvalId: String,
            sessionId: String? = null,
            runId: String? = null,
        ): Map<String, String> = buildMap {
            val cleanApprovalId = approvalId.trim()
            if (cleanApprovalId.isNotEmpty()) put(ApprovalActionReceiver.EXTRA_APPROVAL_ID, cleanApprovalId)
            sessionId?.trim()?.takeIf { it.isNotEmpty() }?.let { put(ApprovalActionReceiver.EXTRA_SESSION_ID, it) }
            runId?.trim()?.takeIf { it.isNotEmpty() }?.let { put(ApprovalActionReceiver.EXTRA_RUN_ID, it) }
        }

        internal fun buildDecisionPendingIntent(
            context: Context,
            action: String,
            approvalId: String,
            notifId: Int,
            requestCode: Int,
            sessionId: String? = null,
            runId: String? = null,
        ): PendingIntent {
            val intent = Intent(context, ApprovalActionReceiver::class.java)
                .setAction(action)
                .putExtra(ApprovalActionReceiver.EXTRA_NOTIFICATION_ID, notifId)
                .apply {
                    buildDecisionExtrasMap(approvalId, sessionId, runId).forEach { (k, v) -> putExtra(k, v) }
                }
            return PendingIntent.getBroadcast(
                context,
                requestCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }

        fun resolveInlineApproval(
            approvalId: String,
            approved: Boolean,
            allowInSession: Boolean = false,
            reason: String? = null,
            sessionId: String? = null,
            runId: String? = null,
        ): AndroidRunRegistry.ResolveApprovalResult {
            val registry = activeInstance?.loopbackServer?.runRegistry
                ?: return AndroidRunRegistry.ResolveApprovalResult(
                    found = false,
                    conflict = CONFLICT_SERVICE_UNAVAILABLE,
                    message = "Keep-alive service or run registry is unavailable.",
                )
            return registry.resolveApproval(
                approvalIdOrToolCallId = approvalId,
                approved = approved,
                allowInSession = allowInSession,
                reason = reason,
                sessionId = sessionId,
                runId = runId,
            )
        }

        fun abortAllActiveRuns(reason: String = "Emergency stop activated."): List<String> =
            activeInstance?.loopbackServer?.runRegistry?.abortAllActiveRuns(reason).orEmpty()

        fun cancelInlineApproval(context: Context?, approvalId: String) {
            val appCtx = context?.applicationContext ?: activeInstance?.applicationContext ?: return
            val cleanId = approvalId.trim()
            if (cleanId.isEmpty()) return
            val notifId = inlineApprovalNotificationId(cleanId)
            runCatching {
                appCtx.getSystemService(NotificationManager::class.java)?.cancel(notifId)
            }
        }

        internal fun ensureLoopbackServerStarted(
            server: LoopbackControlServer?,
            onFailure: (Throwable) -> Unit = {},
        ): Int {
            val currentPort = server?.boundPort ?: 0
            if (currentPort > 0) return currentPort
            if (server == null) return 0
            return runCatching { server.start() }.onFailure(onFailure).getOrDefault(0)
        }

        internal fun teardownOnForegroundTimeout(
            stateLatch: KeepAliveStateLatch = this.stateLatch,
            stopNativeKeepAliveStream: () -> Unit,
            forceReleaseWakeLocks: () -> Unit,
            stopForeground: () -> Unit,
            cancelNotification: () -> Unit,
            stopSelf: () -> Unit,
        ) {
            runCatching { stopNativeKeepAliveStream() }
            stateLatch.onDestroyed()
            runCatching { forceReleaseWakeLocks() }
            runCatching { stopForeground() }
            runCatching { cancelNotification() }
            runCatching { stopSelf() }
        }

        internal fun generateLoopbackToken(): String {
            val bytes = ByteArray(32).also { tokenRandom.nextBytes(it) }
            return bytes.joinToString("") { "%02x".format(it) }
        }

        fun start(context: Context): Boolean {
            val appCtx = context.applicationContext ?: context
            if (!OsmatNotificationHelper.isPersistentKeepAliveEnabled(appCtx)) {
                return false
            }
            if (!stateLatch.requestStart()) {
                return true
            }
            return try {
                ContextCompat.startForegroundService(
                    context,
                    Intent(context, OsmatKeepAliveService::class.java),
                )
                true
            } catch (e: Exception) {
                Log.w(TAG, "Unable to start OsmatKeepAliveService", e)
                stateLatch.onDestroyed()
                false
            }
        }

        fun stop(context: Context) {
            val canStopImmediately = stateLatch.requestStop()
            if (canStopImmediately || !stateLatch.snapshot().isStarting) {
                runCatching {
                    context.stopService(Intent(context, OsmatKeepAliveService::class.java))
                }
            }
        }
    }
}
