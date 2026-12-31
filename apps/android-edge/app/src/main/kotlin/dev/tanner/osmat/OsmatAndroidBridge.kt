package dev.tanner.osmat

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.pm.ActivityInfo
import android.webkit.JavascriptInterface
import dev.tanner.osmat.keepalive.OsmatKeepAliveService
import dev.tanner.osmat.keepalive.OsmatNotificationHelper
import dev.tanner.osmat.keepalive.OsmatWorkOverlayManager
import dev.tanner.osmat.keepalive.OverlayExternalLinkHandoff
import dev.tanner.osmat.keepalive.VivoPowerGuide
import dev.tanner.osmat.privilege.ShizukuController
import dev.tanner.osmat.push.OsmatPushManager
import dev.tanner.osmat.security.BiometricGuard
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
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
    private val isTrustedOrigin: () -> Boolean = { activity.hasTrustedBridgeOrigin() },
) {
    private val appContext: Context
        get() = activity.applicationContext
    @Volatile private var hasExplicitActiveSessionSync: Boolean = false

    internal fun requireTrustedBridgeOrigin(): Boolean = isTrustedOrigin()

    @JavascriptInterface
    fun startDictation(id: String, language: String) {
        if (!requireTrustedBridgeOrigin()) return
        activity.runOnUiThread { activity.startDictation(id, language) }
    }

    @JavascriptInterface
    fun finishDictation(id: String, cancel: Boolean) {
        if (!requireTrustedBridgeOrigin()) return
        activity.runOnUiThread { activity.dictation.finish(id, cancel) }
    }

    @JavascriptInterface
    fun getLoopbackToken(): String {
        if (!requireTrustedBridgeOrigin()) return ""
        return activity.resolveTrustedLoopbackToken()
    }

    @JavascriptInterface
    fun openExternalLink(url: String, choose: Boolean): Boolean {
        if (!requireTrustedBridgeOrigin()) return false
        return OverlayExternalLinkHandoff.openUrl(activity, url, choose)
    }

    @JavascriptInterface
    fun setRemoteLandscape(enabled: Boolean) {
        if (!requireTrustedBridgeOrigin()) return
        activity.runOnUiThread {
            activity.requestedOrientation = if (enabled) ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
            else ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        }
    }

    @JavascriptInterface
    fun getEdgeStatusJson(): String {
        if (!requireTrustedBridgeOrigin()) return UNTRUSTED_ORIGIN_JSON
        return OsmatNativeStatusJson.buildEdgeStatusJson(
            appContext = appContext,
            secureStore = activity.secureStore,
            boundPort = activity.keepAliveService?.boundPort ?: 0,
            loopbackToken = activity.resolveTrustedLoopbackToken(),
            shizukuArmed = activity.shizukuController.isArmed,
        )
    }

    @JavascriptInterface
    fun getFullNativeStatusJson(): String {
        if (!requireTrustedBridgeOrigin()) return UNTRUSTED_ORIGIN_JSON
        return OsmatNativeStatusJson.buildFullNativeStatusJson(
            appContext = appContext,
            secureStore = activity.secureStore,
            keepAliveService = activity.keepAliveService,
            shizukuBinderManager = activity.shizukuBinderManager,
            loopbackToken = activity.resolveTrustedLoopbackToken(),
        )
    }

    @JavascriptInterface
    fun requestShizukuPermission(): Boolean {
        if (!requireTrustedBridgeOrigin()) return false
        return activity.shizukuBinderManager.requestPermission()
    }

    @JavascriptInterface
    fun openShizukuApp(): Boolean {
        if (!requireTrustedBridgeOrigin()) return false
        return activity.shizukuBinderManager.openShizukuApp()
    }

    @JavascriptInterface
    fun openWirelessDebuggingSettings(): Boolean {
        if (!requireTrustedBridgeOrigin()) return false
        return activity.shizukuBinderManager.openWirelessDebuggingSettings()
    }

    @JavascriptInterface
    fun ensureEmbeddedTermuxJson(): String {
        if (!requireTrustedBridgeOrigin()) return UNTRUSTED_ORIGIN_JSON
        val status = activity.keepAliveService?.ensureEmbeddedTermuxAsync()
        return status?.toJson()?.toString()
            ?: """{"ready":false,"state":"BOOTSTRAP_UNAVAILABLE","status":"bootstrap_unavailable"}"""
    }

    @JavascriptInterface
    fun emergencyStopShizuku(): String {
        if (!requireTrustedBridgeOrigin()) return UNTRUSTED_ORIGIN_JSON
        return performEmergencyStop(
            disarmAndKillSwitch = { activity.shizukuBinderManager.disarmAndKillSwitch() },
            abortActiveRuns = { reason -> OsmatKeepAliveService.abortAllActiveRuns(reason) },
            refreshShizukuJson = { activity.shizukuBinderManager.refreshState().toJson() },
        )
    }

    @JavascriptInterface
    fun openPowerWhitelistSettings(): Boolean {
        if (!requireTrustedBridgeOrigin()) return false
        return VivoPowerGuide.openBackgroundPowerSettings(activity)
    }

    @JavascriptInterface
    fun isIgnoringBatteryOptimizations(): Boolean {
        if (!requireTrustedBridgeOrigin()) return false
        return VivoPowerGuide.isIgnoringBatteryOptimizations(appContext)
    }

    @JavascriptInterface
    fun requestIgnoreBatteryOptimizations(): Boolean {
        if (!requireTrustedBridgeOrigin()) return false
        return VivoPowerGuide.requestIgnoreBatteryOptimizations(activity)
    }

    @JavascriptInterface
    fun openAutoStartSettings(): Boolean {
        if (!requireTrustedBridgeOrigin()) return false
        return VivoPowerGuide.openAutoStartSettings(activity)
    }

    @JavascriptInterface
    fun requestBiometricApproval(action: String, target: String, nonce: String): String {
        if (!requireTrustedBridgeOrigin()) return UNTRUSTED_ORIGIN_JSON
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
    fun getNowPlayingJson(): String {
        if (!requireTrustedBridgeOrigin()) return UNTRUSTED_ORIGIN_JSON
        return activity.nowPlayingController.snapshotJson()
    }

    @JavascriptInterface
    fun dispatchMediaAction(action: String, seekPositionMs: Long): String {
        if (!requireTrustedBridgeOrigin()) return UNTRUSTED_ORIGIN_JSON
        return activity.nowPlayingController.dispatchTransportAction(
            action = action,
            seekPositionMs = seekPositionMs.takeIf { it >= 0L },
        )
    }

    @JavascriptInterface
    fun getShizukuDiagnosticsJson(): String {
        if (!requireTrustedBridgeOrigin()) return UNTRUSTED_ORIGIN_JSON
        return buildJsonObject {
            put("armed", activity.shizukuController.isArmed)
            put("canDumpDisplay0", activity.shizukuController.canDumpUiXml(ShizukuController.PHYSICAL_DISPLAY_ID))
            put("canDumpVirtualDisplay", activity.shizukuController.canDumpUiXml(1))
            put("phantomProcessCheckCommand", activity.shizukuController.buildPhantomProcessCheckCommand())
            put("shizuku", activity.shizukuBinderManager.refreshState().toJson())
        }.toString()
    }

    @JavascriptInterface
    fun disarmShizuku() {
        if (!requireTrustedBridgeOrigin()) return
        activity.shizukuBinderManager.disarmAndKillSwitch()
    }

    @JavascriptInterface
    fun getSafeAreaInsetsJson(): String {
        if (!requireTrustedBridgeOrigin()) return UNTRUSTED_ORIGIN_JSON
        return activity.getSafeAreaInsetsJson()
    }

    @JavascriptInterface
    fun setSystemBarTheme(isDark: Boolean) {
        if (!requireTrustedBridgeOrigin()) return
        setSystemBarAppearance(isDark, false)
    }

    @JavascriptInterface
    fun setSystemBarAppearance(isDarkTheme: Boolean, darkTopBackdrop: Boolean) {
        if (!requireTrustedBridgeOrigin()) return
        activity.applySystemBarAppearance(isDarkTheme, darkTopBackdrop)
    }

    @JavascriptInterface
    fun performHaptic(kind: String) {
        if (!requireTrustedBridgeOrigin()) return
        activity.performWebViewHaptic(kind)
    }

    @JavascriptInterface
    fun copyToClipboard(label: String, text: String): Boolean {
        if (!requireTrustedBridgeOrigin()) return false
        return runCatching {
            val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return false
            clipboard.setPrimaryClip(ClipData.newPlainText(label.ifBlank { "Osmat" }, text))
            true
        }.getOrDefault(false)
    }

    @JavascriptInterface
    fun getNotificationPermissionState(): String {
        if (!requireTrustedBridgeOrigin()) return ""
        return OsmatNotificationHelper.getNotificationPermissionState(activity)
    }

    @JavascriptInterface
    fun requestNotificationPermission(): Boolean {
        if (!requireTrustedBridgeOrigin()) return false
        if (OsmatNotificationHelper.isNotificationPermissionGranted(activity)) {
            OsmatNotificationHelper.ensureAlertChannel(activity)
            return true
        }
        activity.runOnUiThread { OsmatNotificationHelper.requestOrOpenNotificationPermission(activity, activity.notifPermLauncher) }
        return false
    }

    @JavascriptInterface
    fun openNotificationSettings(): Boolean {
        if (!requireTrustedBridgeOrigin()) return false
        activity.runOnUiThread { OsmatNotificationHelper.openAppNotificationSettings(activity) }
        return true
    }

    @JavascriptInterface
    fun isAlertChannelHeadsUpReady(): Boolean {
        if (!requireTrustedBridgeOrigin()) return false
        return OsmatNotificationHelper.isAlertChannelHeadsUpReady(appContext)
    }

    @JavascriptInterface
    fun openAlertChannelSettings(): Boolean {
        if (!requireTrustedBridgeOrigin()) return false
        activity.runOnUiThread { OsmatNotificationHelper.openAlertChannelSettings(activity) }
        return true
    }

    @JavascriptInterface
    fun setNativeAlertsEnabled(enabled: Boolean): Boolean {
        if (!requireTrustedBridgeOrigin()) return false
        return OsmatNotificationHelper.setAlertsEnabled(appContext, enabled)
    }

    @JavascriptInterface
    fun postAlertNotification(title: String, body: String): Boolean {
        if (!requireTrustedBridgeOrigin()) return false
        return OsmatNotificationHelper.postAlertNotification(activity, title, body)
    }

    @JavascriptInterface
    fun postAlertNotification(title: String, body: String, sessionId: String?): Boolean {
        if (!requireTrustedBridgeOrigin()) return false
        return OsmatNotificationHelper.postAlertNotification(activity, title, body, sessionId)
    }

    @JavascriptInterface
    fun playAlertSound(): Boolean {
        if (!requireTrustedBridgeOrigin()) return false
        return OsmatNotificationHelper.playAlertSound(activity)
    }

    @JavascriptInterface
    fun isPersistentKeepAliveEnabled(): Boolean {
        if (!requireTrustedBridgeOrigin()) return false
        return OsmatNotificationHelper.isPersistentKeepAliveEnabled(appContext)
    }

    @JavascriptInterface
    fun setPersistentKeepAliveEnabled(enabled: Boolean): Boolean {
        if (!requireTrustedBridgeOrigin()) return false
        OsmatNotificationHelper.setPersistentKeepAliveEnabled(appContext, enabled)
        activity.runOnUiThread { OsmatNotificationHelper.syncPersistentKeepAlive(appContext, enabled, activity.keepAliveService) }
        return enabled
    }

    @JavascriptInterface
    fun getFcmStatusJson(): String {
        if (!requireTrustedBridgeOrigin()) return UNTRUSTED_ORIGIN_JSON
        return OsmatPushManager.buildStatusJson(appContext)
    }

    @JavascriptInterface
    fun refreshFcmToken(): Boolean {
        if (!requireTrustedBridgeOrigin()) return false
        return OsmatPushManager.refreshTokenAsync(appContext)
    }

    @JavascriptInterface
    fun canDrawOverlays(): Boolean {
        if (!requireTrustedBridgeOrigin()) return false
        return OsmatWorkOverlayManager.isOverlayPermissionGranted(appContext)
    }

    @JavascriptInterface
    fun requestOverlayPermission(): Boolean {
        if (!requireTrustedBridgeOrigin()) return false
        return OsmatWorkOverlayManager.requestOverlayPermission(activity)
    }

    @JavascriptInterface
    fun isWorkOverlayEnabled(): Boolean {
        if (!requireTrustedBridgeOrigin()) return false
        return OsmatWorkOverlayManager.isEnabled(appContext)
    }

    @JavascriptInterface
    fun releaseAbi(): String {
        if (!requireTrustedBridgeOrigin()) return ""
        return BuildConfig.FLAVOR
    }

    @JavascriptInterface
    fun isAppInForeground(): Boolean {
        if (!requireTrustedBridgeOrigin()) return false
        return OsmatNotificationHelper.taskInForeground
    }

    @JavascriptInterface
    fun setWorkOverlayEnabled(enabled: Boolean): Boolean {
        if (!requireTrustedBridgeOrigin()) return false
        OsmatWorkOverlayManager.setEnabled(appContext, enabled)
        return enabled
    }

    @JavascriptInterface
    fun syncRemoteWork(update: String) {
        if (!requireTrustedBridgeOrigin()) return
        OsmatWorkOverlayManager.syncRemoteWork(update)
    }

    @JavascriptInterface
    fun isRemoteWorkVisible(runnerId: String, hubSessionId: String): Boolean {
        if (!requireTrustedBridgeOrigin()) return false
        return OsmatWorkOverlayManager.isRemoteWorkVisible(runnerId, hubSessionId)
    }

    @JavascriptInterface
    fun setOverlayToolActivity(enabled: Boolean) {
        if (!requireTrustedBridgeOrigin()) return
        OsmatWorkOverlayManager.setToolActivity(enabled)
    }

    @JavascriptInterface
    fun setActiveSessionKey(key: String) {
        if (!requireTrustedBridgeOrigin()) return
        hasExplicitActiveSessionSync = true
        OsmatNotificationHelper.activeSessionKey = key.trim()
        OsmatWorkOverlayManager.onSessionChanged(activity)
    }

    @JavascriptInterface
    fun setFloatingSessionKey(key: String) {
        if (!requireTrustedBridgeOrigin()) return
        activity.floatingSessionKey = key.trim()
        OsmatNotificationHelper.visibleSessionKey = activity.floatingSessionKey
        val mirrored = resolveMirroredActiveSessionKey(
            currentActiveSessionKey = OsmatNotificationHelper.activeSessionKey,
            floatingSessionKey = key,
            explicitActiveSessionSync = hasExplicitActiveSessionSync,
        )
        if (!hasExplicitActiveSessionSync) {
            OsmatNotificationHelper.activeSessionKey = mirrored
        }
        OsmatNotificationHelper.clearVisibleSessionNotifications(activity)
        OsmatWorkOverlayManager.onSessionChanged(activity)
    }

    @JavascriptInterface
    fun setOverlayAppearance(dark: Boolean, fill: String, ink: String) {
        if (!requireTrustedBridgeOrigin()) return
        OsmatWorkOverlayManager.setAppearance(dark, fill, ink)
    }

    @JavascriptInterface
    fun setTaskAlerts(enabled: Boolean, replies: Boolean, approvals: Boolean) {
        if (!requireTrustedBridgeOrigin()) return
        OsmatNotificationHelper.setTaskAlerts(appContext, enabled, replies, approvals)
    }

    @JavascriptInterface
    fun setTaskErrorAlerts(errors: Boolean) {
        if (!requireTrustedBridgeOrigin()) return
        OsmatNotificationHelper.setTaskErrorAlerts(appContext, errors)
    }

    @JavascriptInterface
    fun consumePendingDeepLinkSession(): String {
        if (!requireTrustedBridgeOrigin()) return ""
        return activity.consumePendingDeepLinkSession()
    }

    @JavascriptInterface
    fun retryWorkbenchLoad(): Boolean = activity.retryWorkbenchLoadFromBridge()

    internal companion object {
        internal const val UNTRUSTED_ORIGIN_JSON = """{"ok":false,"error":"untrusted_origin"}"""

        internal fun performEmergencyStop(
            disarmAndKillSwitch: () -> Unit,
            abortActiveRuns: (reason: String) -> List<String>,
            refreshShizukuJson: () -> JsonObject,
        ): String {
            val abortedRuns = abortActiveRuns("Emergency stop activated from app.")
            disarmAndKillSwitch()
            return buildJsonObject {
                put("ok", true)
                put("disarmed", true)
                put("abortedRuns", buildJsonArray { abortedRuns.forEach(::add) })
                put("shizuku", refreshShizukuJson())
            }.toString()
        }

        internal fun resolveMirroredActiveSessionKey(
            currentActiveSessionKey: String,
            floatingSessionKey: String,
            explicitActiveSessionSync: Boolean,
        ): String = if (explicitActiveSessionSync) currentActiveSessionKey else floatingSessionKey.trim()
    }
}
