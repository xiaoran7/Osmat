package dev.tanner.osmat

import dev.tanner.osmat.keepalive.RemoteWork
import dev.tanner.osmat.keepalive.RemoteWorkMonitor
import dev.tanner.osmat.keepalive.WorkApproval
import dev.tanner.osmat.push.AgentHubFcmPayloadHandler
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Regression tests for `releasing_control` settlement in [RemoteWorkMonitor] and [RemoteWork].
 * Ensures `releasing_control` never remains stuck in `watching` or surfaces raw state text to `OsmatWorkOverlayManager`.
 * Author: Tanner
 */
class RemoteWorkMonitorReleasingControlTest {

    @Test
    fun `reconcile maps releasing_control to stopped for controlled and preview entries`() {
        val controlled = RemoteWork(
            runnerId = "pc-1",
            hubSessionId = "hub-ctrl",
            turnId = "turn-1",
            startedAtMs = 1_000L,
            state = "running",
        )
        val preview = RemoteWork(
            runnerId = "pc-1",
            hubSessionId = "hub-prev",
            startedAtMs = 2_000L,
            state = "running",
            desktopSessionId = "codex-native-1",
        )
        val payload = """{"ok":true,"sessions":[
            {"runner_id":"pc-1","online":true,"binding":{"hub_session_id":"hub-ctrl","current_turn_id":"turn-1","control_connected":false,"execution_state":"releasing_control"}},
            {"runner_id":"pc-1","online":true,"binding":{"hub_session_id":"hub-prev","current_turn_id":null,"control_connected":false,"execution_state":"releasing_control"}}
        ]}"""

        val updates = RemoteWorkMonitor.reconcile(
            requested = mapOf(controlled.key to controlled, preview.key to preview),
            payload = payload,
        )
        assertEquals(2, updates.size)
        assertTrue(updates.all { it.state == "stopped" })
        assertTrue(updates.none { it.state == "releasing_control" })
    }

    @Test
    fun `update treats releasing_control as non-alerting stopped state, clears watching, retracts notifications, and skips onFinish`() {
        val published = mutableListOf<RemoteWork?>()
        val finished = mutableListOf<RemoteWork>()
        val retracted = mutableListOf<Int>()
        val monitor = RemoteWorkMonitor(
            onChange = { published.add(it) },
            onFinish = { finished.add(it) },
            onRetractNotification = { retracted.add(it) },
        )

        val active = RemoteWork(
            runnerId = "pc-1",
            hubSessionId = "hub-rel",
            turnId = "turn-9",
            startedAtMs = 5_000L,
            title = "Codex Release Guard",
            state = "waiting",
            start = true,
            approval = WorkApproval(id = "ap-rel-9", tool = "bash", target = "npm test"),
            notifyOnFinish = true,
        )
        monitor.update(active)
        assertTrue(monitor.isWatching(active.overlayId))

        val releasing = active.copy(state = "releasing_control", start = false)
        assertTrue(releasing.stopped)
        monitor.update(releasing)

        assertFalse(monitor.isWatching(active.overlayId))
        assertTrue(monitor.visibleWork().isEmpty())
        assertEquals(null, published.last())
        assertTrue(published.none { it?.state == "releasing_control" })
        assertTrue(finished.isEmpty())
        assertTrue(AgentHubFcmPayloadHandler.approvalNotificationId("ap-rel-9", active.key, active.turnId) in retracted)
    }
}
