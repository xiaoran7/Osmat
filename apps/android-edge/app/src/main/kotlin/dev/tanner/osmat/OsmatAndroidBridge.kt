package dev.tanner.osmat

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.net.Uri
import android.webkit.JavascriptInterface
import dev.tanner.osmat.keepalive.OsmatKeepAliveService
import dev.tanner.osmat.keepalive.OsmatNotificationHelper
import dev.tanner.osmat.keepalive.OsmatWorkOverlayManager
import dev.tanner.osmat.keepalive.VivoPowerGuide
import dev.tanner.osmat.privilege.ShizukuController
import dev.tanner.osmat.push.OsmatPushManager
import dev.tanner.osmat.security.BiometricGuard
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.Base64

/**
 * WebView `@JavascriptInterface` bridge exposed as `window.OsmatAndroidBridge`.
 * Delegates window/WebView mutations back to [MainActivity] so activity lifecycle stays focused.
 *
 * Author: Tanner
 */
class OsmatAndroidBridge(
    private val activity: MainActivity,
) {
    private val appContext: Context
        get() = activity.applicationContext
    @Volatile private var hasExplicitActiveSessionSync: Boolean = false

    @JavascriptInterface
    fun startDictation(id: String, language: String) {
        activity.runOnUiThread { activity.startDictation(id, language) }
    }

    @JavascriptInterface
    fun finishDictation(id: String, cancel: Boolean) {
        activity.runOnUiThread { activity.dictation.finish(id, cancel) }
    }

    @JavascriptInterface
    fun getLoopbackToken(): String = activity.resolveTrustedLoopbackToken()

    @JavascriptInterface
    fun openExternalLink(url: String, choose: Boolean): Boolean {
        val uri = Uri.parse(url)
        val scheme = uri.scheme?.lowercase()
        if (scheme !in setOf("https", "http", "mailto") || url.any { it.isISOControl() } ||
            (scheme != "mailto" && uri.host.isNullOrBlank())) return false
        val view = Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)
        return runCatching {
            activity.startActivity(if (choose) Intent.createChooser(view, null) else view)
            true
        }.getOrDefault(false)
    }

    @JavascriptInterface
    fun setRemoteLandscape(enabled: Boolean) {
        activity.runOnUiThread {
            activity.requestedOrientation = if (enabled) ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
            else ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        }
    }

    @JavascriptInterface
    fun getEdgeStatusJson(): String = OsmatNativeStatusJson.buildEdgeStatusJson(
        appContext = appContext,
        secureStore = activity.secureStore,
        boundPort = activity.keepAliveService?.boundPort ?: 0,
        loopbackToken = activity.resolveTrustedLoopbackToken(),
        shizukuArmed = activity.shizukuController.isArmed,
    )

    @JavascriptInterface
    fun getFullNativeStatusJson(): String = OsmatNativeStatusJson.buildFullNativeStatusJson(
        appContext = appContext,
        secureStore = activity.secureStore,
        keepAliveService = activity.keepAliveService,
        shizukuBinderManager = activity.shizukuBinderManager,
        loopbackToken = activity.resolveTrustedLoopbackToken(),
    )

    @JavascriptInterface
    fun requestShizukuPermission(): Boolean = activity.shizukuBinderManager.requestPermission()

    @JavascriptInterface
    fun openShizukuApp(): Boolean = activity.shizukuBinderManager.openShizukuApp()

    @JavascriptInterface
    fun openWirelessDebuggingSettings(): Boolean = activity.shizukuBinderManager.openWirelessDebuggingSettings()

    @JavascriptInterface
    fun ensureEmbeddedTermuxJson(): String {
        val status = activity.keepAliveService?.ensureEmbeddedTermuxAsync()
        return status?.toJson()?.toString()
            ?: """{"ready":false,"state":"BOOTSTRAP_UNAVAILABLE","status":"bootstrap_unavailable"}"""
    }

    @JavascriptInterface
    fun emergencyStopShizuku(): String {
        activity.shizukuBinderManager.disarmAndKillSwitch()
        return buildJsonObject {
            put("ok", true)
            put("disarmed", true)
            put("shizuku", activity.shizukuBinderManager.refreshState().toJson())
        }.toString()
    }

    @JavascriptInterface fun openPowerWhitelistSettings(): Boolean = VivoPowerGuide.openBackgroundPowerSettings(activity)
    @JavascriptInterface fun isIgnoringBatteryOptimizations(): Boolean = VivoPowerGuide.isIgnoringBatteryOptimizations(appContext)
    @JavascriptInterface fun requestIgnoreBatteryOptimizations(): Boolean = VivoPowerGuide.requestIgnoreBatteryOptimizations(activity)
    @JavascriptInterface fun openAutoStartSettings(): Boolean = VivoPowerGuide.openAutoStartSettings(activity)

    @JavascriptInterface
    fun requestBiometricApproval(action: String, target: String, nonce: String): String {
        val isShizukuArm = action == "shizuku_arm" || action == "arm_shizuku"
        val (effectiveNonce, ts, challenge) = runCatching {
            if (isShizukuArm) {
                val issued = activity.shizukuBinderManager.controller.issueArmChallenge(target)
                Triple(issued.nonce, issued.timestampMs, issued.challengeBytes)
            } else {
                val now = System.currentTimeMillis()
                Triple(nonce, now, BiometricGuard.buildCanonicalChallenge(action, target, nonce, now))
            }
        }.getOrElse { err ->
            return buildJsonObject {
                put("ok", false)
                put("error", err.message ?: "invalid_challenge")
            }.toString()
        }

        activity.runOnUiThread {
            BiometricGuard.authenticateAndSign(activity, challenge) { outcome ->
                outcome.onSuccess { sigBase64 ->
                    val sigBytes = Base64.getUrlDecoder().decode(sigBase64)
                    val sigHex = sigBytes.joinToString("") { "%02x".format(it) }
                    val armResult = if (isShizukuArm) {
                        activity.shizukuBinderManager.armWithSignature(ecdsaSignatureHex = sigHex)
                    } else {
                        null
                    }
                    val okNow = armResult?.armed ?: true
                    val armedNow = armResult?.armed ?: activity.shizukuController.isArmed
                    OsmatKeepAliveService.sharedStreamHub.publish(
                        "approval.hardware_signed",
                        buildJsonObject {
                            put("ok", okNow)
                            put("action", action)
                            put("target", target)
                            put("nonce", effectiveNonce)
                            put("timestampMs", ts)
                            put("armed", armedNow)
                            if (armResult != null) {
                                put("shizuku", armResult.snapshot.toJson())
                                if (!armResult.code.isNullOrBlank()) put("code", armResult.code)
                                if (!armResult.error.isNullOrBlank()) put("error", armResult.error)
                            }
                            put("signatureBase64", sigBase64)
                            put("signatureHex", sigHex)
                        }.toString(),
                    )
                }.onFailure { err ->
                    OsmatKeepAliveService.sharedStreamHub.publish(
                        "approval.hardware_failed",
                        buildJsonObject {
                            put("ok", false)
                            put("action", action)
                            put("nonce", effectiveNonce)
                            put("error", err.message ?: "biometric_failed")
                        }.toString(),
                    )
                }
            }
        }

        return buildJsonObject {
            put("ok", true)
            put("status", "prompt_dispatched")
            put("nonce", effectiveNonce)
            put("timestampMs", ts)
        }.toString()
    }

    @JavascriptInterface
    fun getNowPlayingJson(): String = activity.nowPlayingController.snapshotJson()

    @JavascriptInterface
    fun dispatchMediaAction(action: String, seekPositionMs: Long): String =
        activity.nowPlayingController.dispatchTransportAction(
            action = action,
            seekPositionMs = seekPositionMs.takeIf { it >= 0L },
        )

    @JavascriptInterface
    fun getShizukuDiagnosticsJson(): String = buildJsonObject {
        put("armed", activity.shizukuController.isArmed)
        put("canDumpDisplay0", activity.shizukuController.canDumpUiXml(ShizukuController.PHYSICAL_DISPLAY_ID))
        put("canDumpVirtualDisplay", activity.shizukuController.canDumpUiXml(1))
        put("phantomProcessCheckCommand", activity.shizukuController.buildPhantomProcessCheckCommand())
        put("shizuku", activity.shizukuBinderManager.refreshState().toJson())
    }.toString()

    @JavascriptInterface
    fun disarmShizuku() {
        activity.shizukuBinderManager.disarmAndKillSwitch()
    }

    @JavascriptInterface
    fun getSafeAreaInsetsJson(): String = activity.getSafeAreaInsetsJson()

    @JavascriptInterface
    fun setSystemBarTheme(isDark: Boolean) {
        setSystemBarAppearance(isDark, false)
    }

    @JavascriptInterface
    fun setSystemBarAppearance(isDarkTheme: Boolean, darkTopBackdrop: Boolean) {
        activity.applySystemBarAppearance(isDarkTheme, darkTopBackdrop)
    }

    @JavascriptInterface
    fun performHaptic(kind: String) {
        activity.performWebViewHaptic(kind)
    }

    @JavascriptInterface
    fun copyToClipboard(label: String, text: String): Boolean = runCatching {
        val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return false
        clipboard.setPrimaryClip(ClipData.newPlainText(label.ifBlank { "Osmat" }, text))
        true
    }.getOrDefault(false)

    @JavascriptInterface fun getNotificationPermissionState(): String = OsmatNotificationHelper.getNotificationPermissionState(activity)

    @JavascriptInterface
    fun requestNotificationPermission(): Boolean {
        if (OsmatNotificationHelper.isNotificationPermissionGranted(activity)) {
            OsmatNotificationHelper.ensureAlertChannel(activity)
            return true
        }
        activity.runOnUiThread { OsmatNotificationHelper.requestOrOpenNotificationPermission(activity, activity.notifPermLauncher) }
        return false
    }

    @JavascriptInterface
    fun openNotificationSettings(): Boolean {
        activity.runOnUiThread { OsmatNotificationHelper.openAppNotificationSettings(activity) }
        return true
    }

    @JavascriptInterface fun isAlertChannelHeadsUpReady(): Boolean = OsmatNotificationHelper.isAlertChannelHeadsUpReady(appContext)
    @JavascriptInterface fun openAlertChannelSettings(): Boolean { activity.runOnUiThread { OsmatNotificationHelper.openAlertChannelSettings(activity) }; return true }
    @JavascriptInterface fun setNativeAlertsEnabled(enabled: Boolean): Boolean = OsmatNotificationHelper.setAlertsEnabled(appContext, enabled)
    @JavascriptInterface fun postAlertNotification(title: String, body: String): Boolean = OsmatNotificationHelper.postAlertNotification(activity, title, body)
    @JavascriptInterface fun postAlertNotification(title: String, body: String, sessionId: String?): Boolean =
        OsmatNotificationHelper.postAlertNotification(activity, title, body, sessionId)
    @JavascriptInterface fun playAlertSound(): Boolean = OsmatNotificationHelper.playAlertSound(activity)
    @JavascriptInterface fun isPersistentKeepAliveEnabled(): Boolean = OsmatNotificationHelper.isPersistentKeepAliveEnabled(appContext)

    @JavascriptInterface
    fun setPersistentKeepAliveEnabled(enabled: Boolean): Boolean {
        OsmatNotificationHelper.setPersistentKeepAliveEnabled(appContext, enabled)
        activity.runOnUiThread { OsmatNotificationHelper.syncPersistentKeepAlive(appContext, enabled, activity.keepAliveService) }
        return enabled
    }

    @JavascriptInterface fun getFcmStatusJson(): String = OsmatPushManager.buildStatusJson(appContext)
    @JavascriptInterface fun refreshFcmToken(): Boolean = OsmatPushManager.refreshTokenAsync(appContext)
    @JavascriptInterface fun canDrawOverlays(): Boolean = OsmatWorkOverlayManager.isOverlayPermissionGranted(appContext)
    @JavascriptInterface fun requestOverlayPermission(): Boolean = OsmatWorkOverlayManager.requestOverlayPermission(activity)
    @JavascriptInterface fun isWorkOverlayEnabled(): Boolean = OsmatWorkOverlayManager.isEnabled(appContext)
    @JavascriptInterface fun releaseAbi(): String = BuildConfig.FLAVOR
    @JavascriptInterface fun isAppInForeground(): Boolean = OsmatNotificationHelper.taskInForeground

    @JavascriptInterface
    fun setWorkOverlayEnabled(enabled: Boolean): Boolean {
        OsmatWorkOverlayManager.setEnabled(appContext, enabled)
        return enabled
    }

    @JavascriptInterface
    fun syncRemoteWork(update: String) = OsmatWorkOverlayManager.syncRemoteWork(update)

    @JavascriptInterface
    fun isRemoteWorkVisible(runnerId: String, hubSessionId: String): Boolean =
        OsmatWorkOverlayManager.isRemoteWorkVisible(runnerId, hubSessionId)

    @JavascriptInterface
    fun setOverlayToolActivity(enabled: Boolean) = OsmatWorkOverlayManager.setToolActivity(enabled)

    @JavascriptInterface
    fun setActiveSessionKey(key: String) {
        hasExplicitActiveSessionSync = true
        val clean = key.trim()
        OsmatNotificationHelper.activeSessionKey = clean
        if (clean.isNotEmpty()) {
            OsmatNotificationHelper.cancelSessionNotifications(appContext, clean)
        }
        OsmatWorkOverlayManager.onSessionChanged(activity)
    }

    @JavascriptInterface
    fun setFloatingSessionKey(key: String) {
        activity.floatingSessionKey = key
        val mirrored = resolveMirroredActiveSessionKey(
            currentActiveSessionKey = OsmatNotificationHelper.activeSessionKey,
            floatingSessionKey = key,
            explicitActiveSessionSync = hasExplicitActiveSessionSync,
        )
        if (!hasExplicitActiveSessionSync) {
            OsmatNotificationHelper.activeSessionKey = mirrored
            if (mirrored.isNotEmpty()) {
                OsmatNotificationHelper.cancelSessionNotifications(appContext, mirrored)
            }
        }
        OsmatWorkOverlayManager.onSessionChanged(activity)
    }

    @JavascriptInterface
    fun setOverlayAppearance(dark: Boolean, fill: String, ink: String) {
        OsmatWorkOverlayManager.setAppearance(dark, fill, ink)
    }

    @JavascriptInterface
    fun setTaskAlerts(enabled: Boolean, replies: Boolean, approvals: Boolean) {
        OsmatNotificationHelper.setTaskAlerts(appContext, enabled, replies, approvals)
    }

    @JavascriptInterface
    fun consumePendingDeepLinkSession(): String = activity.consumePendingDeepLinkSession()

    @JavascriptInterface
    fun retryWorkbenchLoad(): Boolean = activity.retryWorkbenchLoadFromBridge()

    internal companion object {
        internal fun resolveMirroredActiveSessionKey(
            currentActiveSessionKey: String,
            floatingSessionKey: String,
            explicitActiveSessionSync: Boolean,
        ): String = if (explicitActiveSessionSync) currentActiveSessionKey else floatingSessionKey.trim()
    }
}
