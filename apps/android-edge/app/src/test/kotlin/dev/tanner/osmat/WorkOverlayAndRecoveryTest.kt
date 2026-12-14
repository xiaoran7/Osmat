package dev.tanner.osmat

import dev.tanner.osmat.keepalive.OsmatWorkOverlayManager
import dev.tanner.osmat.keepalive.OsmatWorkOverlayManager.OverlaySnapshot
import dev.tanner.osmat.keepalive.OsmatWorkOverlayManager.RunPhase
import dev.tanner.osmat.keepalive.WebViewRecoveryHelper
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Unit tests for Android WebView background-resume recovery & native floating work overlay reducer.
 * Author: Tanner
 */
class WorkOverlayAndRecoveryTest {

    @Test
    fun `same-port service reconnect hot-syncs token instead of triggering white-screen full reload`() {
        assertTrue(
            WebViewRecoveryHelper.shouldHotSyncTokenInsteadOfReload(
                boundPort = 4391,
                loadedLoopbackPort = 4391,
                currentUrl = "http://127.0.0.1:4391/index.html",
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.shouldHotSyncTokenInsteadOfReload(
                boundPort = 4392,
                loadedLoopbackPort = 4391,
                currentUrl = "http://127.0.0.1:4391/index.html",
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.shouldHotSyncTokenInsteadOfReload(
                boundPort = 4391,
                loadedLoopbackPort = 4391,
                currentUrl = "file:///android_asset/web/index.html",
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.shouldHotSyncTokenInsteadOfReload(
                boundPort = 0,
                loadedLoopbackPort = 0,
                currentUrl = null,
            ),
        )
    }

    @Test
    fun `auto recovery rate-limits retries and respects cooldown`() {
        assertTrue(WebViewRecoveryHelper.shouldAttemptAutoRecovery(nowMs = 10_000L, lastRecoveryAtMs = 0L, consecutiveRecoveries = 0))
        assertFalse(WebViewRecoveryHelper.shouldAttemptAutoRecovery(nowMs = 11_000L, lastRecoveryAtMs = 10_000L, consecutiveRecoveries = 1))
        assertTrue(WebViewRecoveryHelper.shouldAttemptAutoRecovery(nowMs = 12_600L, lastRecoveryAtMs = 10_000L, consecutiveRecoveries = 1))
        assertFalse(WebViewRecoveryHelper.shouldAttemptAutoRecovery(nowMs = 50_000L, lastRecoveryAtMs = 10_000L, consecutiveRecoveries = 4))
    }

    @Test
    fun `token sync and resume probe scripts safely escape inputs and dispatch resume event`() {
        val syncJs = WebViewRecoveryHelper.buildSyncLoopbackTokenJs("tok_\"quoted\"_123")
        assertTrue(syncJs.contains("window.__osmatSyncLoopbackToken"))
        assertTrue(syncJs.contains("""\"quoted\""""))

        val probeJs = WebViewRecoveryHelper.buildResumeProbeJs(backgroundDurationMs = 45_000L)
        assertTrue(probeJs.contains("osmat:android-resumed"))
        assertTrue(probeJs.contains("backgroundDurationMs:45000"))
        assertTrue(probeJs.contains("document.getElementById('root')"))
        assertTrue(probeJs.contains("0.999"))
    }

    @Test
    fun `overlay event reducer tracks tool lifecycle, approvals, snippet and terminal phases`() {
        var snap = OverlaySnapshot(
            phase = RunPhase.RUNNING,
            activeRunId = "run_1",
            title = "Osmat 正在工作",
            statusLabel = "正在思考",
            startedAtMs = 1_700_000_000_000L,
        )

        snap = OsmatWorkOverlayManager.reduceLocalEvent(
            snap,
            "run_1",
            "tool_start",
            buildJsonObject {
                put("toolName", "phone_screen_observe")
                put("toolCallId", "call_1")
            },
        )
        assertEquals(RunPhase.RUNNING, snap.phase)
        assertEquals("观察手机屏幕", snap.statusLabel)
        assertEquals(1, snap.steps.size)
        assertEquals("running", snap.steps[0].status)

        snap = OsmatWorkOverlayManager.reduceLocalEvent(
            snap,
            "run_1",
            "tool_end",
            buildJsonObject {
                put("toolCallId", "call_1")
                put("status", "completed")
            },
        )
        assertEquals("completed", snap.steps[0].status)

        snap = OsmatWorkOverlayManager.reduceLocalEvent(
            snap,
            "run_1",
            "text_delta",
            buildJsonObject { put("delta", "已读取当前学习通页面内容") },
        )
        assertTrue(snap.previewSnippet.contains("已读取当前学习通页面内容"))

        snap = OsmatWorkOverlayManager.reduceLocalEvent(
            snap,
            "run_1",
            "approval_needed",
            buildJsonObject { put("toolName", "phone_act") },
        )
        assertEquals(RunPhase.APPROVAL, snap.phase)
        assertTrue(snap.statusLabel.contains("需确认"))
        assertTrue(snap.statusLabel.contains("操作手机界面"))

        snap = OsmatWorkOverlayManager.reduceLocalEvent(snap, "run_1", "approval_resolved", null)
        assertEquals(RunPhase.RUNNING, snap.phase)

        val done = OsmatWorkOverlayManager.reduceLocalEvent(snap, "run_1", "run_done", null)
        assertEquals(RunPhase.COMPLETED, done.phase)
        assertEquals("已完成", done.statusLabel)

        val aborted = OsmatWorkOverlayManager.reduceLocalEvent(
            snap,
            "run_1",
            "run_error",
            buildJsonObject { put("code", "RUN_ABORTED") },
        )
        assertEquals(RunPhase.FAILED, aborted.phase)
        assertEquals("已停止", aborted.statusLabel)
    }

    @Test
    fun `overlay humanizes tool labels and formats real elapsed seconds cleanly`() {
        assertEquals("观察手机屏幕", OsmatWorkOverlayManager.humanizeOverlayTool("phone_screen_observe"))
        assertEquals("操作手机界面", OsmatWorkOverlayManager.humanizeOverlayTool("phone_act"))
        assertEquals("执行终端命令", OsmatWorkOverlayManager.humanizeOverlayTool("termux_exec"))
        assertEquals("0s", OsmatWorkOverlayManager.formatOverlayElapsed(-3))
        assertEquals("42s", OsmatWorkOverlayManager.formatOverlayElapsed(42))
        assertEquals("1m05s", OsmatWorkOverlayManager.formatOverlayElapsed(65))
        assertEquals("1h02m", OsmatWorkOverlayManager.formatOverlayElapsed(3725))

        // Clamps overlay drag / expanded card strictly inside screen bounds
        assertEquals(
            200 to 1900,
            OsmatWorkOverlayManager.clampOverlayPosition(
                x = 9999,
                y = 9999,
                viewWidthPx = 860,
                viewHeightPx = 480,
                screenWidthPx = 1080,
                screenHeightPx = 2400,
                topMinPx = 72,
                edgeMarginPx = 20,
            ),
        )
        assertEquals(
            20 to 72,
            OsmatWorkOverlayManager.clampOverlayPosition(
                x = -50,
                y = -10,
                viewWidthPx = 400,
                viewHeightPx = 120,
                screenWidthPx = 1080,
                screenHeightPx = 2400,
                topMinPx = 72,
                edgeMarginPx = 20,
            ),
        )
    }
}
