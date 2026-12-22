package dev.tanner.osmat

import android.app.NotificationManager
import dev.tanner.osmat.keepalive.AndroidRunRegistry
import dev.tanner.osmat.keepalive.ApprovalActionReceiver
import dev.tanner.osmat.keepalive.ManualNotificationPermissionAction
import dev.tanner.osmat.keepalive.OsmatKeepAliveService
import dev.tanner.osmat.keepalive.OsmatNotificationHelper
import dev.tanner.osmat.keepalive.OsmatProactivePermissionStep
import dev.tanner.osmat.keepalive.RemoteWork
import dev.tanner.osmat.keepalive.RemoteWorkMonitor
import dev.tanner.osmat.keepalive.StartupNotificationPromptAction
import dev.tanner.osmat.keepalive.VivoPowerGuide
import dev.tanner.osmat.keepalive.WorkApproval
import dev.tanner.osmat.keepalive.evaluateOsmatAlertChannelReady
import dev.tanner.osmat.keepalive.isOsmatOemManualFloatRom
import dev.tanner.osmat.keepalive.resolveManualNotificationPermissionAction
import dev.tanner.osmat.keepalive.resolveOsmatProactivePermissionStep
import dev.tanner.osmat.keepalive.resolveStartupNotificationPromptAction
import dev.tanner.osmat.keepalive.shouldMarkPermanentlyDeniedAfterDenial
import dev.tanner.osmat.privilege.TwinNotificationListener
import dev.tanner.osmat.push.AgentHubFcmPayloadHandler
import dev.tanner.osmat.push.OsmatPushManager
import dev.tanner.osmat.push.computeAgentHubFcmSyncFingerprint
import dev.tanner.osmat.security.NotificationOwnerHandoff
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class OsmatNotificationAndPushTest {

    @Test
    fun `startup permission state machine handles API 32, targetSdk 36 runtime retries, and permanent backoff`() {
        // API 32 does not prompt runtime POST_NOTIFICATIONS
        assertEquals(
            StartupNotificationPromptAction.NONE,
            resolveStartupNotificationPromptAction(
                sdkInt = 32,
                targetSdkVersion = 36,
                hasPermission = false,
                alreadyRequestedThisLaunch = false,
                promptAttempts = 0,
                permanentlyDenied = false,
                shouldShowRationale = false,
            ),
        )
        // Already granted never prompts
        assertEquals(
            StartupNotificationPromptAction.NONE,
            resolveStartupNotificationPromptAction(
                sdkInt = 36,
                targetSdkVersion = 36,
                hasPermission = true,
                alreadyRequestedThisLaunch = false,
                promptAttempts = 0,
                permanentlyDenied = false,
                shouldShowRationale = false,
            ),
        )
        // Fresh install on API 36 / targetSdk 36 prompts runtime dialog
        assertEquals(
            StartupNotificationPromptAction.RUNTIME_DIALOG,
            resolveStartupNotificationPromptAction(
                sdkInt = 36,
                targetSdkVersion = 36,
                hasPermission = false,
                alreadyRequestedThisLaunch = false,
                promptAttempts = 0,
                permanentlyDenied = false,
                shouldShowRationale = false,
            ),
        )
        // Single-launch debounce blocks second prompt in same launch
        assertEquals(
            StartupNotificationPromptAction.NONE,
            resolveStartupNotificationPromptAction(
                sdkInt = 36,
                targetSdkVersion = 36,
                hasPermission = false,
                alreadyRequestedThisLaunch = true,
                promptAttempts = 1,
                permanentlyDenied = false,
                shouldShowRationale = true,
            ),
        )
        // First denial retries on next cold launch
        assertEquals(
            StartupNotificationPromptAction.RUNTIME_DIALOG,
            resolveStartupNotificationPromptAction(
                sdkInt = 36,
                targetSdkVersion = 36,
                hasPermission = false,
                alreadyRequestedThisLaunch = false,
                promptAttempts = 1,
                permanentlyDenied = false,
                shouldShowRationale = true,
            ),
        )
        // Permanently denied backs off automatically
        assertEquals(
            StartupNotificationPromptAction.NONE,
            resolveStartupNotificationPromptAction(
                sdkInt = 36,
                targetSdkVersion = 36,
                hasPermission = false,
                alreadyRequestedThisLaunch = false,
                promptAttempts = 2,
                permanentlyDenied = true,
                shouldShowRationale = false,
            ),
        )
        // If OS resets permission state so rationale is true again, allow prompt
        assertEquals(
            StartupNotificationPromptAction.RUNTIME_DIALOG,
            resolveStartupNotificationPromptAction(
                sdkInt = 36,
                targetSdkVersion = 36,
                hasPermission = false,
                alreadyRequestedThisLaunch = false,
                promptAttempts = 2,
                permanentlyDenied = true,
                shouldShowRationale = true,
            ),
        )
    }

    @Test
    fun `startup permission state machine handles targetSdk 28 compat channel and one cold-launch retry`() {
        // Fresh install on API 36 / targetSdk 28 uses compat channel + guide path
        assertEquals(
            StartupNotificationPromptAction.COMPAT_CHANNEL_AND_GUIDE,
            resolveStartupNotificationPromptAction(
                sdkInt = 36,
                targetSdkVersion = 28,
                hasPermission = false,
                alreadyRequestedThisLaunch = false,
                promptAttempts = 0,
                permanentlyDenied = false,
                shouldShowRationale = false,
            ),
        )
        // Single-launch debounce
        assertEquals(
            StartupNotificationPromptAction.NONE,
            resolveStartupNotificationPromptAction(
                sdkInt = 36,
                targetSdkVersion = 28,
                hasPermission = false,
                alreadyRequestedThisLaunch = true,
                promptAttempts = 0,
                permanentlyDenied = false,
                shouldShowRationale = false,
            ),
        )
        // After 1st dismissal, next cold launch retries once
        assertEquals(
            StartupNotificationPromptAction.COMPAT_CHANNEL_AND_GUIDE,
            resolveStartupNotificationPromptAction(
                sdkInt = 36,
                targetSdkVersion = 28,
                hasPermission = false,
                alreadyRequestedThisLaunch = false,
                promptAttempts = 1,
                permanentlyDenied = false,
                shouldShowRationale = false,
            ),
        )
        // After 2nd dismissal, backs off permanently
        assertEquals(
            StartupNotificationPromptAction.NONE,
            resolveStartupNotificationPromptAction(
                sdkInt = 36,
                targetSdkVersion = 28,
                hasPermission = false,
                alreadyRequestedThisLaunch = false,
                promptAttempts = 2,
                permanentlyDenied = false,
                shouldShowRationale = false,
            ),
        )
        assertEquals(
            StartupNotificationPromptAction.NONE,
            resolveStartupNotificationPromptAction(
                sdkInt = 36,
                targetSdkVersion = 28,
                hasPermission = false,
                alreadyRequestedThisLaunch = false,
                promptAttempts = 1,
                permanentlyDenied = true,
                shouldShowRationale = false,
            ),
        )
    }

    @Test
    fun `manual permission action routes permanently denied and targetSdk 28 directly to system settings`() {
        assertEquals(
            ManualNotificationPermissionAction.ALREADY_GRANTED,
            resolveManualNotificationPermissionAction(36, 28, hasPermission = true, permanentlyDenied = false, shouldShowRationale = false),
        )
        assertEquals(
            ManualNotificationPermissionAction.OPEN_SYSTEM_SETTINGS,
            resolveManualNotificationPermissionAction(36, 28, hasPermission = false, permanentlyDenied = false, shouldShowRationale = false),
        )
        assertEquals(
            ManualNotificationPermissionAction.RUNTIME_DIALOG,
            resolveManualNotificationPermissionAction(36, 36, hasPermission = false, permanentlyDenied = false, shouldShowRationale = false),
        )
        assertEquals(
            ManualNotificationPermissionAction.OPEN_SYSTEM_SETTINGS,
            resolveManualNotificationPermissionAction(36, 36, hasPermission = false, permanentlyDenied = true, shouldShowRationale = false),
        )
        assertEquals(
            ManualNotificationPermissionAction.RUNTIME_DIALOG,
            resolveManualNotificationPermissionAction(36, 36, hasPermission = false, permanentlyDenied = true, shouldShowRationale = true),
        )
        assertFalse(shouldMarkPermanentlyDeniedAfterDenial(32, promptedBefore = true, canShowRationale = false))
        assertFalse(shouldMarkPermanentlyDeniedAfterDenial(36, promptedBefore = false, canShowRationale = false))
        assertFalse(shouldMarkPermanentlyDeniedAfterDenial(36, promptedBefore = true, canShowRationale = true))
        assertTrue(shouldMarkPermanentlyDeniedAfterDenial(36, promptedBefore = true, canShowRationale = false))
    }

    @Test
    fun `AgentHub FCM sync fingerprint deduplicates steady state and re-syncs on rotation, auth change, or force`() {
        assertNull(
            computeAgentHubFcmSyncFingerprint(
                enabled = false,
                baseUrl = "https://hub.example.com",
                cookie = "sid=1",
                accessToken = "",
                fcmToken = "fcm_tok_12345678901234567890",
                lastSyncedFingerprint = null,
                force = false,
            ),
        )
        assertNull(
            computeAgentHubFcmSyncFingerprint(
                enabled = true,
                baseUrl = "https://hub.example.com",
                cookie = "",
                accessToken = "",
                fcmToken = "fcm_tok_12345678901234567890",
                lastSyncedFingerprint = null,
                force = false,
            ),
        )
        val firstFp = computeAgentHubFcmSyncFingerprint(
            enabled = true,
            baseUrl = "https://hub.example.com/",
            cookie = "sid=1",
            accessToken = "",
            fcmToken = "fcm_tok_1",
            lastSyncedFingerprint = null,
            force = false,
        )
        assertNotNull(firstFp)
        // Same fingerprint without force skips redundant registration
        assertNull(
            computeAgentHubFcmSyncFingerprint(
                enabled = true,
                baseUrl = "https://hub.example.com",
                cookie = "sid=1",
                accessToken = "",
                fcmToken = "fcm_tok_1",
                lastSyncedFingerprint = firstFp,
                force = false,
            ),
        )
        // Force resync (e.g. post-permission-grant) bypasses steady-state skip
        assertEquals(
            firstFp,
            computeAgentHubFcmSyncFingerprint(
                enabled = true,
                baseUrl = "https://hub.example.com",
                cookie = "sid=1",
                accessToken = "",
                fcmToken = "fcm_tok_1",
                lastSyncedFingerprint = firstFp,
                force = true,
            ),
        )
        // Token rotation or credential change triggers re-sync
        assertNotNull(
            computeAgentHubFcmSyncFingerprint(
                enabled = true,
                baseUrl = "https://hub.example.com",
                cookie = "sid=1",
                accessToken = "",
                fcmToken = "fcm_tok_2",
                lastSyncedFingerprint = firstFp,
                force = false,
            ),
        )
        assertNotNull(
            computeAgentHubFcmSyncFingerprint(
                enabled = true,
                baseUrl = "https://hub.example.com",
                cookie = "sid=2",
                accessToken = "",
                fcmToken = "fcm_tok_1",
                lastSyncedFingerprint = firstFp,
                force = false,
            ),
        )
    }

    @Test
    fun `deep link js encoder safely escapes session keys`() {
        val js = OsmatNotificationHelper.buildDeepLinkJs("ah:pc-1::hub-99")
        assertTrue(js.contains("osmat-open-session"))
        assertTrue(js.contains("\"ah:pc-1::hub-99\""))
    }

    @Test
    fun `oem background power and autostart guides target vivo, xiaomi, oppo, huawei and generic safely`() {
        val vivoPower = VivoPowerGuide.buildBackgroundPowerSpecs(vivoOrIqoo = true, manufacturer = "vivo", brand = "vivo")
        assertEquals(VivoPowerGuide.VIVO_POWER_HIGH_BG_ACTIVITY, vivoPower.first().second)
        assertTrue(vivoPower.any { it.second == VivoPowerGuide.VIVO_ABE_EXCESSIVE_POWER_ACTIVITY })

        val vivoAuto = VivoPowerGuide.buildAutoStartSpecs(manufacturer = "vivo", brand = "iQOO")
        assertEquals(VivoPowerGuide.VIVO_PERM_BG_START_ACTIVITY, vivoAuto.first().second)
        assertTrue(vivoAuto.any { it.second == VivoPowerGuide.VIVO_SECURE_BG_START_ACTIVITY })

        val xiaomiPower = VivoPowerGuide.buildBackgroundPowerSpecs(vivoOrIqoo = false, manufacturer = "Xiaomi", brand = "Redmi")
        assertEquals("com.miui.powerkeeper", xiaomiPower.first().first)

        val oppoPower = VivoPowerGuide.buildBackgroundPowerSpecs(vivoOrIqoo = false, manufacturer = "OnePlus", brand = "OnePlus")
        assertEquals("com.oplus.battery", oppoPower.first().first)

        val huaweiAuto = VivoPowerGuide.buildAutoStartSpecs(manufacturer = "HONOR", brand = "HONOR")
        assertTrue(huaweiAuto.any { it.first == "com.hihonor.systemmanager" })

        val genericPower = VivoPowerGuide.buildBackgroundPowerSpecs(vivoOrIqoo = false, manufacturer = "Google", brand = "Pixel")
        assertTrue(genericPower.isEmpty())
    }

    @Test
    fun `notification owner handoff suppresses duplicate push before handoff and stamps local only`() {
        val handoff = NotificationOwnerHandoff()

        assertTrue(handoff.shouldSuppressDuplicatePush(hermesInstalled = true, handoffCompleted = false))
        assertFalse(handoff.shouldSuppressDuplicatePush(hermesInstalled = true, handoffCompleted = true))
        assertFalse(handoff.shouldSuppressDuplicatePush(hermesInstalled = false, handoffCompleted = false))

        val preHandoff = TwinNotificationListener.stampLocalNotification(
            key = "0|com.tencent.mm|101",
            packageName = "com.tencent.mm",
            title = "Course Reminder",
            text = "Distributed Systems starts in 10m",
            postedAtMs = 1_765_000_000_000L,
            hermesInstalled = true,
            handoffCompleted = false,
        )
        assertTrue(preHandoff.localOnly)
        assertTrue(preHandoff.pushSuppressed)
        assertTrue(preHandoff.toJsonLine().contains("\"local_only\":true"))

        val postHandoff = TwinNotificationListener.stampLocalNotification(
            key = "0|com.tencent.mm|102",
            packageName = "com.tencent.mm",
            title = "Course Reminder",
            text = "Chapter 05 unlocked",
            postedAtMs = 1_765_000_060_000L,
            hermesInstalled = true,
            handoffCompleted = true,
        )
        assertTrue(postHandoff.localOnly)
        assertFalse(postHandoff.pushSuppressed)
    }

    @Test
    fun `lockscreen blocks approval action while permitting deny and alert channel masks push token`() {
        assertTrue(ApprovalActionReceiver.shouldBlockApprovalWhileLocked(ApprovalActionReceiver.ACTION_APPROVE, isKeyguardLocked = true))
        assertFalse(ApprovalActionReceiver.shouldBlockApprovalWhileLocked(ApprovalActionReceiver.ACTION_DENY, isKeyguardLocked = true))
        assertFalse(ApprovalActionReceiver.shouldBlockApprovalWhileLocked(ApprovalActionReceiver.ACTION_APPROVE, isKeyguardLocked = false))

        assertEquals("osmat_alerts_v3", OsmatNotificationHelper.ALERT_CHANNEL_ID)
        assertFalse(OsmatNotificationHelper.DEFAULT_PERSISTENT_KEEPALIVE)
        assertTrue(
            evaluateOsmatAlertChannelReady(
                hasPermission = true,
                importance = NotificationManager.IMPORTANCE_HIGH,
                hasSound = true,
            ),
        )
        assertFalse(
            evaluateOsmatAlertChannelReady(
                hasPermission = false,
                importance = NotificationManager.IMPORTANCE_HIGH,
                hasSound = true,
            ),
        )
        assertFalse(
            evaluateOsmatAlertChannelReady(
                hasPermission = true,
                importance = NotificationManager.IMPORTANCE_DEFAULT,
                hasSound = true,
            ),
        )
        assertFalse(
            evaluateOsmatAlertChannelReady(
                hasPermission = true,
                importance = NotificationManager.IMPORTANCE_HIGH,
                hasSound = false,
            ),
        )
        assertEquals(
            "abcdefghij…456789",
            OsmatPushManager.maskToken("abcdefghij_middle_secret_456789"),
        )
    }

    @Test
    fun `proactive coordinator never locks out targetSdk 28 and escalates battery channel and OEM float`() {
        assertTrue(isOsmatOemManualFloatRom(manufacturer = "vivo", brand = "vivo"))
        assertFalse(isOsmatOemManualFloatRom(manufacturer = "Google", brand = "Pixel"))

        // targetSdk 28 on Android 17 must proactively prompt every cold launch when notifications are off
        assertEquals(
            OsmatProactivePermissionStep.WAIT_COMPAT_THEN_SHEET_NOTIFICATIONS,
            resolveOsmatProactivePermissionStep(
                sdkInt = 36, targetSdkVersion = 28, alertsEnabled = true, hasPermission = false,
                channelHeadsUpReady = false, batteryOptimizationIgnored = false, permanentlyDenied = true,
                shouldShowRationale = false, alreadyRequestedRuntimeThisLaunch = false,
                alreadyCheckedCompatThisLaunch = false, alreadyRequestedBatteryThisLaunch = false,
                autoBatteryPromptedBefore = false, isOemManualFloatRom = true, oemFloatConfirmedV3 = false,
                snoozedNotifThisLaunch = false, snoozedHeadsUpThisLaunch = false,
            ),
        )
        assertEquals(
            OsmatProactivePermissionStep.SHEET_ENABLE_NOTIFICATIONS,
            resolveOsmatProactivePermissionStep(
                sdkInt = 36, targetSdkVersion = 28, alertsEnabled = true, hasPermission = false,
                channelHeadsUpReady = false, batteryOptimizationIgnored = false, permanentlyDenied = true,
                shouldShowRationale = false, alreadyRequestedRuntimeThisLaunch = false,
                alreadyCheckedCompatThisLaunch = true, alreadyRequestedBatteryThisLaunch = false,
                autoBatteryPromptedBefore = false, isOemManualFloatRom = true, oemFloatConfirmedV3 = false,
                snoozedNotifThisLaunch = false, snoozedHeadsUpThisLaunch = false,
            ),
        )
        assertEquals(
            OsmatProactivePermissionStep.REQUEST_BATTERY_EXEMPTION,
            resolveOsmatProactivePermissionStep(
                sdkInt = 36, targetSdkVersion = 28, alertsEnabled = true, hasPermission = true,
                channelHeadsUpReady = true, batteryOptimizationIgnored = false, permanentlyDenied = false,
                shouldShowRationale = false, alreadyRequestedRuntimeThisLaunch = true,
                alreadyCheckedCompatThisLaunch = true, alreadyRequestedBatteryThisLaunch = false,
                autoBatteryPromptedBefore = false, isOemManualFloatRom = true, oemFloatConfirmedV3 = false,
                snoozedNotifThisLaunch = false, snoozedHeadsUpThisLaunch = false,
            ),
        )
        assertEquals(
            OsmatProactivePermissionStep.SHEET_ENABLE_CHANNEL_HEADS_UP,
            resolveOsmatProactivePermissionStep(
                sdkInt = 36, targetSdkVersion = 28, alertsEnabled = true, hasPermission = true,
                channelHeadsUpReady = false, batteryOptimizationIgnored = true, permanentlyDenied = false,
                shouldShowRationale = false, alreadyRequestedRuntimeThisLaunch = true,
                alreadyCheckedCompatThisLaunch = true, alreadyRequestedBatteryThisLaunch = true,
                autoBatteryPromptedBefore = true, isOemManualFloatRom = true, oemFloatConfirmedV3 = false,
                snoozedNotifThisLaunch = false, snoozedHeadsUpThisLaunch = false,
            ),
        )
        assertEquals(
            OsmatProactivePermissionStep.SHEET_CONFIRM_OEM_FLOAT,
            resolveOsmatProactivePermissionStep(
                sdkInt = 36, targetSdkVersion = 28, alertsEnabled = true, hasPermission = true,
                channelHeadsUpReady = true, batteryOptimizationIgnored = true, permanentlyDenied = false,
                shouldShowRationale = false, alreadyRequestedRuntimeThisLaunch = true,
                alreadyCheckedCompatThisLaunch = true, alreadyRequestedBatteryThisLaunch = true,
                autoBatteryPromptedBefore = true, isOemManualFloatRom = true, oemFloatConfirmedV3 = false,
                snoozedNotifThisLaunch = false, snoozedHeadsUpThisLaunch = false,
            ),
        )
        assertEquals(
            OsmatProactivePermissionStep.NONE,
            resolveOsmatProactivePermissionStep(
                sdkInt = 36, targetSdkVersion = 28, alertsEnabled = true, hasPermission = true,
                channelHeadsUpReady = true, batteryOptimizationIgnored = true, permanentlyDenied = false,
                shouldShowRationale = false, alreadyRequestedRuntimeThisLaunch = true,
                alreadyCheckedCompatThisLaunch = true, alreadyRequestedBatteryThisLaunch = true,
                autoBatteryPromptedBefore = true, isOemManualFloatRom = true, oemFloatConfirmedV3 = true,
                snoozedNotifThisLaunch = false, snoozedHeadsUpThisLaunch = false,
            ),
        )
    }

    @Test
    fun `product invariants lock non-persistent WeChat-style alerts as default`() {
        assertFalse(
            OsmatNotificationHelper.DEFAULT_PERSISTENT_KEEPALIVE,
            "Persistent foreground keepalive notification must default to false (WeChat-style transient heads-up alerts).",
        )
        assertEquals("osmat_alerts_v3", OsmatNotificationHelper.ALERT_CHANNEL_ID)
    }

    @Test
    fun `per-session foreground visibility only suppresses the active session and never drops other sessions`() {
        val prevVisible = OsmatNotificationHelper.isForegroundVisible
        val prevKey = OsmatNotificationHelper.activeSessionKey
        try {
            OsmatNotificationHelper.isForegroundVisible = true
            OsmatNotificationHelper.activeSessionKey = "ah:pc-1::sess-a"
            assertTrue(OsmatNotificationHelper.isSessionInForeground("ah:pc-1::sess-a"))
            assertFalse(OsmatNotificationHelper.isSessionInForeground("ah:pc-1::sess-b"))
            assertFalse(OsmatNotificationHelper.isSessionInForeground("local-sess-1"))
            assertFalse(OsmatNotificationHelper.isSessionInForeground(null))
            assertFalse(OsmatNotificationHelper.isSessionInForeground(""))

            OsmatNotificationHelper.activeSessionKey = ""
            assertFalse(OsmatNotificationHelper.isSessionInForeground("ah:pc-1::sess-a"))

            OsmatNotificationHelper.activeSessionKey = "ah:pc-1::sess-a"
            OsmatNotificationHelper.isForegroundVisible = false
            assertFalse(OsmatNotificationHelper.isSessionInForeground("ah:pc-1::sess-a"))
        } finally {
            OsmatNotificationHelper.isForegroundVisible = prevVisible
            OsmatNotificationHelper.activeSessionKey = prevKey
        }
    }

    @Test
    fun `cancel tombstones suppress late approval and question pushes and clear monitor waiting state`() {
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
        try {
            val cancelApproval = assertIs<AgentHubFcmPayloadHandler.ParsedAction.Cancel>(
                AgentHubFcmPayloadHandler.parsePayload(
                    mapOf("type" to "cancel_approval", "approval_id" to "ap-late-1", "runner_id" to "pc", "hub_session_id" to "hub-1"),
                ),
            )
            assertEquals("ah:pc::hub-1", cancelApproval.sessionKey)
            AgentHubFcmPayloadHandler.recordCancelTombstone(cancelApproval.kind, cancelApproval.targetId, nowMs = 1_000L)
            assertTrue(AgentHubFcmPayloadHandler.isCanceledTombstone("approval", "ap-late-1", nowMs = 2_000L))
            assertFalse(AgentHubFcmPayloadHandler.isCanceledTombstone("approval", "ap-other", nowMs = 2_000L))
            assertFalse(AgentHubFcmPayloadHandler.isCanceledTombstone("question", "ap-late-1", nowMs = 2_000L))
            assertFalse(AgentHubFcmPayloadHandler.isCanceledTombstone("approval", "ap-late-1", nowMs = 400_000L))

            val latePost = assertIs<AgentHubFcmPayloadHandler.ParsedAction.Post>(
                AgentHubFcmPayloadHandler.parsePayload(
                    mapOf("type" to "approval", "approval_id" to "ap-late-1", "body" to "run cmd", "runner_id" to "pc", "hub_session_id" to "hub-1"),
                ),
            )
            assertEquals("approval", latePost.kind)
            assertEquals("ap-late-1", latePost.targetId)

            AgentHubFcmPayloadHandler.recordCancelTombstone("question", "q-late-2", nowMs = 1_000L)
            assertTrue(AgentHubFcmPayloadHandler.isCanceledTombstone("question", "q-late-2", nowMs = 2_000L))

            // Bounded capacity evicts oldest entries beyond 128
            for (i in 0 until 140) {
                AgentHubFcmPayloadHandler.recordCancelTombstone("approval", "ap-cap-$i", nowMs = 5_000L + i)
            }
            assertFalse(AgentHubFcmPayloadHandler.isCanceledTombstone("approval", "ap-cap-0", nowMs = 6_000L))
            assertTrue(AgentHubFcmPayloadHandler.isCanceledTombstone("approval", "ap-cap-139", nowMs = 6_000L))

            // RemoteWorkMonitor clears matching pending approval and waiting state on cancel
            var current: RemoteWork? = null
            val monitor = RemoteWorkMonitor({ current = it }, {})
            val waiting = RemoteWork("pc", "hub-1", "t1", 100, state = "waiting", start = true, approval = WorkApproval("ap-late-1"))
            monitor.update(waiting)
            monitor.cancelApprovalFromPush("ap-other", "ah:pc::hub-1")
            assertEquals("waiting", current?.state)
            assertEquals("ap-late-1", current?.approval?.id)
            monitor.cancelApprovalFromPush("ap-late-1", "ah:pc::hub-1")
            assertEquals("running", current?.state)
            assertNull(current?.approval)
        } finally {
            AgentHubFcmPayloadHandler.clearDedupCacheForTest()
        }
    }

    @Test
    fun `notification IDs and PendingIntent request codes are strictly disjoint across local, FCM, and inline approvals`() {
        val localNotifIds = (1..200).map { OsmatNotificationHelper.nextLocalAlertNotifId() }
        val localPiCodes = (1..200).map { OsmatNotificationHelper.localAlertRequestCode("sess-$it") }
        val fcmNotifIds = (1..200).map { AgentHubFcmPayloadHandler.approvalNotificationId("fcm-$it") }
        val fcmPiCodes = fcmNotifIds.map { AgentHubFcmPayloadHandler.tapRequestCodeForNotifId(it) }
        val inlineNotifIds = (1..200).map { OsmatKeepAliveService.inlineApprovalNotificationId("appr-$it") }
        val inlineApproveCodes = (1..200).map { OsmatKeepAliveService.inlineApprovalApproveRequestCode("appr-$it") }
        val inlineDenyCodes = (1..200).map { OsmatKeepAliveService.inlineApprovalDenyRequestCode("appr-$it") }
        val inlineContentCodes = (1..200).map { OsmatKeepAliveService.inlineApprovalContentRequestCode("appr-$it") }

        assertTrue(localNotifIds.all { it in 100_000 until 200_000 })
        assertTrue(fcmNotifIds.all { it in 200_000 until 300_000 })
        assertTrue(inlineNotifIds.all { it in 300_000 until 400_000 })
        assertTrue(localPiCodes.all { it in 1_100_000 until 1_200_000 })
        assertTrue(fcmPiCodes.all { it in 1_200_000 until 1_300_000 })
        assertTrue(inlineApproveCodes.all { it in 1_300_000 until 1_400_000 })
        assertTrue(inlineDenyCodes.all { it in 1_400_000 until 1_500_000 })
        assertTrue(inlineContentCodes.all { it in 1_500_000 until 1_600_000 })

        // FCM tap request code preserves full range bijection without 15-bit truncation
        assertNotEquals(
            AgentHubFcmPayloadHandler.tapRequestCodeForNotifId(200_001),
            AgentHubFcmPayloadHandler.tapRequestCodeForNotifId(200_001 + 32_768),
        )
        // Inline approval contentIntent helper constructs an Intent with distinct content request code
        assertEquals(OsmatKeepAliveService.INLINE_APPROVAL_NOTIF_ID_BASE, ApprovalActionReceiver.DEFAULT_APPROVAL_NOTIF_ID)
        assertNotEquals(
            OsmatKeepAliveService.inlineApprovalApproveRequestCode("appr-1"),
            OsmatKeepAliveService.inlineApprovalContentRequestCode("appr-1"),
        )
        assertNotEquals(
            OsmatKeepAliveService.inlineApprovalDenyRequestCode("appr-1"),
            OsmatKeepAliveService.inlineApprovalContentRequestCode("appr-1"),
        )
    }

    @Test
    fun `ApprovalActionReceiver only emits approval resolved and cancels notification when resumed is true`() {
        val events = mutableListOf<Pair<String, String>>()
        val cancelled = mutableListOf<Int>()

        val failedOk = ApprovalActionReceiver.handleInlineDecision(
            action = ApprovalActionReceiver.ACTION_APPROVE,
            approvalId = "appr-missing",
            notifId = 300_123,
            keyguardLocked = false,
            resolve = { _, _, _, _ -> false },
            publish = { evt, payload -> events.add(evt to payload) },
            cancelNotification = { cancelled.add(it) },
            nowMs = 1_000L,
        )
        assertFalse(failedOk)
        assertEquals(1, events.size)
        assertEquals("approval.failed", events.single().first)
        assertTrue(events.single().second.contains("\"resumed\":false"))
        assertTrue(events.single().second.contains("\"APPROVAL_NOT_RESOLVED\""))
        assertTrue(cancelled.isEmpty(), "Failed inline resolution must not silently dismiss the notification")

        events.clear()
        val resolvedOk = ApprovalActionReceiver.handleInlineDecision(
            action = ApprovalActionReceiver.ACTION_APPROVE,
            approvalId = "appr-live",
            notifId = 300_456,
            keyguardLocked = false,
            resolve = { _, _, _, _ -> true },
            publish = { evt, payload -> events.add(evt to payload) },
            cancelNotification = { cancelled.add(it) },
            nowMs = 2_000L,
        )
        assertTrue(resolvedOk)
        assertEquals("approval.resolved", events.single().first)
        assertTrue(events.single().second.contains("\"resumed\":true"))
        assertEquals(listOf(300_456), cancelled)
    }

    @Test
    fun `AndroidRunRegistry prevents orphan inline notifications on fast abort and cancels posted alerts`() = runBlocking {
        val dismissed = mutableListOf<String>()
        val notified = mutableListOf<String>()
        val abortDone = CompletableDeferred<Unit>()
        val registry = AndroidRunRegistry(
            onApprovalDismissed = { dismissed.add(it) },
            onRunFinished = { runId -> if (runId == "run-fast-abort") abortDone.complete(Unit) },
        )
        try {
            // Case 1: Abort during onInlineNotify triggers dismissal immediately so no orphan remains
            registry.startDetachedRun(runId = "run-fast-abort", sessionId = "sess-1") { handle ->
                handle.awaitApproval(
                    turn = 1, toolCallId = "tc-1", toolName = "bash", input = buildJsonObject {},
                    code = "HIGH_RISK", reason = "test", risk = "high",
                    onInlineNotify = { approvalId, _ ->
                        notified.add(approvalId)
                        registry.abortRun(handle.runId)
                    },
                )
            }
            withTimeout(5_000L) { abortDone.await() }
            assertEquals(1, notified.size)
            assertTrue(notified.single() in dismissed, "Aborted run must cancel posted inline approval notification")

            // Case 2: Resolve while approval_needed event is published (before onInlineNotify) skips onInlineNotify
            val preResolved = mutableListOf<String>()
            val runFinished = CompletableDeferred<Unit>()
            val gate = CompletableDeferred<Unit>()
            val runId2 = registry.startDetachedRun(runId = "run-fast-resolve", sessionId = "sess-2") { handle ->
                gate.await()
                handle.awaitApproval(
                    turn = 1, toolCallId = "tc-fast", toolName = "bash", input = buildJsonObject {},
                    code = "HIGH_RISK", reason = "test", risk = "high",
                    onInlineNotify = { approvalId, _ -> preResolved.add(approvalId) },
                )
                runFinished.complete(Unit)
            }
            registry.subscribe(runId2, 0L) { frame ->
                if (frame.event == "approval_needed") {
                    registry.resolveApproval("tc-fast", approved = true)
                }
            }
            gate.complete(Unit)
            withTimeout(5_000L) { runFinished.await() }
            assertTrue(preResolved.isEmpty(), "Already-resolved approval must not invoke onInlineNotify")
        } finally {
            registry.close()
        }
    }

    @Test
    fun `RemoteWorkMonitor and WorkApproval handle discovery cache pollution, blank turns, overlay clear, and in-flight polls`() {
        // 1) Discovery-only runner.hello does not poison approval reconciliation; blank current_turn_id uses safe fallback
        val workA = RemoteWork("pc", "hub-a", "", 100, state = "running", desktopSessionId = "native-a")
        val workB = RemoteWork("pc", "hub-b", "", 100, state = "running", start = true)
        val snapshot = """{"runners":[{"runner_id":"pc","hello":{"discovery":{"candidates":[
            {"provider_session_id":"native-a","desktop_active":true,"execution_state":"running"}]}}}],
            "sessions":[
              {"runner_id":"pc","binding":{"hub_session_id":"hub-a","execution_state":"idle"}},
              {"runner_id":"pc","binding":{"hub_session_id":"hub-b","current_turn_id":"","host_generation":"g1","execution_state":"awaiting_permission"}}
            ]}"""
        var helloFetches = 0
        val fullHello = """{"hello":{"host_generation":"g1","pending_approvals":[
            {"hub_session_id":"hub-b","turn_id":"turn-recovered","host_generation":"g1","approval_id":"ap-blank-turn","tool_name":"bash"}]}}"""
        val updates = RemoteWorkMonitor.reconcile(mapOf(workA.key to workA, workB.key to workB), snapshot) {
            helloFetches++
            fullHello
        }
        assertEquals(1, helloFetches, "Must fetch full hello when runner.hello only contains discovery")
        val updatedB = updates.single { it.key == workB.key }
        assertEquals("waiting", updatedB.state)
        assertEquals("ap-blank-turn", updatedB.approval?.id)
        assertEquals("turn-recovered", updatedB.turnId)

        // Blank turn with multiple ambiguous pending approvals returns null safely
        val ambiguousHello = Json.parseToJsonElement(
            """{"pending_approvals":[
                {"hub_session_id":"hub-b","turn_id":"t1","host_generation":"g1","approval_id":"ap-1"},
                {"hub_session_id":"hub-b","turn_id":"t2","host_generation":"g1","approval_id":"ap-2"}
            ]}""",
        ) as JsonObject
        assertNull(WorkApproval.remote(ambiguousHello, "hub-b", "", "g1"))

        // 2) Overlay resolution clears state = "waiting" even while in background
        var current: RemoteWork? = null
        val monitor = RemoteWorkMonitor({ current = it }, {})
        monitor.setBackground(true)
        val waitingWork = RemoteWork("pc", "hub-c", "t1", 200, state = "waiting", start = true, approval = WorkApproval("ap-1"))
        monitor.update(waitingWork)
        assertEquals("waiting", current?.state)
        monitor.update(waitingWork.copy(start = false, state = "running", approval = null))
        assertEquals("running", current?.state)
        assertNull(current?.approval)

        // 3) In-flight poll does not discard a newer approval transition (ap-2) while still ignoring stale pre-flight ap-1
        val requested = mapOf(waitingWork.key to waitingWork)
        monitor.applyPollUpdates(requested, listOf(waitingWork.copy(start = false)))
        assertEquals("running", current?.state)
        assertNull(current?.approval)
        val newerApproval = waitingWork.copy(start = false, state = "waiting", approval = WorkApproval("ap-2"))
        monitor.applyPollUpdates(requested, listOf(newerApproval))
        assertEquals("waiting", current?.state)
        assertEquals("ap-2", current?.approval?.id)
    }
}
