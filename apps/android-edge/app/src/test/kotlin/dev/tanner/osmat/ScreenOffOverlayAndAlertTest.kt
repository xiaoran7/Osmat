package dev.tanner.osmat

import android.content.ContextWrapper
import dev.tanner.osmat.keepalive.OsmatNotificationHelper
import dev.tanner.osmat.keepalive.OsmatWorkOverlayManager
import dev.tanner.osmat.keepalive.RemoteWork
import dev.tanner.osmat.keepalive.WorkApproval
import dev.tanner.osmat.push.AgentHubFcmPayloadHandler
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Unit tests for screen-off overlay gating, ACTION_SCREEN_OFF teardown with WebView pause,
 * and screen-interactive foreground alert gating.
 * Author: Tanner
 */
class ScreenOffOverlayAndAlertTest {

    @Test
    fun `shouldOpenSessionWindow rejects non-interactive screen even when unlocked`() {
        assertTrue(
            OsmatWorkOverlayManager.shouldOpenSessionWindow(
                hasExistingWindow = false,
                floatingSessionKey = "ah:pc-1::sess-1",
                enabled = true,
                overlayPermissionGranted = true,
                keyguardLocked = false,
                fileChooserHidden = false,
                screenInteractive = true,
            ),
        )
        assertFalse(
            OsmatWorkOverlayManager.shouldOpenSessionWindow(
                hasExistingWindow = false,
                floatingSessionKey = "ah:pc-1::sess-1",
                enabled = true,
                overlayPermissionGranted = true,
                keyguardLocked = false,
                fileChooserHidden = false,
                screenInteractive = false,
            ),
        )
        assertFalse(
            OsmatWorkOverlayManager.shouldOpenSessionWindow(
                hasExistingWindow = false,
                floatingSessionKey = "local:sess-1",
                enabled = true,
                overlayPermissionGranted = true,
                keyguardLocked = true,
                fileChooserHidden = false,
                screenInteractive = false,
            ),
        )
    }

    @Test
    fun `screen-off closes open overlay, pauses stopped WebView, and notifies remote monitor`() {
        val events = mutableListOf<String>()
        var overlayOpen = true
        OsmatWorkOverlayManager.onScreenInteractiveChanged(
            interactive = false,
            hasOverlay = { overlayOpen },
            closeOverlay = {
                overlayOpen = false
                events += "closeOverlay"
            },
            pauseStoppedWebView = { events += "pauseStoppedWebView" },
            notifyRemote = { interactive -> events += "notifyRemote:$interactive" },
        )
        assertFalse(overlayOpen)
        assertEquals(listOf("closeOverlay", "pauseStoppedWebView", "notifyRemote:false"), events)

        // When no overlay is open, screen-off only notifies the remote monitor.
        events.clear()
        OsmatWorkOverlayManager.onScreenInteractiveChanged(
            interactive = false,
            hasOverlay = { false },
            closeOverlay = { events += "closeOverlay" },
            pauseStoppedWebView = { events += "pauseStoppedWebView" },
            notifyRemote = { interactive -> events += "notifyRemote:$interactive" },
        )
        assertEquals(listOf("notifyRemote:false"), events)

        // Screen-on never tears down an overlay.
        events.clear()
        OsmatWorkOverlayManager.onScreenInteractiveChanged(
            interactive = true,
            hasOverlay = { true },
            closeOverlay = { events += "closeOverlay" },
            pauseStoppedWebView = { events += "pauseStoppedWebView" },
            notifyRemote = { interactive -> events += "notifyRemote:$interactive" },
        )
        assertEquals(listOf("notifyRemote:true"), events)
    }

    @Test
    fun `isTaskInForeground requires interactive screen for both activity and overlay foreground`() {
        assertTrue(OsmatNotificationHelper.isTaskInForeground(foregroundVisible = true, showingOverlaySession = false, screenInteractive = true))
        assertTrue(OsmatNotificationHelper.isTaskInForeground(foregroundVisible = false, showingOverlaySession = true, screenInteractive = true))
        assertTrue(OsmatNotificationHelper.isTaskInForeground(foregroundVisible = true, showingOverlaySession = true, screenInteractive = true))
        assertFalse(OsmatNotificationHelper.isTaskInForeground(foregroundVisible = false, showingOverlaySession = false, screenInteractive = true))

        assertFalse(OsmatNotificationHelper.isTaskInForeground(foregroundVisible = true, showingOverlaySession = false, screenInteractive = false))
        assertFalse(OsmatNotificationHelper.isTaskInForeground(foregroundVisible = false, showingOverlaySession = true, screenInteractive = false))
        assertFalse(OsmatNotificationHelper.isTaskInForeground(foregroundVisible = true, showingOverlaySession = true, screenInteractive = false))
        assertFalse(OsmatNotificationHelper.isTaskInForeground(foregroundVisible = false, showingOverlaySession = false, screenInteractive = false))
    }

    @Test
    fun `taskInForeground and isSessionInForeground return false when screen is off`() {
        val prevVisible = OsmatNotificationHelper.isForegroundVisible
        val prevKey = OsmatNotificationHelper.activeSessionKey
        val prevProvider = OsmatNotificationHelper.screenInteractiveProvider
        try {
            OsmatNotificationHelper.isForegroundVisible = true
            OsmatNotificationHelper.activeSessionKey = "ah:pc-1::sess-active"

            OsmatNotificationHelper.screenInteractiveProvider = { true }
            assertTrue(OsmatNotificationHelper.taskInForeground)
            assertTrue(OsmatNotificationHelper.isSessionInForeground("ah:pc-1::sess-active"))

            OsmatNotificationHelper.screenInteractiveProvider = { false }
            assertFalse(OsmatNotificationHelper.taskInForeground)
            assertFalse(OsmatNotificationHelper.isSessionInForeground("ah:pc-1::sess-active"))
        } finally {
            OsmatNotificationHelper.isForegroundVisible = prevVisible
            OsmatNotificationHelper.activeSessionKey = prevKey
            OsmatNotificationHelper.screenInteractiveProvider = prevProvider
        }
    }

    @Test
    fun `polled approval posts full heads-up alert when screen is off instead of sound-only`() {
        val prevVisible = OsmatNotificationHelper.isForegroundVisible
        val prevKey = OsmatNotificationHelper.activeSessionKey
        val prevProvider = OsmatNotificationHelper.screenInteractiveProvider
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
        try {
            OsmatNotificationHelper.isForegroundVisible = true
            OsmatNotificationHelper.activeSessionKey = "ah:pc-1::sess-approval"
            OsmatNotificationHelper.screenInteractiveProvider = { false }

            var soundPlayed = false
            var postedSessionKey: String? = null
            val result = OsmatWorkOverlayManager.handlePolledApproval(
                ctx = ContextWrapper(null),
                work = RemoteWork(
                    runnerId = "pc-1",
                    hubSessionId = "sess-approval",
                    turnId = "turn-1",
                    startedAtMs = 1_000L,
                    title = "Build Check",
                    state = "waiting",
                    start = true,
                ),
                approval = WorkApproval(
                    id = "ap-screen-off-1",
                    tool = "run_command",
                    target = "npm run verify",
                    reason = "Confirm execution",
                ),
                shouldNotify = { true },
                playSound = {
                    soundPlayed = true
                    true
                },
                postNotification = { _, _, _, _, sessionKey ->
                    postedSessionKey = sessionKey
                    true
                },
            )
            assertEquals(OsmatWorkOverlayManager.PolledApprovalResult.NOTIFIED, result)
            assertFalse(soundPlayed)
            assertEquals("ah:pc-1::sess-approval", postedSessionKey)
        } finally {
            OsmatNotificationHelper.isForegroundVisible = prevVisible
            OsmatNotificationHelper.activeSessionKey = prevKey
            OsmatNotificationHelper.screenInteractiveProvider = prevProvider
            AgentHubFcmPayloadHandler.clearDedupCacheForTest()
        }
    }
}
