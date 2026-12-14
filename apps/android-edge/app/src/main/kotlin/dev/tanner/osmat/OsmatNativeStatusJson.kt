package dev.tanner.osmat

import android.content.Context
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.OsmatKeepAliveService
import dev.tanner.osmat.keepalive.VivoPowerGuide
import dev.tanner.osmat.privilege.EmbeddedTermuxBootstrap
import dev.tanner.osmat.privilege.ShizukuBinderManager
import dev.tanner.osmat.security.NotificationOwnerHandoff
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.File

/**
 * Pure JSON snapshot builders for [MainActivity.OsmatAndroidBridge] status endpoints.
 * Keeps `MainActivity.kt` focused on Android lifecycle and WebView bridging.
 *
 * Author: Tanner
 */
internal object OsmatNativeStatusJson {

    fun buildEdgeStatusJson(
        appContext: Context,
        secureStore: SecureConfigStore,
        boundPort: Int,
        loopbackToken: String,
        shizukuArmed: Boolean,
    ): String {
        val hermesInstalled = NotificationOwnerHandoff.isLegacyHermesInstalled(appContext)
        val handoffDone = runCatching { secureStore.isHandoffCompleted() }.getOrDefault(false)
        return buildJsonObject {
            put("version", LoopbackControlServer.SERVER_VERSION)
            put("applicationId", NotificationOwnerHandoff.OSMAT_PACKAGE)
            put("loopbackPort", boundPort)
            put("loopbackToken", loopbackToken)
            put("vivoOrIqoo", VivoPowerGuide.isVivoDevice())
            put("cgroupFrozen", VivoPowerGuide.inspectCurrentCgroupFrozen())
            put("hermesInstalled", hermesInstalled)
            put(
                "suppressDuplicatePush",
                NotificationOwnerHandoff.shouldSuppressDuplicatePush(hermesInstalled, handoffDone),
            )
            put("shizukuArmed", shizukuArmed)
        }.toString()
    }

    fun buildFullNativeStatusJson(
        appContext: Context,
        secureStore: SecureConfigStore,
        keepAliveService: OsmatKeepAliveService?,
        shizukuBinderManager: ShizukuBinderManager,
        loopbackToken: String,
    ): String {
        val hermesInstalled = NotificationOwnerHandoff.isLegacyHermesInstalled(appContext)
        val handoffDone = runCatching { secureStore.isHandoffCompleted() }.getOrDefault(false)
        val workspacePath = File(appContext.filesDir, "workspace").absolutePath
        return buildJsonObject {
            put("ok", true)
            put("version", LoopbackControlServer.SERVER_VERSION)
            put("applicationId", NotificationOwnerHandoff.OSMAT_PACKAGE)
            put("loopbackPort", keepAliveService?.boundPort ?: 0)
            put("loopbackToken", loopbackToken)
            put("shizuku", shizukuBinderManager.refreshState().toJson())
            val rawEmbedded = keepAliveService?.embeddedTermuxStatus()
            val embeddedTermux = if (rawEmbedded?.state == EmbeddedTermuxBootstrap.STATE_NOT_EXTRACTED) {
                keepAliveService.ensureEmbeddedTermuxAsync()
            } else {
                rawEmbedded
            }
            put(
                "termux",
                buildJsonObject {
                    put("installed", embeddedTermux?.ready == true || embeddedTermux?.state == EmbeddedTermuxBootstrap.STATE_INSTALLING)
                    put("runCommandGranted", embeddedTermux?.ready == true)
                    put("prefixAccessible", embeddedTermux?.ready == true)
                    put("builtinShellReady", true)
                    put("embedded", true)
                    put("state", embeddedTermux?.state ?: "POSIX_ONLY")
                    if (embeddedTermux != null) {
                        put("prefixPath", embeddedTermux.prefixPath)
                    }
                },
            )
            if (embeddedTermux != null) {
                put("embeddedTermux", embeddedTermux.toJson())
            }
            put(
                "terminal",
                buildJsonObject {
                    put("ready", true)
                    put("engine", if (embeddedTermux?.ready == true) "embedded-termux" else "posix")
                    put("workspaceRoot", workspacePath)
                },
            )
            put(
                "power",
                buildJsonObject {
                    put("vivoOrIqoo", VivoPowerGuide.isVivoDevice())
                    put("cgroupFrozen", VivoPowerGuide.inspectCurrentCgroupFrozen())
                    put("batteryOptimizationIgnored", VivoPowerGuide.isIgnoringBatteryOptimizations(appContext))
                },
            )
            put(
                "handoff",
                buildJsonObject {
                    put("hermesInstalled", hermesInstalled)
                    put("suppressDuplicatePush", NotificationOwnerHandoff.shouldSuppressDuplicatePush(hermesInstalled, handoffDone))
                },
            )
            put("config", secureStore.getGatewayConfig().toPublicJson())
        }.toString()
    }
}
