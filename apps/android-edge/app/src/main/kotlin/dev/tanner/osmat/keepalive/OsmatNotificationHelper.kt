package dev.tanner.osmat.keepalive

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.RingtoneManager
import android.media.ToneGenerator
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.activity.result.ActivityResultLauncher
import androidx.core.app.ActivityCompat
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import dev.tanner.osmat.MainActivity
import dev.tanner.osmat.R
import dev.tanner.osmat.push.AgentHubFcmPayloadHandler
import dev.tanner.osmat.push.OsmatPushManager
import kotlinx.serialization.json.JsonPrimitive
import java.util.concurrent.atomic.AtomicInteger

internal enum class StartupNotificationPromptAction {
    NONE,
    RUNTIME_DIALOG,
    COMPAT_CHANNEL_AND_GUIDE,
}

internal enum class ManualNotificationPermissionAction {
    ALREADY_GRANTED,
    RUNTIME_DIALOG,
    OPEN_SYSTEM_SETTINGS,
}

internal fun resolveStartupNotificationPromptAction(
    sdkInt: Int,
    targetSdkVersion: Int,
    hasPermission: Boolean,
    alreadyRequestedThisLaunch: Boolean,
    promptAttempts: Int,
    permanentlyDenied: Boolean,
    shouldShowRationale: Boolean,
): StartupNotificationPromptAction {
    if (sdkInt < 33 || hasPermission || alreadyRequestedThisLaunch) {
        return StartupNotificationPromptAction.NONE
    }
    if (targetSdkVersion >= 33) {
        if (permanentlyDenied && !shouldShowRationale) {
            return StartupNotificationPromptAction.NONE
        }
        return StartupNotificationPromptAction.RUNTIME_DIALOG
    }
    if (permanentlyDenied || promptAttempts >= 2) {
        return StartupNotificationPromptAction.NONE
    }
    return StartupNotificationPromptAction.COMPAT_CHANNEL_AND_GUIDE
}

internal fun resolveManualNotificationPermissionAction(
    sdkInt: Int,
    targetSdkVersion: Int,
    hasPermission: Boolean,
    permanentlyDenied: Boolean,
    shouldShowRationale: Boolean,
): ManualNotificationPermissionAction {
    if (hasPermission) return ManualNotificationPermissionAction.ALREADY_GRANTED
    if (sdkInt >= 33 && targetSdkVersion >= 33 && (!permanentlyDenied || shouldShowRationale)) {
        return ManualNotificationPermissionAction.RUNTIME_DIALOG
    }
    return ManualNotificationPermissionAction.OPEN_SYSTEM_SETTINGS
}

internal fun shouldMarkPermanentlyDeniedAfterDenial(
    sdkInt: Int,
    promptedBefore: Boolean,
    canShowRationale: Boolean,
): Boolean = sdkInt >= 33 && promptedBefore && !canShowRationale

internal fun evaluateOsmatAlertChannelReady(
    hasPermission: Boolean,
    importance: Int,
    hasSound: Boolean,
): Boolean = hasPermission && importance >= NotificationManager.IMPORTANCE_HIGH && hasSound

internal fun shouldCancelSessionNotification(
    notificationId: Int,
    notificationSessionId: String?,
    targetSessionKey: String?,
): Boolean =
    notificationId != OsmatKeepAliveService.NOTIFICATION_ID &&
        matchesAgentHubSessionKey(notificationSessionId, targetSessionKey)

/**
 * Shared Osma notification channel manager and heads-up alert dispatcher for [MainActivity]
 * and [OsmatKeepAliveService]. Uses clean single-icon IM styling (no duplicate right-side
 * large icon) with the system notification sound and vibration settings.
 *
 * Author: Tanner
 */
internal object OsmatNotificationHelper {

    const val ALERT_CHANNEL_ID = "osmat_alerts_v3"
    private val LEGACY_ALERT_CHANNEL_IDS = listOf("osmat_alerts_v1", "osmat_alerts_v2")
    private val ALERT_VIBRATION_PATTERN = longArrayOf(0L, 180L, 80L, 180L)
    private const val FALLBACK_TONE_DEBOUNCE_MS = 1500L
    const val DEFAULT_PERSISTENT_KEEPALIVE = false
    private const val PREFS_NAME = "osmat_notif_prefs"
    private const val KEY_PERSISTENT_KEEPALIVE = "persistent_keepalive_enabled_v2"
    private const val KEY_NOTIF_PERM_PROMPTED = "notif_perm_prompted_v2"
    private const val KEY_NOTIF_PERM_ATTEMPTS = "notif_perm_attempts_v3"
    private const val KEY_NOTIF_PERM_PERMANENTLY_DENIED = "notif_perm_permanently_denied_v3"
    private const val KEY_ALERTS_ENABLED = "alerts_master_enabled"
    private const val KEY_REPLIES = "notify_replies"
    private const val KEY_APPROVALS = "notify_approvals"
    private const val KEY_ERRORS = "notify_errors"
    private const val KEY_AUTO_BATTERY_PROMPTED_V1 = "auto_battery_prompted_v1"
    private const val KEY_OEM_FLOAT_CONFIRMED_V3 = "oem_float_confirmed_v3"
    const val OSMA_ACCENT_COLOR = 0xFFD99A3B.toInt()
    @Volatile var isForegroundVisible: Boolean = false
    @Volatile var activeSessionKey: String = ""
    @Volatile var visibleSessionKey: String? = null
    @Volatile private var lastPermRequestAtMs: Long = 0L
    @Volatile private var lastPermRequestUserInitiated: Boolean = false
    @Volatile private var lastPermPromptedBefore: Boolean = false
    @Volatile private var lastFallbackToneAtMs: Long = 0L

    private fun hasPromptedBefore(context: Context): Boolean = runCatching {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        prefs.getBoolean(KEY_NOTIF_PERM_PROMPTED, false) || prefs.getInt(KEY_NOTIF_PERM_ATTEMPTS, 0) > 0
    }.getOrDefault(false)

    private fun getPromptAttempts(context: Context): Int = runCatching {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val stored = prefs.getInt(KEY_NOTIF_PERM_ATTEMPTS, -1)
        if (stored >= 0) stored else if (prefs.getBoolean(KEY_NOTIF_PERM_PROMPTED, false)) 1 else 0
    }.getOrDefault(0)

    private fun recordPromptAttempt(context: Context, markPermanentAtSecond: Boolean = false): Int = runCatching {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val next = getPromptAttempts(context) + 1
        prefs.edit()
            .putBoolean(KEY_NOTIF_PERM_PROMPTED, true)
            .putInt(KEY_NOTIF_PERM_ATTEMPTS, next)
            .apply {
                if (markPermanentAtSecond && next >= 2) {
                    putBoolean(KEY_NOTIF_PERM_PERMANENTLY_DENIED, true)
                }
            }
            .apply()
        next
    }.getOrDefault(1)

    fun isPermanentlyDenied(context: Context): Boolean = runCatching {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getBoolean(KEY_NOTIF_PERM_PERMANENTLY_DENIED, false)
    }.getOrDefault(false)

    fun prepareRuntimePermissionLaunch(activity: Activity, userInitiated: Boolean = false) {
        lastPermRequestUserInitiated = userInitiated
        lastPermPromptedBefore = hasPromptedBefore(activity)
        lastPermRequestAtMs = System.currentTimeMillis()
        recordPromptAttempt(activity)
    }

    private fun setPermanentlyDenied(context: Context, denied: Boolean) {
        runCatching {
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean(KEY_NOTIF_PERM_PERMANENTLY_DENIED, denied)
                .apply()
        }
    }

    fun onPermissionGrantedInSettings(context: Context) {
        setPermanentlyDenied(context, false)
        ensureAlertChannel(context)
    }

    fun isAlertsEnabled(context: Context): Boolean = runCatching {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getBoolean(KEY_ALERTS_ENABLED, true)
    }.getOrDefault(true)

    fun setTaskAlerts(
        context: Context,
        enabled: Boolean,
        replies: Boolean,
        approvals: Boolean,
        errors: Boolean? = null,
    ) {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
            .putBoolean(KEY_ALERTS_ENABLED, enabled)
            .putBoolean(KEY_REPLIES, replies)
            .putBoolean(KEY_APPROVALS, approvals)
            .apply { if (errors != null) putBoolean(KEY_ERRORS, errors) }
            .apply()
    }

    fun setTaskErrorAlerts(context: Context, errors: Boolean) {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
            .putBoolean(KEY_ERRORS, errors)
            .apply()
    }

    internal fun isTaskInForeground(
        foregroundVisible: Boolean,
        showingOverlaySession: Boolean,
        screenInteractive: Boolean,
    ): Boolean = screenInteractive && (foregroundVisible || showingOverlaySession)

    internal var screenInteractiveProvider: () -> Boolean = OsmatWorkOverlayManager::isScreenInteractiveNow

    val taskInForeground: Boolean
        get() = isTaskInForeground(
            foregroundVisible = isForegroundVisible,
            showingOverlaySession = OsmatWorkOverlayManager.showingSession,
            screenInteractive = screenInteractiveProvider(),
        )

    fun isSessionInForeground(sessionKey: String?): Boolean =
        taskInForeground && matchesAgentHubSessionKey(visibleSessionKey ?: activeSessionKey, sessionKey)

    fun clearVisibleSessionNotifications(context: Context) {
        val key = (visibleSessionKey ?: activeSessionKey).trim()
        if (key.isNotEmpty() && taskInForeground) cancelSessionNotifications(context, key)
    }

    fun shouldNotifyTask(context: Context, approval: Boolean = false, error: Boolean = false): Boolean {
        val key = when {
            approval -> KEY_APPROVALS
            error -> KEY_ERRORS
            else -> KEY_REPLIES
        }
        return isAlertsEnabled(context) &&
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).getBoolean(key, true) &&
            isNotificationPermissionGranted(context)
    }

    fun setAlertsEnabled(context: Context, enabled: Boolean): Boolean {
        runCatching {
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean(KEY_ALERTS_ENABLED, enabled)
                .apply()
        }
        return enabled
    }

    fun hasAutoPromptedBattery(context: Context): Boolean = runCatching {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getBoolean(KEY_AUTO_BATTERY_PROMPTED_V1, false)
    }.getOrDefault(false)

    fun markAutoPromptedBattery(context: Context) {
        runCatching {
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean(KEY_AUTO_BATTERY_PROMPTED_V1, true)
                .apply()
        }
    }

    fun isOemFloatConfirmedV3(context: Context): Boolean = runCatching {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getBoolean(KEY_OEM_FLOAT_CONFIRMED_V3, false)
    }.getOrDefault(false)

    fun setOemFloatConfirmedV3(context: Context, confirmed: Boolean) {
        runCatching {
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean(KEY_OEM_FLOAT_CONFIRMED_V3, confirmed)
                .apply()
        }
    }

    fun isNotificationPermissionGranted(context: Context): Boolean {
        val appEnabled = runCatching { NotificationManagerCompat.from(context).areNotificationsEnabled() }.getOrDefault(true)
        if (!appEnabled) return false
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS,
            ) == PackageManager.PERMISSION_GRANTED
        }
        return true
    }

    fun getNotificationPermissionState(activity: Activity): String {
        if (isNotificationPermissionGranted(activity)) return "granted"
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return "blocked"
        // On Android 13+, PermissionController auto-rejects runtime requestPermissions(POST_NOTIFICATIONS)
        // for targetSdk < 33 apps; granting requires System App Notification Settings.
        if (activity.applicationInfo.targetSdkVersion < Build.VERSION_CODES.TIRAMISU) return "blocked"
        val hasRuntimePerm = ContextCompat.checkSelfPermission(
            activity,
            Manifest.permission.POST_NOTIFICATIONS,
        ) == PackageManager.PERMISSION_GRANTED
        if (hasRuntimePerm) return "blocked"
        val canShowRationale = ActivityCompat.shouldShowRequestPermissionRationale(
            activity,
            Manifest.permission.POST_NOTIFICATIONS,
        )
        return if (!isPermanentlyDenied(activity) || canShowRationale) "prompt" else "blocked"
    }

    fun shouldSyncPushOnPermissionTransition(previousState: String?, currentState: String): Boolean =
        currentState == "granted" && previousState != "granted"

    fun shouldDispatchPermissionChange(previousState: String?, currentState: String): Boolean =
        previousState != currentState

    fun buildPermissionChangeJs(activity: Activity): String {
        val state = getNotificationPermissionState(activity)
        return "(function(){window.dispatchEvent(new CustomEvent('osmat-notif-permission-change',{detail:{state:'$state'}}));})();"
    }

    fun buildFcmTokenReadyJs(): String =
        "(function(){window.dispatchEvent(new CustomEvent('osmat-fcm-token-ready'));})();"

    fun buildDeepLinkJs(sessionKey: String): String {
        val encoded = JsonPrimitive(sessionKey).toString()
        return "(function(){window.dispatchEvent(new CustomEvent('osmat-open-session',{detail:{sessionKey:$encoded}}));})();"
    }

    fun extractSessionKey(intent: Intent?): String? {
        if (intent == null) return null
        if (intent.hasExtra(EXTRA_SESSION_ID)) {
            val key = intent.getStringExtra(EXTRA_SESSION_ID)?.trim()?.takeIf { it.isNotEmpty() }
            intent.removeExtra(EXTRA_SESSION_ID)
            if (key != null) return key
        }
        // Also support system-tray / GMS proxy notification taps whose FCM `data` keys arrive as direct extras.
        val runnerId = intent.getStringExtra("runner_id")?.trim().orEmpty()
        val hubSessionId = intent.getStringExtra("hub_session_id")?.trim().orEmpty()
        if (hubSessionId.isNotEmpty()) {
            intent.removeExtra("runner_id")
            intent.removeExtra("hub_session_id")
            return if (runnerId.isNotEmpty()) "ah:$runnerId::$hubSessionId" else "ah::$hubSessionId"
        }
        val nativeSessionId = intent.getStringExtra("sessionId")?.trim()?.takeIf { it.isNotEmpty() }
        if (nativeSessionId != null) {
            intent.removeExtra("sessionId")
            return nativeSessionId
        }
        return null
    }

    fun openAppNotificationSettings(context: Context): Boolean = runCatching {
        val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
            putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
        true
    }.getOrElse {
        runCatching {
            val fallback = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                data = Uri.fromParts("package", context.packageName, null)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(fallback)
            true
        }.getOrDefault(false)
    }

    fun requestStartupNotificationPermissionIfNeeded(
        activity: Activity,
        launcher: ActivityResultLauncher<String>,
        alreadyRequestedThisLaunch: Boolean,
        onMarkRequestedThisLaunch: () -> Unit,
        isResumedProvider: () -> Boolean,
    ): Boolean {
        if (activity.isFinishing || activity.isDestroyed) return false
        if (isNotificationPermissionGranted(activity)) {
            onPermissionGrantedInSettings(activity)
            return false
        }
        val canShowRationale =
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                ActivityCompat.shouldShowRequestPermissionRationale(
                    activity,
                    Manifest.permission.POST_NOTIFICATIONS,
                )
        val action = resolveStartupNotificationPromptAction(
            sdkInt = Build.VERSION.SDK_INT,
            targetSdkVersion = activity.applicationInfo.targetSdkVersion,
            hasPermission = false,
            alreadyRequestedThisLaunch = alreadyRequestedThisLaunch,
            promptAttempts = getPromptAttempts(activity),
            permanentlyDenied = isPermanentlyDenied(activity),
            shouldShowRationale = canShowRationale,
        )
        when (action) {
            StartupNotificationPromptAction.NONE -> return false
            StartupNotificationPromptAction.RUNTIME_DIALOG -> {
                onMarkRequestedThisLaunch()
                prepareRuntimePermissionLaunch(activity, userInitiated = false)
                runCatching { launcher.launch(Manifest.permission.POST_NOTIFICATIONS) }
                return true
            }
            StartupNotificationPromptAction.COMPAT_CHANNEL_AND_GUIDE -> {
                onMarkRequestedThisLaunch()
                val nm = activity.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                val channelExistedBefore = nm?.getNotificationChannel(ALERT_CHANNEL_ID) != null
                ensureAlertChannel(activity)
                if (!channelExistedBefore) {
                    // First channel creation while RESUMED may trigger Android 13+ OS compat prompt.
                    recordPromptAttempt(activity)
                }
                activity.window?.decorView?.postDelayed(
                    {
                        if (activity.isFinishing || activity.isDestroyed) return@postDelayed
                        if (!isResumedProvider() || isNotificationPermissionGranted(activity)) return@postDelayed
                        if (channelExistedBefore) {
                            recordPromptAttempt(activity, markPermanentAtSecond = true)
                        }
                        showFirstLaunchNotificationDialog(activity)
                    },
                    650L,
                )
                return true
            }
        }
    }

    private fun showFirstLaunchNotificationDialog(activity: Activity) {
        runCatching {
            AlertDialog.Builder(activity)
                .setTitle("开启消息通知")
                .setMessage("允许 Osmat 发送通知后，收到回复完成或审批提醒时将像微信一样弹出通知（默认不常驻通知栏）。")
                .setCancelable(true)
                .setNegativeButton("暂不开启", null)
                .setPositiveButton("前往开启") { _, _ ->
                    openAppNotificationSettings(activity)
                }
                .show()
        }
    }

    fun requestOrOpenNotificationPermission(
        activity: Activity,
        launcher: ActivityResultLauncher<String>,
    ): Boolean {
        val granted = isNotificationPermissionGranted(activity)
        val canShowRationale =
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                ActivityCompat.shouldShowRequestPermissionRationale(
                    activity,
                    Manifest.permission.POST_NOTIFICATIONS,
                )
        return when (
            resolveManualNotificationPermissionAction(
                sdkInt = Build.VERSION.SDK_INT,
                targetSdkVersion = activity.applicationInfo.targetSdkVersion,
                hasPermission = granted,
                permanentlyDenied = isPermanentlyDenied(activity),
                shouldShowRationale = canShowRationale,
            )
        ) {
            ManualNotificationPermissionAction.ALREADY_GRANTED -> {
                onPermissionGrantedInSettings(activity)
                true
            }
            ManualNotificationPermissionAction.RUNTIME_DIALOG -> {
                prepareRuntimePermissionLaunch(activity, userInitiated = true)
                launcher.launch(Manifest.permission.POST_NOTIFICATIONS)
                false
            }
            ManualNotificationPermissionAction.OPEN_SYSTEM_SETTINGS -> {
                openAppNotificationSettings(activity)
                false
            }
        }
    }

    fun onPermissionResult(
        activity: Activity,
        granted: Boolean,
        sdkInt: Int = Build.VERSION.SDK_INT,
        canAskAgainProvider: () -> Boolean = {
            sdkInt >= Build.VERSION_CODES.TIRAMISU &&
                ActivityCompat.shouldShowRequestPermissionRationale(
                    activity,
                    Manifest.permission.POST_NOTIFICATIONS,
                )
        },
    ): Boolean {
        val wasUserInitiated = lastPermRequestUserInitiated
        val promptedBefore = lastPermPromptedBefore
        val elapsedMs = System.currentTimeMillis() - lastPermRequestAtMs
        lastPermRequestUserInitiated = false
        lastPermPromptedBefore = false
        if (granted) {
            onPermissionGrantedInSettings(activity)
            OsmatPushManager.syncAfterPermissionGrantedAsync(activity)
            return true
        }
        val canAskAgain = canAskAgainProvider()
        if (shouldMarkPermanentlyDeniedAfterDenial(sdkInt, promptedBefore, canAskAgain)) {
            setPermanentlyDenied(activity, true)
        }
        if (wasUserInitiated && elapsedMs < 350L) {
            openAppNotificationSettings(activity)
            return false
        }
        return true
    }

    fun isPersistentKeepAliveEnabled(context: Context): Boolean = runCatching {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getBoolean(KEY_PERSISTENT_KEEPALIVE, DEFAULT_PERSISTENT_KEEPALIVE)
    }.getOrDefault(DEFAULT_PERSISTENT_KEEPALIVE)

    fun setPersistentKeepAliveEnabled(context: Context, enabled: Boolean) {
        runCatching {
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean(KEY_PERSISTENT_KEEPALIVE, enabled)
                .apply()
        }
    }

    fun cancelPersistentKeepAliveNotification(context: Context) {
        runCatching {
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            nm?.cancel(OsmatKeepAliveService.NOTIFICATION_ID)
        }
    }

    fun applyStartupKeepAlive(context: Context, boundService: OsmatKeepAliveService? = null) {
        val appCtx = context.applicationContext
        if (isPersistentKeepAliveEnabled(appCtx)) {
            OsmatKeepAliveService.start(appCtx)
            boundService?.ensureNativeKeepAliveRunning()
        } else if (boundService != null) {
            boundService.demoteForegroundNotification()
        } else {
            OsmatKeepAliveService.stop(appCtx)
            cancelPersistentKeepAliveNotification(appCtx)
        }
    }

    fun syncPersistentKeepAlive(context: Context, enabled: Boolean, boundService: OsmatKeepAliveService? = null) {
        val appCtx = context.applicationContext
        setPersistentKeepAliveEnabled(appCtx, enabled)
        if (enabled) {
            OsmatKeepAliveService.start(appCtx)
            boundService?.ensureNativeKeepAliveRunning()
        } else if (boundService != null) {
            boundService.demoteForegroundNotification()
        } else {
            OsmatKeepAliveService.stop(appCtx)
            if (!OsmatKeepAliveService.stateLatch.snapshot().isStarting) {
                cancelPersistentKeepAliveNotification(appCtx)
            }
        }
    }

    private fun defaultAlertSoundUri(): Uri =
        RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
            ?: Settings.System.DEFAULT_NOTIFICATION_URI

    private fun defaultAlertAudioAttributes(): AudioAttributes =
        AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build()

    fun ensureAlertChannel(context: Context): NotificationManager? {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return null
        LEGACY_ALERT_CHANNEL_IDS.forEach { legacyId ->
            runCatching { nm.deleteNotificationChannel(legacyId) }
        }
        val ch = NotificationChannel(
            ALERT_CHANNEL_ID,
            "Osmat 消息与提醒",
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = "回复完成、审批确认与跨端消息弹窗提醒（响铃 + 顶部横幅）"
            setSound(defaultAlertSoundUri(), defaultAlertAudioAttributes())
            enableVibration(true)
            vibrationPattern = ALERT_VIBRATION_PATTERN
            enableLights(true)
            setShowBadge(true)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }
        nm.createNotificationChannel(ch)
        return nm
    }

    fun isAlertChannelHeadsUpReady(context: Context): Boolean {
        val hasPerm = isNotificationPermissionGranted(context)
        if (!hasPerm) return false
        val nm = ensureAlertChannel(context) ?: return false
        val ch = runCatching { nm.getNotificationChannel(ALERT_CHANNEL_ID) }.getOrNull() ?: return false
        return evaluateOsmatAlertChannelReady(
            hasPermission = true,
            importance = ch.importance,
            hasSound = ch.sound != null,
        )
    }

    fun openAlertChannelSettings(context: Context): Boolean {
        ensureAlertChannel(context)
        val opened = runCatching {
            val intent = Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS).apply {
                putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
                putExtra(Settings.EXTRA_CHANNEL_ID, ALERT_CHANNEL_ID)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
            true
        }.getOrDefault(false)
        if (opened) return true
        return openAppNotificationSettings(context)
    }

    private fun channelSound(channel: NotificationChannel): Uri? {
        if (channel.importance < NotificationManager.IMPORTANCE_DEFAULT) return null
        channel.sound?.let { return it }
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && !channel.hasUserSetSound()) defaultAlertSoundUri() else null
    }

    fun playFallbackSoundIfChannelMuted(context: Context, nm: NotificationManager) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R || !isAlertsEnabled(context)) return
        val channel = nm.getNotificationChannel(ALERT_CHANNEL_ID) ?: return
        if (channel.sound == null) channelSound(channel)?.let { playAlertTone(context, it) }
    }

    fun playAlertSound(context: Context): Boolean {
        if (!isAlertsEnabled(context) || !isNotificationPermissionGranted(context)) return false
        val channel = ensureAlertChannel(context)?.getNotificationChannel(ALERT_CHANNEL_ID) ?: return false
        val sound = channelSound(channel) ?: return false
        return playAlertTone(context, sound)
    }

    private fun playAlertTone(context: Context, sound: Uri): Boolean {
        if (RingtoneManager.isDefault(sound) &&
            RingtoneManager.getActualDefaultRingtoneUri(context, RingtoneManager.TYPE_NOTIFICATION) == null) return false
        val audio = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        if (audio != null && (audio.ringerMode != AudioManager.RINGER_MODE_NORMAL ||
            audio.getStreamVolume(AudioManager.STREAM_NOTIFICATION) <= 0)) return false
        val interruptionFilter = runCatching {
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            nm?.currentInterruptionFilter ?: NotificationManager.INTERRUPTION_FILTER_ALL
        }.getOrDefault(NotificationManager.INTERRUPTION_FILTER_ALL)
        if (interruptionFilter != NotificationManager.INTERRUPTION_FILTER_ALL) return false
        val now = android.os.SystemClock.elapsedRealtime()
        synchronized(this) {
            if (lastFallbackToneAtMs != 0L && now - lastFallbackToneAtMs < FALLBACK_TONE_DEBOUNCE_MS) return false
            lastFallbackToneAtMs = now
        }
        val played = runCatching {
            val ringtone = RingtoneManager.getRingtone(context.applicationContext, sound) ?: return@runCatching false
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                ringtone.audioAttributes = defaultAlertAudioAttributes()
            }
            ringtone.play()
            true
        }.getOrDefault(false)
        if (played) return true
        return runCatching {
            val tone = ToneGenerator(AudioManager.STREAM_NOTIFICATION, 80)
            try {
                tone.startTone(ToneGenerator.TONE_PROP_BEEP2, 220)
            } finally {
                Handler(Looper.getMainLooper()).postDelayed({ runCatching { tone.release() } }, 350L)
            }
        }.getOrDefault(false)
    }

    @Suppress("UNUSED_PARAMETER")
    fun applyOsmaBrand(context: Context, builder: NotificationCompat.Builder): NotificationCompat.Builder {
        return builder
            .setSmallIcon(R.drawable.ic_notification_osmat)
            .setColor(OSMA_ACCENT_COLOR)
    }

    const val EXTRA_SESSION_ID = "osmat_session_id"
    internal const val LOCAL_ALERT_NOTIF_ID_BASE = 100_000
    internal const val LOCAL_ALERT_NOTIF_ID_RANGE = 100_000
    internal const val LOCAL_ALERT_PI_BASE = 1_100_000
    internal const val LOCAL_ALERT_PI_RANGE = 100_000
    private val alertSequence = AtomicInteger((System.currentTimeMillis() % LOCAL_ALERT_NOTIF_ID_RANGE).toInt())

    internal fun nextLocalAlertNotifId(): Int =
        LOCAL_ALERT_NOTIF_ID_BASE + ((alertSequence.incrementAndGet() and 0x7FFF_FFFF) % LOCAL_ALERT_NOTIF_ID_RANGE)

    internal fun localAlertRequestCode(sessionId: String?): Int {
        val clean = sessionId?.trim().orEmpty()
        if (clean.isEmpty()) return LOCAL_ALERT_PI_BASE
        return LOCAL_ALERT_PI_BASE + 1 + ((clean.hashCode() and 0x7FFF_FFFF) % (LOCAL_ALERT_PI_RANGE - 1))
    }

    fun cancelSessionNotifications(context: Context, sessionKey: String?): Int {
        val target = sessionKey?.trim().orEmpty()
        if (target.isEmpty()) return 0
        return runCatching {
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return 0
            var canceled = 0
            nm.activeNotifications?.forEach { sbn ->
                val tagged = sbn.notification?.extras?.getString(EXTRA_SESSION_ID)
                if (shouldCancelSessionNotification(sbn.id, tagged, target)) {
                    nm.cancel(sbn.tag, sbn.id)
                    canceled++
                }
            }
            canceled
        }.getOrDefault(0)
    }

    fun postAlertNotification(
        context: Context,
        title: String,
        body: String,
        sessionId: String? = null,
    ): Boolean = runCatching {
        if (!isAlertsEnabled(context) || !isNotificationPermissionGranted(context)) return false
        val cleanSessionId = sessionId?.trim()?.takeIf { it.isNotEmpty() }
        if (isSessionInForeground(cleanSessionId)) return playAlertSound(context)
        val nm = ensureAlertChannel(context) ?: return false
        val tapIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            if (cleanSessionId != null) putExtra(EXTRA_SESSION_ID, cleanSessionId)
        }
        val requestCode = localAlertRequestCode(cleanSessionId)
        val pending = PendingIntent.getActivity(
            context,
            requestCode,
            tapIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val safeTitle = title.ifBlank { "Osmat" }
        val notification = applyOsmaBrand(
            context,
            NotificationCompat.Builder(context, ALERT_CHANNEL_ID),
        )
            .setContentTitle(safeTitle)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().setBigContentTitle(safeTitle).bigText(body))
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setDefaults(NotificationCompat.DEFAULT_ALL)
            .setSilent(false)
            .setOnlyAlertOnce(false)
            .setWhen(System.currentTimeMillis())
            .setShowWhen(true)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(false)
            .setAutoCancel(true)
            .setContentIntent(pending)
            .apply {
                if (cleanSessionId != null) {
                    addExtras(Bundle().apply { putString(EXTRA_SESSION_ID, cleanSessionId) })
                }
            }
            .build()
        val notifId = nextLocalAlertNotifId()
        if (cleanSessionId?.startsWith("ah:") == true) {
            AgentHubFcmPayloadHandler.trackActiveAgentHubNotification(notifId)
        }
        nm.notify(notifId, notification)
        playFallbackSoundIfChannelMuted(context, nm)
        true
    }.getOrDefault(false)
}
