package dev.tanner.osmat

import android.app.Activity
import android.app.NotificationManager
import android.content.SharedPreferences
import dev.tanner.osmat.keepalive.ApprovalActionReceiver
import dev.tanner.osmat.keepalive.ManualNotificationPermissionAction
import dev.tanner.osmat.keepalive.OsmatKeepAliveService
import dev.tanner.osmat.keepalive.OsmatNotificationHelper
import dev.tanner.osmat.keepalive.OsmatProactivePermissionStep
import dev.tanner.osmat.keepalive.RemoteWork
import dev.tanner.osmat.keepalive.RemoteWorkMonitor
import dev.tanner.osmat.keepalive.WorkApproval
import dev.tanner.osmat.keepalive.evaluateOsmatAlertChannelReady
import dev.tanner.osmat.keepalive.isOsmatOemManualFloatRom
import dev.tanner.osmat.keepalive.resolveOsmatProactivePermissionStep
import dev.tanner.osmat.keepalive.StartupNotificationPromptAction
import dev.tanner.osmat.keepalive.VivoPowerGuide
import dev.tanner.osmat.keepalive.resolveManualNotificationPermissionAction
import dev.tanner.osmat.keepalive.resolveStartupNotificationPromptAction
import dev.tanner.osmat.keepalive.shouldCancelSessionNotification
import dev.tanner.osmat.keepalive.shouldMarkPermanentlyDeniedAfterDenial
import dev.tanner.osmat.privilege.TwinNotificationListener
import dev.tanner.osmat.push.OsmatPushManager
import dev.tanner.osmat.push.computeAgentHubFcmSyncFingerprint
import dev.tanner.osmat.security.NotificationOwnerHandoff
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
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
    fun `proactive coordinator targetSdk 33+ routes permanent denial to sheet and recovers on rationale reset`() {
        // Fresh launch on Android 13+ / targetSdk 33+ requests runtime permission
        assertEquals(
            OsmatProactivePermissionStep.REQUEST_RUNTIME_PERMISSION,
            resolveOsmatProactivePermissionStep(
                sdkInt = 36, targetSdkVersion = 36, alertsEnabled = true, hasPermission = false,
                channelHeadsUpReady = false, batteryOptimizationIgnored = false, permanentlyDenied = false,
                shouldShowRationale = false, alreadyRequestedRuntimeThisLaunch = false,
                alreadyCheckedCompatThisLaunch = false, alreadyRequestedBatteryThisLaunch = false,
                autoBatteryPromptedBefore = false, isOemManualFloatRom = false, oemFloatConfirmedV3 = false,
                snoozedNotifThisLaunch = false, snoozedHeadsUpThisLaunch = false,
            ),
        )
        // Permanently denied with rationale false routes directly to settings sheet
        assertEquals(
            OsmatProactivePermissionStep.SHEET_ENABLE_NOTIFICATIONS,
            resolveOsmatProactivePermissionStep(
                sdkInt = 36, targetSdkVersion = 36, alertsEnabled = true, hasPermission = false,
                channelHeadsUpReady = false, batteryOptimizationIgnored = false, permanentlyDenied = true,
                shouldShowRationale = false, alreadyRequestedRuntimeThisLaunch = false,
                alreadyCheckedCompatThisLaunch = false, alreadyRequestedBatteryThisLaunch = false,
                autoBatteryPromptedBefore = false, isOemManualFloatRom = false, oemFloatConfirmedV3 = false,
                snoozedNotifThisLaunch = false, snoozedHeadsUpThisLaunch = false,
            ),
        )
        // If Android resets rationale to true, coordinator permits runtime permission retry again
        assertEquals(
            OsmatProactivePermissionStep.REQUEST_RUNTIME_PERMISSION,
            resolveOsmatProactivePermissionStep(
                sdkInt = 36, targetSdkVersion = 36, alertsEnabled = true, hasPermission = false,
                channelHeadsUpReady = false, batteryOptimizationIgnored = false, permanentlyDenied = true,
                shouldShowRationale = true, alreadyRequestedRuntimeThisLaunch = false,
                alreadyCheckedCompatThisLaunch = false, alreadyRequestedBatteryThisLaunch = false,
                autoBatteryPromptedBefore = false, isOemManualFloatRom = false, oemFloatConfirmedV3 = false,
                snoozedNotifThisLaunch = false, snoozedHeadsUpThisLaunch = false,
            ),
        )
    }

    @Test
    fun `prepareRuntimePermissionLaunch tracks attempts into onPermissionResult permanent denial and settings recovery`() {
        val prefs = InMemorySharedPreferences()
        val activity = TestPrefsActivity(prefs)

        assertFalse(OsmatNotificationHelper.isPermanentlyDenied(activity))

        // First launch: not prompted before, denial does not mark permanently denied
        assertEquals(
            OsmatProactivePermissionStep.REQUEST_RUNTIME_PERMISSION,
            resolveOsmatProactivePermissionStep(
                sdkInt = 36, targetSdkVersion = 36, alertsEnabled = true, hasPermission = false,
                channelHeadsUpReady = false, batteryOptimizationIgnored = false,
                permanentlyDenied = OsmatNotificationHelper.isPermanentlyDenied(activity),
                shouldShowRationale = false, alreadyRequestedRuntimeThisLaunch = false,
                alreadyCheckedCompatThisLaunch = false, alreadyRequestedBatteryThisLaunch = false,
                autoBatteryPromptedBefore = false, isOemManualFloatRom = false, oemFloatConfirmedV3 = false,
                snoozedNotifThisLaunch = false, snoozedHeadsUpThisLaunch = false,
            ),
        )
        OsmatNotificationHelper.prepareRuntimePermissionLaunch(activity, userInitiated = false)
        assertTrue(
            OsmatNotificationHelper.onPermissionResult(
                activity = activity,
                granted = false,
                sdkInt = 36,
                canAskAgainProvider = { true },
            ),
        )
        assertFalse(OsmatNotificationHelper.isPermanentlyDenied(activity))

        // Second launch: prompted before is now true; denial with canAskAgain=false marks permanently denied
        OsmatNotificationHelper.prepareRuntimePermissionLaunch(activity, userInitiated = false)
        assertTrue(
            OsmatNotificationHelper.onPermissionResult(
                activity = activity,
                granted = false,
                sdkInt = 36,
                canAskAgainProvider = { false },
            ),
        )
        assertTrue(OsmatNotificationHelper.isPermanentlyDenied(activity))

        // Subsequent launch reads persisted permanent denial and opens notification settings sheet
        assertEquals(
            OsmatProactivePermissionStep.SHEET_ENABLE_NOTIFICATIONS,
            resolveOsmatProactivePermissionStep(
                sdkInt = 36, targetSdkVersion = 36, alertsEnabled = true, hasPermission = false,
                channelHeadsUpReady = false, batteryOptimizationIgnored = false,
                permanentlyDenied = OsmatNotificationHelper.isPermanentlyDenied(activity),
                shouldShowRationale = false, alreadyRequestedRuntimeThisLaunch = false,
                alreadyCheckedCompatThisLaunch = false, alreadyRequestedBatteryThisLaunch = false,
                autoBatteryPromptedBefore = false, isOemManualFloatRom = false, oemFloatConfirmedV3 = false,
                snoozedNotifThisLaunch = false, snoozedHeadsUpThisLaunch = false,
            ),
        )

        // Enabling notifications in System Settings clears permanent denial state
        OsmatNotificationHelper.onPermissionGrantedInSettings(activity)
        assertFalse(OsmatNotificationHelper.isPermanentlyDenied(activity))
    }

    @Test
    fun `inline approval actions require unlock for Approve but keep Deny usable on lockscreen`() {
        val approveAction = OsmatKeepAliveService.buildInlineApproveAction("允许执行", null)
        val denyAction = OsmatKeepAliveService.buildInlineDenyAction("拒绝", null)

        assertTrue(
            approveAction.isAuthenticationRequired,
            "Inline Approve action must require device unlock on Android 12+.",
        )
        assertFalse(
            denyAction.isAuthenticationRequired,
            "Inline Deny action must remain directly usable from the lockscreen.",
        )
        assertTrue(ApprovalActionReceiver.shouldBlockApprovalWhileLocked(ApprovalActionReceiver.ACTION_APPROVE, isKeyguardLocked = true))
        assertFalse(ApprovalActionReceiver.shouldBlockApprovalWhileLocked(ApprovalActionReceiver.ACTION_DENY, isKeyguardLocked = true))
    }

    @Test
    fun `RemoteWorkMonitor matches runnerless ah session keys in cancelApprovalFromPush and finishFromPush without cross-runner collisions`() {
        val workA = RemoteWork("pc-1", "hub-42", "turn-1", 1_000L, state = "waiting", start = true, approval = WorkApproval("ap-1"))
        val workB = RemoteWork("pc-2", "hub-99", "turn-2", 1_000L, state = "waiting", start = true, approval = WorkApproval("ap-2"))

        assertTrue(workA.matchesSessionKey("ah:pc-1::hub-42"))
        assertTrue(workA.matchesSessionKey("ah::hub-42"))
        assertFalse(workA.matchesSessionKey("ah:pc-2::hub-42"))
        assertFalse(workA.matchesSessionKey("ah::hub-99"))
        assertFalse(workA.matchesSessionKey("ah::"))
        assertFalse(workA.matchesSessionKey(""))

        var current: RemoteWork? = null
        val monitor = RemoteWorkMonitor({ current = it }, {})
        monitor.update(workA)
        monitor.update(workB)

        // Mismatched explicit runner_id must not clear pc-1's pending approval
        monitor.cancelApprovalFromPush("ap-1", "ah:pc-2::hub-42")
        assertEquals("ap-1", monitor.visibleWork().first { it.key == workA.key }.approval?.id)
        assertEquals("waiting", monitor.visibleWork().first { it.key == workA.key }.state)

        // Runnerless ah::<hubSessionId> clears matching waiting approval without touching other sessions
        monitor.cancelApprovalFromPush("ap-1", "ah::hub-42")
        val afterCancelA = monitor.visibleWork().first { it.key == workA.key }
        assertNull(afterCancelA.approval)
        assertEquals("running", afterCancelA.state)
        assertEquals("ap-2", monitor.visibleWork().first { it.key == workB.key }.approval?.id)

        // Mismatched explicit runner_id must not finish pc-1
        monitor.finishFromPush("ah:pc-2::hub-42", "turn-1", 2_000L)
        assertTrue(monitor.visibleWork().any { it.key == workA.key })

        // Runnerless ah::<hubSessionId> finishes matching running session while preserving other sessions
        monitor.finishFromPush("ah::hub-42", "turn-1", 2_000L)
        assertFalse(monitor.visibleWork().any { it.key == workA.key })
        assertTrue(monitor.visibleWork().any { it.key == workB.key })
        assertEquals(workB.key, current?.key)
    }

    @Test
    fun `RemoteWorkMonitor cancelQuestionFromPush transitions waiting_input to running without clearing active approvals`() {
        val monitor = RemoteWorkMonitor({}, {})
        val waitingQuestion = RemoteWork("pc-1", "hub-q1", "turn-1", 1_000L, state = "waiting_input", start = true, questionId = "q-1")
        val waitingApproval = RemoteWork("pc-1", "hub-a1", "turn-2", 1_000L, state = "waiting", start = true, approval = WorkApproval("ap-1"))
        monitor.update(waitingQuestion)
        monitor.update(waitingApproval)

        monitor.cancelQuestionFromPush("q-1", "ah::hub-q1", "turn-1")
        monitor.cancelQuestionFromPush("ap-1", "ah::hub-a1", "turn-2")
        assertEquals("running", monitor.visibleWork().first { it.key == waitingQuestion.key }.state)
        assertEquals("waiting", monitor.visibleWork().first { it.key == waitingApproval.key }.state)
        assertEquals("ap-1", monitor.visibleWork().first { it.key == waitingApproval.key }.approval?.id)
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
    fun `local alert request codes isolate sessions and foreground detection suppresses active session`() {
        val base = OsmatNotificationHelper.LOCAL_ALERT_PI_BASE
        assertEquals(base, OsmatNotificationHelper.localAlertRequestCode(null))
        assertEquals(base, OsmatNotificationHelper.localAlertRequestCode("   "))

        val codeLocalA = OsmatNotificationHelper.localAlertRequestCode("sess_alpha")
        val codeLocalATrimmed = OsmatNotificationHelper.localAlertRequestCode("  sess_alpha  ")
        val codeRemoteB = OsmatNotificationHelper.localAlertRequestCode("ah:pc-1::hub-99")
        assertEquals(codeLocalA, codeLocalATrimmed)
        assertTrue(codeLocalA > base)
        assertTrue(codeRemoteB > base)
        assertTrue(codeLocalA != codeRemoteB)

        val prevVisible = OsmatNotificationHelper.isForegroundVisible
        val prevSession = OsmatNotificationHelper.activeSessionKey
        try {
            OsmatNotificationHelper.isForegroundVisible = false
            OsmatNotificationHelper.activeSessionKey = "sess_alpha"
            assertFalse(OsmatNotificationHelper.isSessionInForeground("sess_alpha"))

            OsmatNotificationHelper.isForegroundVisible = true
            assertTrue(OsmatNotificationHelper.isSessionInForeground("sess_alpha"))
            assertTrue(OsmatNotificationHelper.isSessionInForeground("  sess_alpha  "))
            assertFalse(OsmatNotificationHelper.isSessionInForeground("ah:pc-1::hub-99"))
            assertFalse(OsmatNotificationHelper.isSessionInForeground("   "))
            assertFalse(OsmatNotificationHelper.isSessionInForeground(null))

            OsmatNotificationHelper.activeSessionKey = "ah:pc-1::hub-99"
            assertTrue(OsmatNotificationHelper.isSessionInForeground("ah::hub-99"))
            assertFalse(OsmatNotificationHelper.isSessionInForeground("ah:pc-2::hub-99"))
            assertFalse(OsmatNotificationHelper.isSessionInForeground("ah::"))
        } finally {
            OsmatNotificationHelper.isForegroundVisible = prevVisible
            OsmatNotificationHelper.activeSessionKey = prevSession
        }
    }

    @Test
    fun `session shade cleanup matcher cancels only matching session and spares other sessions and keepalive`() {
        val alertId = OsmatNotificationHelper.LOCAL_ALERT_NOTIF_ID_BASE + 7
        assertTrue(shouldCancelSessionNotification(alertId, "sess_alpha", "sess_alpha"))
        assertTrue(shouldCancelSessionNotification(alertId, "  ah:pc-1::hub-99  ", "ah:pc-1::hub-99"))
        assertTrue(shouldCancelSessionNotification(alertId, "ah::hub-99", "ah:pc-1::hub-99"))
        assertTrue(shouldCancelSessionNotification(alertId, "ah:pc-1::hub-99", "ah::hub-99"))
        assertFalse(shouldCancelSessionNotification(alertId, "ah:pc-2::hub-99", "ah:pc-1::hub-99"))
        assertFalse(shouldCancelSessionNotification(alertId, "ah::", "ah::"))

        // Other sessions, untagged notifications, and blank targets must be spared
        assertFalse(shouldCancelSessionNotification(alertId, "sess_beta", "sess_alpha"))
        assertFalse(shouldCancelSessionNotification(alertId, null, "sess_alpha"))
        assertFalse(shouldCancelSessionNotification(alertId, "   ", "sess_alpha"))
        assertFalse(shouldCancelSessionNotification(alertId, "sess_alpha", "   "))
        assertFalse(shouldCancelSessionNotification(alertId, "sess_alpha", null))

        // Keepalive foreground service notification must never be canceled
        assertFalse(
            shouldCancelSessionNotification(
                OsmatKeepAliveService.NOTIFICATION_ID,
                "sess_alpha",
                "sess_alpha",
            ),
        )
    }

    private class TestPrefsActivity(
        private val prefs: SharedPreferences,
    ) : Activity() {
        override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences = prefs
    }

    private class InMemorySharedPreferences : SharedPreferences {
        private val data = LinkedHashMap<String, Any?>()

        override fun getAll(): MutableMap<String, *> = LinkedHashMap(data)
        override fun getString(key: String?, defValue: String?): String? = data[key] as? String ?: defValue
        @Suppress("UNCHECKED_CAST")
        override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? =
            (data[key] as? Set<String>)?.toMutableSet() ?: defValues
        override fun getInt(key: String?, defValue: Int): Int = data[key] as? Int ?: defValue
        override fun getLong(key: String?, defValue: Long): Long = data[key] as? Long ?: defValue
        override fun getFloat(key: String?, defValue: Float): Float = data[key] as? Float ?: defValue
        override fun getBoolean(key: String?, defValue: Boolean): Boolean = data[key] as? Boolean ?: defValue
        override fun contains(key: String?): Boolean = data.containsKey(key)
        override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) = Unit
        override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) = Unit

        override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
            private val pending = LinkedHashMap<String, Any?>()
            private var clearAll = false

            override fun putString(key: String?, value: String?) = apply { if (key != null) pending[key] = value }
            override fun putStringSet(key: String?, values: MutableSet<String>?) = apply {
                if (key != null) pending[key] = values?.toSet()
            }
            override fun putInt(key: String?, value: Int) = apply { if (key != null) pending[key] = value }
            override fun putLong(key: String?, value: Long) = apply { if (key != null) pending[key] = value }
            override fun putFloat(key: String?, value: Float) = apply { if (key != null) pending[key] = value }
            override fun putBoolean(key: String?, value: Boolean) = apply { if (key != null) pending[key] = value }
            override fun remove(key: String?) = apply { if (key != null) pending[key] = null }
            override fun clear() = apply { clearAll = true }
            override fun commit(): Boolean {
                apply()
                return true
            }
            override fun apply() {
                if (clearAll) data.clear()
                pending.forEach { (k, v) -> if (v == null) data.remove(k) else data[k] = v }
            }
        }
    }
}
