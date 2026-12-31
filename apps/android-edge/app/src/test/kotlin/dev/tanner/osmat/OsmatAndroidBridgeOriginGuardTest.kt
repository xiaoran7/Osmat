package dev.tanner.osmat

import android.webkit.JavascriptInterface
import dev.tanner.osmat.keepalive.OsmatNotificationHelper
import dev.tanner.osmat.keepalive.WebViewRecoveryHelper
import dev.tanner.osmat.keepalive.WebViewSecurityPolicy
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.lang.reflect.Method

/**
 * JVM regression suite for [OsmatAndroidBridge] trusted-origin guards.
 * Verifies fail-closed responses and zero native side effects on untrusted origins,
 * trusted loopback/packaged-asset execution, and fallback [OsmatAndroidBridge.retryWorkbenchLoad]
 * delegation via [WebViewRecoveryHelper.isRetryAllowedOrigin].
 *
 * Author: Tanner
 */
class OsmatAndroidBridgeOriginGuardTest {

    private var savedForegroundVisible: Boolean = false
    private var savedVisibleSessionKey: String? = null
    private var savedScreenInteractiveProvider: () -> Boolean = { true }
    private var savedActiveSessionKey: String = ""

    @Before
    fun setUp() {
        savedForegroundVisible = OsmatNotificationHelper.isForegroundVisible
        savedScreenInteractiveProvider = OsmatNotificationHelper.screenInteractiveProvider
        savedActiveSessionKey = OsmatNotificationHelper.activeSessionKey
        savedVisibleSessionKey = OsmatNotificationHelper.visibleSessionKey
    }

    @After
    fun tearDown() {
        OsmatNotificationHelper.isForegroundVisible = savedForegroundVisible
        OsmatNotificationHelper.screenInteractiveProvider = savedScreenInteractiveProvider
        OsmatNotificationHelper.activeSessionKey = savedActiveSessionKey
        OsmatNotificationHelper.visibleSessionKey = savedVisibleSessionKey
    }

    private fun newStubActivity(): MainActivity = runCatching {
        MainActivity()
    }.getOrElse {
        val unsafeClass = Class.forName("sun.misc.Unsafe")
        val theUnsafe = unsafeClass.getDeclaredField("theUnsafe").apply { isAccessible = true }.get(null)
        val allocateInstance = unsafeClass.getMethod("allocateInstance", Class::class.java)
        allocateInstance.invoke(theUnsafe, MainActivity::class.java) as MainActivity
    }

    private fun bridgeForOrigin(
        activity: MainActivity = newStubActivity(),
        currentUrl: String?,
        loopbackPort: Int,
        onCheck: (() -> Unit)? = null,
    ): OsmatAndroidBridge = OsmatAndroidBridge(
        activity = activity,
        isTrustedOrigin = {
            onCheck?.invoke()
            WebViewSecurityPolicy.isTrustedBridgeOrigin(currentUrl, loopbackPort)
        },
    )

    @Test
    fun untrustedOrigin_blocksJsonBooleanStringAndUnitBridgeMethodsWithZeroSideEffects() {
        val activity = newStubActivity()
        activity.floatingSessionKey = "initial-float"
        OsmatNotificationHelper.isForegroundVisible = true
        OsmatNotificationHelper.screenInteractiveProvider = { true }
        OsmatNotificationHelper.activeSessionKey = "initial-active"

        var originChecks = 0
        val bridge = bridgeForOrigin(
            activity = activity,
            currentUrl = "https://evil.example/phish.html",
            loopbackPort = 4391,
            onCheck = { originChecks += 1 },
        )

        // JSON methods fail closed with deterministic untrusted_origin JSON
        assertEquals(OsmatAndroidBridge.UNTRUSTED_ORIGIN_JSON, bridge.getEdgeStatusJson())
        assertEquals(OsmatAndroidBridge.UNTRUSTED_ORIGIN_JSON, bridge.getFullNativeStatusJson())
        assertEquals(OsmatAndroidBridge.UNTRUSTED_ORIGIN_JSON, bridge.ensureEmbeddedTermuxJson())
        assertEquals(OsmatAndroidBridge.UNTRUSTED_ORIGIN_JSON, bridge.emergencyStopShizuku())
        assertEquals(
            OsmatAndroidBridge.UNTRUSTED_ORIGIN_JSON,
            bridge.requestBiometricApproval("shizuku_arm", "display:0", "nonce-1"),
        )
        assertEquals(OsmatAndroidBridge.UNTRUSTED_ORIGIN_JSON, bridge.getNowPlayingJson())
        assertEquals(OsmatAndroidBridge.UNTRUSTED_ORIGIN_JSON, bridge.dispatchMediaAction("play", -1L))
        assertEquals(OsmatAndroidBridge.UNTRUSTED_ORIGIN_JSON, bridge.getShizukuDiagnosticsJson())
        assertEquals(OsmatAndroidBridge.UNTRUSTED_ORIGIN_JSON, bridge.getSafeAreaInsetsJson())
        assertEquals(OsmatAndroidBridge.UNTRUSTED_ORIGIN_JSON, bridge.getFcmStatusJson())

        // Boolean methods fail closed with false
        assertFalse(bridge.openExternalLink("https://example.com", false))
        assertFalse(bridge.requestShizukuPermission())
        assertFalse(bridge.openShizukuApp())
        assertFalse(bridge.openWirelessDebuggingSettings())
        assertFalse(bridge.openPowerWhitelistSettings())
        assertFalse(bridge.isIgnoringBatteryOptimizations())
        assertFalse(bridge.requestIgnoreBatteryOptimizations())
        assertFalse(bridge.openAutoStartSettings())
        assertFalse(bridge.copyToClipboard("label", "secret"))
        assertFalse(bridge.requestNotificationPermission())
        assertFalse(bridge.openNotificationSettings())
        assertFalse(bridge.isAlertChannelHeadsUpReady())
        assertFalse(bridge.openAlertChannelSettings())
        assertFalse(bridge.setNativeAlertsEnabled(true))
        assertFalse(bridge.postAlertNotification("title", "body"))
        assertFalse(bridge.postAlertNotification("title", "body", "sess-1"))
        assertFalse(bridge.playAlertSound())
        assertFalse(bridge.isPersistentKeepAliveEnabled())
        assertFalse(bridge.setPersistentKeepAliveEnabled(true))
        assertFalse(bridge.refreshFcmToken())
        assertFalse(bridge.canDrawOverlays())
        assertFalse(bridge.requestOverlayPermission())
        assertFalse(bridge.isWorkOverlayEnabled())
        assertFalse(bridge.isAppInForeground())
        assertFalse(bridge.setWorkOverlayEnabled(true))
        assertFalse(bridge.isRemoteWorkVisible("runner-1", "hub-1"))

        // Non-JSON String getters fail closed with ""
        assertEquals("", bridge.getLoopbackToken())
        assertEquals("", bridge.getNotificationPermissionState())
        assertEquals("", bridge.releaseAbi())
        assertEquals("", bridge.consumePendingDeepLinkSession())

        // Unit methods return early with zero native state mutation
        bridge.startDictation("dict-1", "zh-CN")
        bridge.finishDictation("dict-1", true)
        bridge.setRemoteLandscape(true)
        bridge.disarmShizuku()
        bridge.setSystemBarTheme(true)
        bridge.setSystemBarAppearance(true, true)
        bridge.performHaptic("confirm")
        bridge.syncRemoteWork("""{"active":true}""")
        bridge.setOverlayToolActivity(true)
        bridge.setActiveSessionKey("attacker-session")
        bridge.setFloatingSessionKey("attacker-float")
        bridge.setOverlayAppearance(true, "#000000", "#ffffff")
        bridge.setTaskAlerts(false, false, false)
        bridge.setTaskErrorAlerts(false)

        assertEquals("initial-active", OsmatNotificationHelper.activeSessionKey)
        assertEquals(savedVisibleSessionKey, OsmatNotificationHelper.visibleSessionKey)
        assertEquals("initial-float", activity.floatingSessionKey)
        assertTrue(originChecks >= 54)
    }

    @Test
    fun trustedLoopbackAndPackagedAssetOrigins_allowBridgeMethodsToExecute() {
        OsmatNotificationHelper.isForegroundVisible = true
        OsmatNotificationHelper.screenInteractiveProvider = { true }
        OsmatNotificationHelper.activeSessionKey = ""

        val loopbackActivity = newStubActivity()
        loopbackActivity.floatingSessionKey = ""
        val loopbackBridge = bridgeForOrigin(
            activity = loopbackActivity,
            currentUrl = "http://127.0.0.1:4391/index.html?osmat_token=tok_123",
            loopbackPort = 4391,
        )

        assertTrue(loopbackBridge.requireTrustedBridgeOrigin())
        assertEquals(BuildConfig.FLAVOR, loopbackBridge.releaseAbi())
        assertTrue(loopbackBridge.isAppInForeground())

        val termuxJson = Json.parseToJsonElement(loopbackBridge.ensureEmbeddedTermuxJson()).jsonObject
        assertEquals("bootstrap_unavailable", termuxJson["status"]?.jsonPrimitive?.contentOrNull)

        val biometricJson = Json.parseToJsonElement(
            loopbackBridge.requestBiometricApproval("approve_tool", "workspace:1", "nonce-abc"),
        ).jsonObject
        assertEquals(true, biometricJson["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("prompt_dispatched", biometricJson["status"]?.jsonPrimitive?.contentOrNull)
        assertEquals("nonce-abc", biometricJson["nonce"]?.jsonPrimitive?.contentOrNull)

        val insetsJson = Json.parseToJsonElement(loopbackBridge.getSafeAreaInsetsJson()).jsonObject
        assertTrue(insetsJson.containsKey("top"))
        assertNotEquals(OsmatAndroidBridge.UNTRUSTED_ORIGIN_JSON, loopbackBridge.getSafeAreaInsetsJson())

        OsmatNotificationHelper.activeSessionKey = "prior-active"
        loopbackBridge.setActiveSessionKey("   ")
        assertEquals("", OsmatNotificationHelper.activeSessionKey)
        loopbackBridge.setFloatingSessionKey("float-trusted-1")
        assertEquals("float-trusted-1", loopbackActivity.floatingSessionKey)
        assertEquals("float-trusted-1", OsmatNotificationHelper.visibleSessionKey)
        loopbackBridge.setActiveSessionKey("ah:pc::session")
        loopbackBridge.setFloatingSessionKey("")
        assertFalse(OsmatNotificationHelper.isSessionInForeground("ah:pc::session"))
        loopbackBridge.setFloatingSessionKey("ah:pc::session")
        assertTrue(OsmatNotificationHelper.isSessionInForeground("ah:pc::session"))

        // Packaged asset origin is also trusted
        val assetBridge = bridgeForOrigin(
            currentUrl = "file:///android_asset/web/index.html",
            loopbackPort = 0,
        )
        assertTrue(assetBridge.requireTrustedBridgeOrigin())
        assertEquals(BuildConfig.FLAVOR, assetBridge.releaseAbi())
        assertTrue(assetBridge.isAppInForeground())
    }

    @Test
    fun everyGuardedJavascriptInterfaceMethod_failsClosedOnUntrustedOrigin() {
        var guardInvocations = 0
        val bridge = OsmatAndroidBridge(
            activity = newStubActivity(),
            isTrustedOrigin = {
                guardInvocations += 1
                false
            },
        )

        val jsMethods = OsmatAndroidBridge::class.java.declaredMethods
            .filter { it.isAnnotationPresent(JavascriptInterface::class.java) }
            .sortedBy { "${it.name}(${it.parameterTypes.joinToString(",") { p -> p.simpleName }})" }

        assertTrue("Expected @JavascriptInterface methods on OsmatAndroidBridge", jsMethods.size >= 40)

        for (method in jsMethods) {
            if (method.name == "retryWorkbenchLoad") continue
            val before = guardInvocations
            val result = invokeWithSampleArgs(bridge, method)
            assertEquals("Expected guard check for ${method.name}", before + 1, guardInvocations)

            when (method.returnType) {
                java.lang.Boolean.TYPE -> assertEquals(
                    "Boolean bridge method ${method.name} must return false when untrusted",
                    false,
                    result,
                )
                String::class.java -> {
                    val expected = if (method.name in NON_JSON_STRING_METHODS) {
                        ""
                    } else {
                        OsmatAndroidBridge.UNTRUSTED_ORIGIN_JSON
                    }
                    assertEquals(
                        "String bridge method ${method.name} must fail closed when untrusted",
                        expected,
                        result,
                    )
                }
                Void.TYPE -> Unit
                else -> error("Unexpected @JavascriptInterface return type ${method.returnType} on ${method.name}")
            }
        }
    }

    @Test
    fun retryWorkbenchLoad_bypassesTrustedOriginGuardAndSupportsFallbackHtmlRecovery() {
        var trustedGuardCalled = false
        val bridge = OsmatAndroidBridge(
            activity = newStubActivity(),
            isTrustedOrigin = {
                trustedGuardCalled = true
                false
            },
        )

        // retryWorkbenchLoad delegates directly to MainActivity.retryWorkbenchLoadFromBridge()
        // without calling requireTrustedBridgeOrigin().
        assertFalse(bridge.retryWorkbenchLoad())
        assertFalse("retryWorkbenchLoad must not be blocked by requireTrustedBridgeOrigin()", trustedGuardCalled)

        // Fallback HTML (http://127.0.0.1/ when loadedLoopbackPort == 0) is rejected by
        // isTrustedBridgeOrigin() but allowed by WebViewRecoveryHelper.isRetryAllowedOrigin().
        assertFalse(WebViewSecurityPolicy.isTrustedBridgeOrigin(WebViewRecoveryHelper.FALLBACK_BASE_URL, 0))
        assertTrue(
            WebViewRecoveryHelper.isRetryAllowedOrigin(
                currentUrl = WebViewRecoveryHelper.FALLBACK_BASE_URL,
                loadedLoopbackPort = 0,
                boundPort = 0,
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.isRetryAllowedOrigin(
                currentUrl = "https://evil.example/",
                loadedLoopbackPort = 0,
                boundPort = 0,
            ),
        )
    }

    private fun invokeWithSampleArgs(bridge: OsmatAndroidBridge, method: Method): Any? {
        val args: Array<Any?> = Array(method.parameterTypes.size) { index ->
            when (method.parameterTypes[index]) {
                String::class.java -> "sample"
                java.lang.Boolean.TYPE -> true
                java.lang.Long.TYPE -> 0L
                java.lang.Integer.TYPE -> 0
                else -> null
            }
        }
        return method.invoke(bridge, *args)
    }

    private companion object {
        private val NON_JSON_STRING_METHODS = setOf(
            "getLoopbackToken",
            "getNotificationPermissionState",
            "releaseAbi",
            "consumePendingDeepLinkSession",
        )
    }
}
