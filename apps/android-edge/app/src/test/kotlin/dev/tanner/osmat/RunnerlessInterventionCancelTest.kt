package dev.tanner.osmat

import android.app.Activity
import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.keepalive.RemoteWork
import dev.tanner.osmat.keepalive.RemoteWorkMonitor
import dev.tanner.osmat.keepalive.WorkApproval
import dev.tanner.osmat.keepalive.isRunnerlessAgentHubSessionKey
import dev.tanner.osmat.push.AgentHubFcmPayloadHandler
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class RunnerlessInterventionCancelTest {
    @get:Rule val store = TemporaryFolder()

    @Before
    fun resetState() {
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
    }

    @Test
    fun `isRunnerlessAgentHubSessionKey identifies runnerless ah keys and rejects qualified or malformed keys`() {
        assertTrue(isRunnerlessAgentHubSessionKey("ah::hub-1"))
        assertTrue(isRunnerlessAgentHubSessionKey("  ah::hub-1  "))
        assertTrue(isRunnerlessAgentHubSessionKey("ah:  ::hub-1"))
        assertFalse(isRunnerlessAgentHubSessionKey("ah:pc-1::hub-1"))
        assertFalse(isRunnerlessAgentHubSessionKey("ah::"))
        assertFalse(isRunnerlessAgentHubSessionKey("ah:"))
        assertFalse(isRunnerlessAgentHubSessionKey("hub-1"))
        assertFalse(isRunnerlessAgentHubSessionKey(""))
        assertFalse(isRunnerlessAgentHubSessionKey(null))
    }

    @Test
    fun `runnerless cancel_approval reconciles ambiguous multi-runner matches and scopes single-runner tombstones`() = runTest {
        val ctx = Activity()
        val notifPc1 = AgentHubFcmPayloadHandler.approvalNotificationId("ap-shared", "ah:pc-1::hub-1", "turn-1")
        val notifPc2 = AgentHubFcmPayloadHandler.approvalNotificationId("ap-shared", "ah:pc-2::hub-1", "turn-1")
        val entryPc1 = AgentHubFcmPayloadHandler.ActiveNotificationEntry(
            id = notifPc1,
            tag = null,
            sessionId = "ah:pc-1::hub-1",
            isIntervention = true,
            turnId = "turn-1",
            approvalId = "ap-shared",
        )
        val entryPc2 = AgentHubFcmPayloadHandler.ActiveNotificationEntry(
            id = notifPc2,
            tag = null,
            sessionId = "ah:pc-2::hub-1",
            isIntervention = true,
            turnId = "turn-1",
            approvalId = "ap-shared",
        )
        val runnerlessCancel = mapOf(
            "type" to "cancel_approval",
            "hub_session_id" to "hub-1",
            "turn_id" to "turn-1",
            "approval_id" to "ap-shared",
        )

        val canceledAmbiguous = mutableListOf<Int>()
        var ambiguousEntries: List<AgentHubFcmPayloadHandler.ActiveNotificationEntry> = emptyList()
        AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = runnerlessCancel,
            onRemoteApprovalCancelled = { _, _, _ -> error("ambiguous approval must be reconciled first") },
            cancelNotification = { _, id -> canceledAmbiguous.add(id); true },
            activeNotifications = { listOf(entryPc1, entryPc2) },
            onAmbiguousApprovalCancel = { _, _, entries -> ambiguousEntries = entries },
        )
        assertEquals(listOf(entryPc1, entryPc2), ambiguousEntries)
        assertFalse(notifPc1 in canceledAmbiguous)
        assertFalse(notifPc2 in canceledAmbiguous)
        assertFalse(AgentHubFcmPayloadHandler.isCanceledTombstone("approval", "ap-shared", sessionKey = "ah:pc-1::hub-1", turnId = "turn-1"))
        assertFalse(AgentHubFcmPayloadHandler.isCanceledTombstone("approval", "ap-shared", sessionKey = "ah:pc-2::hub-1", turnId = "turn-1"))

        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
        val canceledSingle = mutableListOf<Int>()
        var singleAmbiguousCalled = false
        AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = runnerlessCancel,
            onRemoteApprovalCancelled = { _, key, turn ->
                assertEquals("ah:pc-1::hub-1", key)
                assertEquals("turn-1", turn)
            },
            cancelNotification = { _, id -> canceledSingle.add(id); true },
            activeNotifications = { listOf(entryPc1) },
            onAmbiguousApprovalCancel = { _, _, _ -> singleAmbiguousCalled = true },
        )
        assertFalse(singleAmbiguousCalled)
        assertTrue(notifPc1 in canceledSingle)
        assertTrue(AgentHubFcmPayloadHandler.isCanceledTombstone("approval", "ap-shared", sessionKey = "ah:pc-1::hub-1", turnId = "turn-1"))
        assertFalse(AgentHubFcmPayloadHandler.isCanceledTombstone("approval", "ap-shared", sessionKey = "ah:pc-2::hub-1", turnId = "turn-1"))

        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
        AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = runnerlessCancel,
            onRemoteApprovalCancelled = { _, _, _ -> },
            cancelNotification = { _, _ -> true },
            activeNotifications = { emptyList() },
        )
        assertTrue(AgentHubFcmPayloadHandler.isCanceledTombstone("approval", "ap-shared", sessionKey = "ah:pc-1::hub-1", turnId = "turn-1"))

        val dispatcher = StandardTestDispatcher(testScheduler)
        var refreshPolls = 0
        val monitor = RemoteWorkMonitor(
            onChange = {},
            onFinish = {},
            scope = this,
            ioDispatcher = dispatcher,
            pollGateway = { _, _ ->
                refreshPolls++
                RemoteWorkMonitor.GatewayPollResult(200, emptyList())
            },
        )
        monitor.bind(AgentHubGatewayClient(SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = store.root)))
        monitor.update(RemoteWork("pc-1", "hub-1", "turn-1", 1_000L, state = "waiting", start = true, approval = WorkApproval("ap-shared", "turn-1")))
        monitor.update(RemoteWork("pc-2", "hub-1", "turn-1", 1_000L, state = "waiting", start = true, approval = WorkApproval("ap-shared", "turn-1")))

        monitor.cancelApprovalFromPush("ap-shared", sessionKey = "ah::hub-1", turnId = "turn-1")
        runCurrent()
        assertEquals(1, refreshPolls)
        assertEquals(2, monitor.visibleWork().count { it.approval?.id == "ap-shared" })
    }

    @Test
    fun `runnerless cancel_question reconciles ambiguous multi-runner matches and scopes single-runner tombstones`() = runTest {
        val ctx = Activity()
        val notifPc1 = AgentHubFcmPayloadHandler.questionNotificationId("q-shared", "ah:pc-1::hub-1", "turn-1")
        val notifPc2 = AgentHubFcmPayloadHandler.questionNotificationId("q-shared", "ah:pc-2::hub-1", "turn-1")
        val entryPc1 = AgentHubFcmPayloadHandler.ActiveNotificationEntry(
            id = notifPc1,
            tag = null,
            sessionId = "ah:pc-1::hub-1",
            isIntervention = true,
            turnId = "turn-1",
            questionId = "q-shared",
        )
        val entryPc2 = AgentHubFcmPayloadHandler.ActiveNotificationEntry(
            id = notifPc2,
            tag = null,
            sessionId = "ah:pc-2::hub-1",
            isIntervention = true,
            turnId = "turn-1",
            questionId = "q-shared",
        )
        val runnerlessCancel = mapOf(
            "type" to "cancel_question",
            "hub_session_id" to "hub-1",
            "turn_id" to "turn-1",
            "question_id" to "q-shared",
        )

        val canceledAmbiguous = mutableListOf<Int>()
        var ambiguousEntries: List<AgentHubFcmPayloadHandler.ActiveNotificationEntry> = emptyList()
        AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = runnerlessCancel,
            onRemoteQuestionCancelled = { _, _, _ -> error("ambiguous question must be reconciled first") },
            cancelNotification = { _, id -> canceledAmbiguous.add(id); true },
            activeNotifications = { listOf(entryPc1, entryPc2) },
            onAmbiguousQuestionCancel = { _, _, entries -> ambiguousEntries = entries },
        )
        assertEquals(listOf(entryPc1, entryPc2), ambiguousEntries)
        assertFalse(notifPc1 in canceledAmbiguous)
        assertFalse(notifPc2 in canceledAmbiguous)
        assertFalse(AgentHubFcmPayloadHandler.isCanceledTombstone("question", "q-shared", sessionKey = "ah:pc-1::hub-1", turnId = "turn-1"))
        assertFalse(AgentHubFcmPayloadHandler.isCanceledTombstone("question", "q-shared", sessionKey = "ah:pc-2::hub-1", turnId = "turn-1"))

        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
        val canceledSingle = mutableListOf<Int>()
        var singleAmbiguousCalled = false
        AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = runnerlessCancel,
            onRemoteQuestionCancelled = { _, key, turn ->
                assertEquals("ah:pc-1::hub-1", key)
                assertEquals("turn-1", turn)
            },
            cancelNotification = { _, id -> canceledSingle.add(id); true },
            activeNotifications = { listOf(entryPc1) },
            onAmbiguousQuestionCancel = { _, _, _ -> singleAmbiguousCalled = true },
        )
        assertFalse(singleAmbiguousCalled)
        assertTrue(notifPc1 in canceledSingle)
        assertTrue(AgentHubFcmPayloadHandler.isCanceledTombstone("question", "q-shared", sessionKey = "ah:pc-1::hub-1", turnId = "turn-1"))
        assertFalse(AgentHubFcmPayloadHandler.isCanceledTombstone("question", "q-shared", sessionKey = "ah:pc-2::hub-1", turnId = "turn-1"))

        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
        AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = runnerlessCancel,
            onRemoteQuestionCancelled = { _, _, _ -> },
            cancelNotification = { _, _ -> true },
            activeNotifications = { emptyList() },
        )
        assertTrue(AgentHubFcmPayloadHandler.isCanceledTombstone("question", "q-shared", sessionKey = "ah:pc-1::hub-1", turnId = "turn-1"))

        val dispatcher = StandardTestDispatcher(testScheduler)
        var refreshPolls = 0
        val monitor = RemoteWorkMonitor(
            onChange = {},
            onFinish = {},
            scope = this,
            ioDispatcher = dispatcher,
            pollGateway = { _, _ ->
                refreshPolls++
                RemoteWorkMonitor.GatewayPollResult(200, emptyList())
            },
        )
        monitor.bind(AgentHubGatewayClient(SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = store.root)))
        val workPc1 = RemoteWork("pc-1", "hub-1", "turn-1", 1_000L, state = "waiting_input", start = true, questionId = "q-shared")
        val workPc2 = RemoteWork("pc-2", "hub-1", "turn-1", 1_000L, state = "waiting_input", start = true, questionId = "q-shared")
        monitor.update(workPc1)
        monitor.update(workPc2)

        monitor.cancelQuestionFromPush("q-shared", sessionKey = "ah::hub-1", turnId = "turn-1")
        runCurrent()
        assertEquals(1, refreshPolls)
        assertEquals(2, monitor.visibleWork().count { it.state == "waiting_input" })

        monitor.update(workPc2.copy(start = false, questionId = ""))
        monitor.cancelQuestionFromPush("q-shared", sessionKey = "ah::hub-1", turnId = "turn-1")
        runCurrent()
        assertEquals(2, refreshPolls)
        assertEquals(2, monitor.visibleWork().count { it.state == "waiting_input" })

        monitor.update(workPc2.copy(start = false, questionId = "q-other"))
        monitor.cancelQuestionFromPush("", sessionKey = "ah::hub-1", turnId = "turn-1")
        runCurrent()
        assertEquals(3, refreshPolls)
        assertEquals(2, monitor.visibleWork().count { it.state == "waiting_input" })

        monitor.cancelQuestionFromPush("q-shared", sessionKey = "ah::hub-1", turnId = "turn-1")
        runCurrent()
        assertEquals(4, refreshPolls)
        assertEquals("running", monitor.visibleWork().first { it.key == workPc1.key }.state)
        assertEquals("", monitor.visibleWork().first { it.key == workPc1.key }.questionId)
        assertEquals("waiting_input", monitor.visibleWork().first { it.key == workPc2.key }.state)
        assertEquals("q-other", monitor.visibleWork().first { it.key == workPc2.key }.questionId)
    }
}
