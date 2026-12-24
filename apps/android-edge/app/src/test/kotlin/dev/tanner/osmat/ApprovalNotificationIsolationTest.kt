package dev.tanner.osmat

import dev.tanner.osmat.keepalive.AndroidRunRegistry
import dev.tanner.osmat.keepalive.ApprovalActionReceiver
import dev.tanner.osmat.keepalive.OsmatKeepAliveService
import dev.tanner.osmat.keepalive.OsmatNotificationHelper
import dev.tanner.osmat.keepalive.RemoteWork
import dev.tanner.osmat.keepalive.RemoteWorkMonitor
import dev.tanner.osmat.keepalive.WorkApproval
import dev.tanner.osmat.push.AgentHubFcmPayloadHandler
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
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ApprovalNotificationIsolationTest {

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
    fun `ApprovalActionReceiver emits failed and cancels stale card when resumed is false, keeping card only on lockscreen block`() {
        val events = mutableListOf<Pair<String, String>>()
        val cancelled = mutableListOf<Int>()

        // Lockscreen approval block preserves the notification so user can unlock and retry
        val blockedOk = ApprovalActionReceiver.handleInlineDecision(
            action = ApprovalActionReceiver.ACTION_APPROVE,
            approvalId = "appr-locked",
            notifId = 300_111,
            keyguardLocked = true,
            resolve = { _, _, _, _ -> error("must not resolve while locked") },
            publish = { evt, payload -> events.add(evt to payload) },
            cancelNotification = { cancelled.add(it) },
            nowMs = 500L,
        )
        assertFalse(blockedOk)
        assertEquals("approval.blocked", events.single().first)
        assertTrue(cancelled.isEmpty(), "Lockscreen block must keep notification visible for retry after unlock")

        // Stale/expired inline approval emits approval.failed AND cancels notification so no zombie card remains
        events.clear()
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
        assertEquals(listOf(300_123), cancelled, "Expired inline approval must dismiss stale notification card")

        events.clear()
        cancelled.clear()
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

    @Test
    fun `WorkApproval remote extracts first single-turn approval on blank turn and rejects multi-item blank turn_id`() {
        val singleTurnHello = Json.parseToJsonElement(
            """{"pending_approvals":[
                {"hub_session_id":"hub-b","turn_id":"t-same","host_generation":"g1","approval_id":"ap-1","tool_name":"bash"},
                {"hub_session_id":"hub-b","turn_id":"t-same","host_generation":"g1","approval_id":"ap-2","tool_name":"edit_file"}
            ]}""",
        ) as JsonObject
        val extracted = WorkApproval.remote(singleTurnHello, "hub-b", "", "g1")
        assertEquals("ap-1", extracted?.id)
        assertEquals("t-same", extracted?.turnId)

        // Explicit turn selects first matching candidate while respecting generation & session
        assertEquals("ap-1", WorkApproval.remote(singleTurnHello, "hub-b", "t-same", "g1")?.id)
        assertNull(WorkApproval.remote(singleTurnHello, "hub-b", "t-other", "g1"))
        assertNull(WorkApproval.remote(singleTurnHello, "hub-b", "t-same", "g2"))

        // Multiple items with any blank turn_id remain ambiguous and must return null
        val mixedBlankHello = Json.parseToJsonElement(
            """{"pending_approvals":[
                {"hub_session_id":"hub-b","turn_id":"t-same","host_generation":"g1","approval_id":"ap-1"},
                {"hub_session_id":"hub-b","turn_id":"","host_generation":"g1","approval_id":"ap-2"}
            ]}""",
        ) as JsonObject
        assertNull(WorkApproval.remote(mixedBlankHello, "hub-b", "", "g1"))

        val allBlankHello = Json.parseToJsonElement(
            """{"pending_approvals":[
                {"hub_session_id":"hub-b","turn_id":"","host_generation":"g1","approval_id":"ap-1"},
                {"hub_session_id":"hub-b","turn_id":"","host_generation":"g1","approval_id":"ap-2"}
            ]}""",
        ) as JsonObject
        assertNull(WorkApproval.remote(allBlankHello, "hub-b", "", "g1"))
    }

    @Test
    fun `RemoteWorkMonitor cancelQuestionFromPush clears matching waiting_input without disturbing approvals or mismatched turns`() {
        var current: RemoteWork? = null
        val monitor = RemoteWorkMonitor({ current = it }, {})
        val questionWork = RemoteWork("pc-1", "hub-q", "turn-q", 1_000L, state = "waiting_input", start = true)
        val approvalWork = RemoteWork("pc-1", "hub-a", "turn-a", 1_000L, state = "waiting", start = true, approval = WorkApproval("ap-1"))
        val mixedWork = RemoteWork("pc-2", "hub-m", "turn-m", 1_000L, state = "waiting_input", start = true, approval = WorkApproval("ap-2"))
        monitor.update(questionWork)
        monitor.update(approvalWork)
        monitor.update(mixedWork)

        // Blank sessionKey, wrong runner, and wrong turn must be ignored
        monitor.cancelQuestionFromPush(null, "turn-q")
        monitor.cancelQuestionFromPush("   ", "turn-q")
        monitor.cancelQuestionFromPush("ah:pc-2::hub-q", "turn-q")
        monitor.cancelQuestionFromPush("ah:pc-1::hub-q", "turn-other")
        assertEquals("waiting_input", monitor.visibleWork().first { it.key == questionWork.key }.state)

        // Active approval entries (waiting or waiting_input with approval != null) must never be cleared
        monitor.cancelQuestionFromPush("ah:pc-1::hub-a", "turn-a")
        monitor.cancelQuestionFromPush("ah:pc-2::hub-m", "turn-m")
        assertEquals("waiting", monitor.visibleWork().first { it.key == approvalWork.key }.state)
        assertEquals("ap-1", monitor.visibleWork().first { it.key == approvalWork.key }.approval?.id)
        assertEquals("waiting_input", monitor.visibleWork().first { it.key == mixedWork.key }.state)
        assertEquals("ap-2", monitor.visibleWork().first { it.key == mixedWork.key }.approval?.id)

        // Exact sessionKey + matching turn transitions waiting_input -> running
        monitor.cancelQuestionFromPush("ah:pc-1::hub-q", "turn-q")
        assertEquals("running", monitor.visibleWork().first { it.key == questionWork.key }.state)

        // Runnerless ah::hub suffix match also clears waiting_input when turn matches or is blank
        monitor.update(questionWork.copy(start = false, state = "waiting_input"))
        assertEquals("waiting_input", monitor.visibleWork().first { it.key == questionWork.key }.state)
        monitor.cancelQuestionFromPush("ah::hub-q", "")
        assertEquals("running", monitor.visibleWork().first { it.key == questionWork.key }.state)
        assertEquals("ap-1", current?.approval?.id)
    }
}
