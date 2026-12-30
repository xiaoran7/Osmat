package dev.tanner.osmat

import android.content.ComponentName
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.SharedPreferences
import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.keepalive.AndroidRunRegistry
import dev.tanner.osmat.keepalive.ApprovalActionReceiver
import dev.tanner.osmat.keepalive.OsmatKeepAliveService
import dev.tanner.osmat.keepalive.OsmatNotificationHelper
import dev.tanner.osmat.keepalive.RemoteQuestionIdentity
import dev.tanner.osmat.keepalive.RemoteWork
import dev.tanner.osmat.keepalive.RemoteWorkMonitor
import dev.tanner.osmat.keepalive.WorkApproval
import dev.tanner.osmat.keepalive.shouldCancelSessionNotification
import dev.tanner.osmat.privilege.OsmatQuickTileService
import dev.tanner.osmat.push.AgentHubFcmPayloadHandler
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import org.junit.Test
import java.nio.file.Files
import javax.crypto.KeyGenerator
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
    fun `ApprovalActionReceiver posts typed feedback without dismissing on block or failure and cancels only on found`() {
        val events = mutableListOf<Pair<String, String>>()
        val cancelled = mutableListOf<Int>()
        val feedbacks = mutableListOf<ApprovalActionReceiver.InlineFeedback>()

        // Lockscreen approval block preserves the notification and posts unlock guidance
        val blockedOk = ApprovalActionReceiver.handleInlineDecision(
            action = ApprovalActionReceiver.ACTION_APPROVE,
            approvalId = "appr-locked",
            notifId = 300_111,
            keyguardLocked = true,
            resolve = { _, _, _, _, _, _ -> error("must not resolve while locked") },
            publish = { evt, payload -> events.add(evt to payload) },
            cancelNotification = { cancelled.add(it) },
            postFeedback = { feedbacks.add(it) },
            sessionId = "sess-locked",
            runId = "run-locked",
            nowMs = 500L,
        )
        assertFalse(blockedOk)
        assertEquals("approval.blocked", events.single().first)
        assertTrue(cancelled.isEmpty(), "Lockscreen block must keep notification visible for retry after unlock")
        assertEquals(ApprovalActionReceiver.FeedbackKind.LOCKSCREEN_UNLOCK_REQUIRED, feedbacks.single().kind)

        // Stale/expired inline approval emits typed approval.failed and posts feedback without silent cancel
        events.clear()
        feedbacks.clear()
        val failedOk = ApprovalActionReceiver.handleInlineDecision(
            action = ApprovalActionReceiver.ACTION_APPROVE,
            approvalId = "appr-missing",
            notifId = 300_123,
            keyguardLocked = false,
            resolve = { _, _, _, _, _, _ -> AndroidRunRegistry.ResolveApprovalResult(found = false) },
            publish = { evt, payload -> events.add(evt to payload) },
            cancelNotification = { cancelled.add(it) },
            postFeedback = { feedbacks.add(it) },
            nowMs = 1_000L,
        )
        assertFalse(failedOk)
        assertEquals(1, events.size)
        assertEquals("approval.failed", events.single().first)
        assertTrue(events.single().second.contains("\"resumed\":false"))
        assertTrue(events.single().second.contains("\"APPROVAL_NOT_FOUND\""))
        assertTrue(cancelled.isEmpty(), "Resolution failure must post typed feedback instead of silently canceling")
        assertEquals(ApprovalActionReceiver.FeedbackKind.NOT_FOUND, feedbacks.single().kind)

        events.clear()
        cancelled.clear()
        feedbacks.clear()
        val resolvedOk = ApprovalActionReceiver.handleInlineDecision(
            action = ApprovalActionReceiver.ACTION_APPROVE,
            approvalId = "appr-live",
            notifId = 300_456,
            keyguardLocked = false,
            resolve = { id, _, _, _, sid, rid ->
                AndroidRunRegistry.ResolveApprovalResult(found = true, approvalId = id, sessionId = sid, runId = rid)
            },
            publish = { evt, payload -> events.add(evt to payload) },
            cancelNotification = { cancelled.add(it) },
            postFeedback = { feedbacks.add(it) },
            sessionId = "sess-live",
            runId = "run-live",
            nowMs = 2_000L,
        )
        assertTrue(resolvedOk)
        assertEquals("approval.resolved", events.single().first)
        assertTrue(events.single().second.contains("\"resumed\":true"))
        assertEquals(listOf(300_456), cancelled)
        assertTrue(feedbacks.isEmpty())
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
    fun `RemoteWorkMonitor cancelQuestionFromPush matches exact questionId and ignores out-of-order same-turn cancels`() {
        var current: RemoteWork? = null
        val monitor = RemoteWorkMonitor({ current = it }, {})
        val questionWork = RemoteWork("pc-1", "hub-q", "turn-q", 1_000L, state = "waiting_input", start = true, questionId = "q-A")
        val approvalWork = RemoteWork("pc-1", "hub-a", "turn-a", 1_000L, state = "waiting", start = true, approval = WorkApproval("ap-1"))
        val mixedWork = RemoteWork("pc-2", "hub-m", "turn-m", 1_000L, state = "waiting_input", start = true, approval = WorkApproval("ap-2"), questionId = "q-m")
        monitor.update(questionWork)
        monitor.update(approvalWork)
        monitor.update(mixedWork)

        // Blank questionId+sessionKey, wrong runner, and wrong turn must be ignored
        monitor.cancelQuestionFromPush("", null, "turn-q")
        monitor.cancelQuestionFromPush("   ", "   ", "turn-q")
        monitor.cancelQuestionFromPush("q-A", "ah:pc-2::hub-q", "turn-q")
        monitor.cancelQuestionFromPush("q-A", "ah:pc-1::hub-q", "turn-other")
        assertEquals("waiting_input", monitor.visibleWork().first { it.key == questionWork.key }.state)

        // Active approval entries (waiting or waiting_input with approval != null) must never be cleared
        monitor.cancelQuestionFromPush("ap-1", "ah:pc-1::hub-a", "turn-a")
        monitor.cancelQuestionFromPush("q-m", "ah:pc-2::hub-m", "turn-m")
        assertEquals("waiting", monitor.visibleWork().first { it.key == approvalWork.key }.state)
        assertEquals("ap-1", monitor.visibleWork().first { it.key == approvalWork.key }.approval?.id)
        assertEquals("waiting_input", monitor.visibleWork().first { it.key == mixedWork.key }.state)
        assertEquals("ap-2", monitor.visibleWork().first { it.key == mixedWork.key }.approval?.id)

        // Same-turn sequential questions A -> B: late cancel for A after B arrives must NOT clear B
        monitor.update(questionWork.copy(start = false, state = "waiting_input", questionId = "q-B"))
        monitor.cancelQuestionFromPush("q-A", "ah:pc-1::hub-q", "turn-q")
        monitor.cancelQuestionFromPush("q-A", "ah::hub-q", "")
        val afterStaleCancel = monitor.visibleWork().first { it.key == questionWork.key }
        assertEquals("waiting_input", afterStaleCancel.state)
        assertEquals("q-B", afterStaleCancel.questionId)

        // Exact sessionKey + matching questionId transitions waiting_input -> running and clears questionId
        monitor.cancelQuestionFromPush("q-B", "ah:pc-1::hub-q", "turn-q")
        val afterExactCancel = monitor.visibleWork().first { it.key == questionWork.key }
        assertEquals("running", afterExactCancel.state)
        assertEquals("", afterExactCancel.questionId)

        // Runnerless ah::hub suffix match clears waiting_input only when questionId matches
        monitor.update(questionWork.copy(start = false, state = "waiting_input", questionId = "q-C"))
        monitor.cancelQuestionFromPush("q-C", "ah::hub-q", "")
        assertEquals("running", monitor.visibleWork().first { it.key == questionWork.key }.state)
        assertEquals("ap-1", current?.approval?.id)
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun `RemoteWorkMonitor cancelQuestionFromPush refreshes authoritative state instead of blindly clearing when questionId is missing`() = runTest {
        val tempDir = Files.createTempDirectory("osmat-question-refresh").toFile()
        try {
            val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
            val gateway = AgentHubGatewayClient(SecureConfigStore(key, storageDir = tempDir))
            val dispatcher = StandardTestDispatcher(testScheduler)
            val scope = RemoteWorkMonitor.defaultScope(dispatcher) {}
            var pollCount = 0
            var nextSnapshot = """{"runners":[{"runner_id":"pc-1","hello":{"host_generation":"g1","pending_questions":[
                {"hub_session_id":"hub-q","turn_id":"turn-q","host_generation":"g1","question_id":"q-B"}]}}],
                "sessions":[{"runner_id":"pc-1","binding":{"hub_session_id":"hub-q","current_turn_id":"turn-q",
                "host_generation":"g1","execution_state":"awaiting_input"}}]}"""

            val monitor = RemoteWorkMonitor(
                onChange = {},
                onFinish = {},
                scope = scope,
                ioDispatcher = dispatcher,
                pollGateway = { _, requested ->
                    pollCount++
                    RemoteWorkMonitor.GatewayPollResult(200, RemoteWorkMonitor.reconcile(requested, nextSnapshot))
                },
            )
            monitor.bind(gateway)
            val workWithoutId = RemoteWork("pc-1", "hub-q", "turn-q", 1_000L, state = "waiting_input", start = true)
            monitor.update(workWithoutId)

            // Missing questionId + blank turnId must NOT flip to running immediately; it schedules an authoritative poll
            monitor.cancelQuestionFromPush("q-A", "ah:pc-1::hub-q", "")
            assertEquals("waiting_input", monitor.visibleWork().first { it.key == workWithoutId.key }.state)
            assertEquals(0, pollCount)

            // Authoritative poll confirms newer question q-B is still awaiting_input -> stays waiting_input with q-B
            runCurrent()
            assertEquals(1, pollCount)
            val refreshed = monitor.visibleWork().first { it.key == workWithoutId.key }
            assertEquals("waiting_input", refreshed.state)
            assertEquals("q-B", refreshed.questionId)

            // Now a second missing-ID entry where authoritative poll confirms session resumed running
            monitor.update(workWithoutId.copy(start = false, state = "waiting_input", questionId = ""))
            nextSnapshot = """{"runners":[{"runner_id":"pc-1","hello":{"host_generation":"g1","pending_questions":[]}}],
                "sessions":[{"runner_id":"pc-1","binding":{"hub_session_id":"hub-q","current_turn_id":"turn-q",
                "host_generation":"g1","execution_state":"running"}}]}"""
            monitor.cancelQuestionFromPush("q-B", "ah:pc-1::hub-q", "turn-q")
            assertEquals("waiting_input", monitor.visibleWork().first { it.key == workWithoutId.key }.state)
            runCurrent()
            assertEquals(2, pollCount)
            assertEquals("running", monitor.visibleWork().first { it.key == workWithoutId.key }.state)
            assertEquals("", monitor.visibleWork().first { it.key == workWithoutId.key }.questionId)

            // Multiple concurrent pending_questions select primary pending question deterministically
            val multiQuestionHello = Json.parseToJsonElement(
                """{"pending_questions":[
                    {"hub_session_id":"hub-q","turn_id":"turn-q","host_generation":"g1","question_id":"q-1"},
                    {"hub_session_id":"hub-q","turn_id":"turn-q","host_generation":"g1","question_id":"q-2"}
                ]}""",
            ) as JsonObject
            assertEquals(
                RemoteQuestionIdentity(questionId = "q-1", turnId = "turn-q"),
                RemoteQuestionIdentity.resolve(multiQuestionHello, "hub-q", "turn-q", "g1"),
            )
            monitor.bind(null)
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun `RemoteWorkMonitor applyPollUpdates preserves newer questionId and cancelled question state against stale in-flight polls`() {
        val monitor = RemoteWorkMonitor({}, {})

        // Case 1: In-flight poll starts on waiting_input/q-A, Web updates to waiting_input/q-B, stale poll returns q-A
        val workA = RemoteWork("pc-1", "hub-q1", "turn-q", 1_000L, state = "waiting_input", start = true, questionId = "q-A")
        monitor.update(workA)
        val requestedA = mapOf(workA.key to workA)
        monitor.update(workA.copy(start = false, state = "waiting_input", questionId = "q-B"))

        // Stale poll returning q-A must not overwrite q-B
        monitor.applyPollUpdates(requestedA, listOf(workA.copy(start = false, activityAtMs = 2_000L)))
        val afterStalePoll = monitor.visibleWork().first { it.key == workA.key }
        assertEquals("waiting_input", afterStalePoll.state)
        assertEquals("q-B", afterStalePoll.questionId)

        // Stale poll returning running/"" must also not clear newer q-B
        monitor.applyPollUpdates(requestedA, listOf(workA.copy(start = false, state = "running", questionId = "", activityAtMs = 2_100L)))
        val afterStaleRunning = monitor.visibleWork().first { it.key == workA.key }
        assertEquals("waiting_input", afterStaleRunning.state)
        assertEquals("q-B", afterStaleRunning.questionId)

        // Subsequent late cancel for q-A still must not flip q-B to running
        monitor.cancelQuestionFromPush("q-A", "ah:pc-1::hub-q1", "turn-q")
        val afterLateCancel = monitor.visibleWork().first { it.key == workA.key }
        assertEquals("waiting_input", afterLateCancel.state)
        assertEquals("q-B", afterLateCancel.questionId)

        // Case 2: In-flight poll starts on waiting_input/q-A, push cancels q-A -> running/"", stale poll returns q-A
        val workCancelled = RemoteWork("pc-1", "hub-q2", "turn-q2", 1_000L, state = "waiting_input", start = true, questionId = "q-A")
        monitor.update(workCancelled)
        val requestedCancelled = mapOf(workCancelled.key to workCancelled)
        monitor.cancelQuestionFromPush("q-A", "ah:pc-1::hub-q2", "turn-q2")
        assertEquals("running", monitor.visibleWork().first { it.key == workCancelled.key }.state)

        // Stale poll returning cancelled q-A must not revert running back to waiting_input/q-A
        monitor.applyPollUpdates(requestedCancelled, listOf(workCancelled.copy(start = false, activityAtMs = 2_000L)))
        val afterStaleCancelledPoll = monitor.visibleWork().first { it.key == workCancelled.key }
        assertEquals("running", afterStaleCancelledPoll.state)
        assertEquals("", afterStaleCancelledPoll.questionId)

        // A genuinely newer question q-C discovered by poll after q-A was cancelled is still applied
        monitor.applyPollUpdates(
            requestedCancelled,
            listOf(workCancelled.copy(start = false, state = "waiting_input", questionId = "q-C", activityAtMs = 2_200L)),
        )
        val afterNewQuestionPoll = monitor.visibleWork().first { it.key == workCancelled.key }
        assertEquals("waiting_input", afterNewQuestionPoll.state)
        assertEquals("q-C", afterNewQuestionPoll.questionId)
    }

    @Test
    fun `inline approval extras attach trimmed EXTRA_SESSION_ID for session shade cancellation and omit blank sessionId`() {
        val notifId = OsmatKeepAliveService.inlineApprovalNotificationId("appr-inline-1")

        // Non-blank sessionId is trimmed and tagged under EXTRA_SESSION_ID so cancelSessionNotifications clears it
        val taggedExtras = OsmatKeepAliveService.buildInlineApprovalExtrasMap("  ah:pc-1::sess-a  ")
        assertEquals(mapOf(OsmatNotificationHelper.EXTRA_SESSION_ID to "ah:pc-1::sess-a"), taggedExtras)
        assertTrue(
            shouldCancelSessionNotification(
                notificationId = notifId,
                notificationSessionId = taggedExtras[OsmatNotificationHelper.EXTRA_SESSION_ID],
                targetSessionKey = "ah:pc-1::sess-a",
            ),
        )
        assertFalse(
            shouldCancelSessionNotification(
                notificationId = notifId,
                notificationSessionId = taggedExtras[OsmatNotificationHelper.EXTRA_SESSION_ID],
                targetSessionKey = "ah:pc-1::sess-b",
            ),
        )

        // Null or blank sessionId omits EXTRA_SESSION_ID so untagged notifications never match any session
        val nullExtras = OsmatKeepAliveService.buildInlineApprovalExtrasMap(null)
        val blankExtras = OsmatKeepAliveService.buildInlineApprovalExtrasMap("   ")
        assertTrue(nullExtras.isEmpty())
        assertTrue(blankExtras.isEmpty())
        assertFalse(
            shouldCancelSessionNotification(
                notificationId = notifId,
                notificationSessionId = nullExtras[OsmatNotificationHelper.EXTRA_SESSION_ID],
                targetSessionKey = "ah:pc-1::sess-a",
            ),
        )
        assertFalse(
            shouldCancelSessionNotification(
                notificationId = notifId,
                notificationSessionId = blankExtras[OsmatNotificationHelper.EXTRA_SESSION_ID],
                targetSessionKey = "ah:pc-1::sess-a",
            ),
        )
    }

    @Test
    fun `OsmatKeepAliveService start skips FGS launch when persistent keepalive is disabled and starts when enabled`() {
        val ctx = FakeKeepAliveContext()
        OsmatKeepAliveService.stateLatch.onDestroyed()
        try {
            assertFalse(OsmatNotificationHelper.isPersistentKeepAliveEnabled(ctx))
            assertFalse(
                OsmatKeepAliveService.start(ctx),
                "start() must return false when persistent keepalive is disabled",
            )
            assertEquals(0, ctx.startCalls, "Disabled keepalive must not call startForegroundService/startService")
            assertFalse(OsmatKeepAliveService.stateLatch.snapshot().isStarting)

            // Enabling persistent keepalive allows start() to launch the FGS once
            OsmatNotificationHelper.setPersistentKeepAliveEnabled(ctx, true)
            assertTrue(OsmatKeepAliveService.start(ctx))
            assertEquals(1, ctx.startCalls)
            assertTrue(OsmatKeepAliveService.stateLatch.snapshot().isStarting)
        } finally {
            OsmatKeepAliveService.stateLatch.onDestroyed()
        }
    }

    @Test
    fun `OsmatQuickTileService toggleKeepAliveFromTile syncs persistent keepalive preference and service lifecycle`() {
        val ctx = FakeKeepAliveContext()
        OsmatKeepAliveService.stateLatch.onDestroyed()
        try {
            // Inactive -> tap enables preference and starts FGS
            assertFalse(OsmatNotificationHelper.isPersistentKeepAliveEnabled(ctx))
            assertTrue(OsmatQuickTileService.toggleKeepAliveFromTile(ctx))
            assertTrue(OsmatNotificationHelper.isPersistentKeepAliveEnabled(ctx))
            assertEquals(1, ctx.startCalls)
            assertTrue(OsmatKeepAliveService.stateLatch.snapshot().isStarting)

            // Tapping again while still starting persists disabled and defers stop safely until onForegroundEntered
            assertFalse(OsmatQuickTileService.toggleKeepAliveFromTile(ctx))
            assertFalse(OsmatNotificationHelper.isPersistentKeepAliveEnabled(ctx))
            assertEquals(0, ctx.stopCalls, "Must not call stopService prematurely while FGS start is in flight")
            assertTrue(OsmatKeepAliveService.stateLatch.snapshot().stopRequested)
            assertFalse(OsmatKeepAliveService.stateLatch.onForegroundEntered())

            // Re-enable, enter foreground, then tap to disable -> stops immediately
            assertTrue(OsmatQuickTileService.toggleKeepAliveFromTile(ctx))
            assertTrue(OsmatKeepAliveService.stateLatch.onForegroundEntered())
            assertTrue(OsmatKeepAliveService.stateLatch.snapshot().isRunning)
            assertFalse(OsmatQuickTileService.toggleKeepAliveFromTile(ctx))
            assertFalse(OsmatNotificationHelper.isPersistentKeepAliveEnabled(ctx))
            assertEquals(1, ctx.stopCalls)
            assertFalse(OsmatKeepAliveService.stateLatch.snapshot().isRunning)
        } finally {
            OsmatKeepAliveService.stateLatch.onDestroyed()
        }
    }

    private class FakeKeepAliveContext : ContextWrapper(null) {
        private val prefs = InMemorySharedPreferences()
        var startCalls: Int = 0
        var stopCalls: Int = 0

        override fun getApplicationContext(): Context = this
        override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences = prefs
        override fun startForegroundService(service: Intent?): ComponentName? {
            startCalls++
            return null
        }

        override fun startService(service: Intent?): ComponentName? {
            startCalls++
            return null
        }

        override fun stopService(name: Intent?): Boolean {
            stopCalls++
            return true
        }

        override fun getSystemService(name: String): Any? = null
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
