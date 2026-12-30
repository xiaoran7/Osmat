package dev.tanner.osmat

import android.app.Activity
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.push.AgentHubFcmPayloadHandler
import dev.tanner.osmat.push.InterventionNotificationReconciler
import dev.tanner.osmat.security.SecureConfigStore
import org.junit.After
import org.junit.Before
import org.junit.Test
import java.io.File
import java.net.HttpURLConnection
import java.net.URI
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Unit and loopback integration tests for [InterventionNotificationReconciler]:
 * - Direct cancel for single-session turnless native (`sess_1`) and runnerless (`ah::hub-1`) alerts.
 * - Multi-session and distinct-turn conflict preservation in `ambiguousEntries`.
 * - Overlay callback sync during async snapshot reconciliation.
 * - Account-switch epoch fencing via `quiesceAgentHubAccountState`.
 *
 * Author: Tanner
 */
class InterventionNotificationReconcilerTest {

    @Before
    fun setUp() {
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
        InterventionNotificationReconciler.resetForAccountSwitch()
    }

    @After
    fun tearDown() {
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
        InterventionNotificationReconciler.resetForAccountSwitch()
    }

    @Test
    fun `turnless cancel_approval and cancel_question for native and runnerless sessions cancel immediately without reconcileAsync`() {
        val ctx = Activity()
        val cases = listOf(
            Triple("approval", "ap-native", "sess_1"),
            Triple("approval", "ap-runnerless", "ah::hub-1"),
            Triple("question", "q-native", "sess_1"),
            Triple("question", "q-runnerless", "ah::hub-1"),
        )

        for ((kind, targetId, sessionId) in cases) {
            AgentHubFcmPayloadHandler.clearDedupCacheForTest()
            val notifId = if (kind == "approval") {
                AgentHubFcmPayloadHandler.approvalNotificationId(targetId, sessionId)
            } else {
                AgentHubFcmPayloadHandler.questionNotificationId(targetId, sessionId)
            }
            val entry = AgentHubFcmPayloadHandler.ActiveNotificationEntry(
                id = notifId,
                tag = null,
                sessionId = sessionId,
                isIntervention = true,
                approvalId = if (kind == "approval") targetId else null,
                questionId = if (kind == "question") targetId else null,
                turnId = null,
            )
            val payload = if (kind == "approval") {
                mapOf("type" to "cancel_approval", "approval_id" to targetId)
            } else {
                mapOf("type" to "cancel_question", "question_id" to targetId)
            }

            val canceledIds = mutableListOf<Int>()
            val overlayCallbacks = mutableListOf<Triple<String, String?, String>>()
            var ambiguousInvoked = false
            AgentHubFcmPayloadHandler.trackActiveInterventionNotification(notifId)

            val result = AgentHubFcmPayloadHandler.handleIncoming(
                context = ctx,
                data = payload,
                onRemoteApprovalCancelled = { id, key, turn -> overlayCallbacks.add(Triple(id, key, turn)) },
                onRemoteQuestionCancelled = { id, key, turn -> overlayCallbacks.add(Triple(id, key, turn)) },
                cancelNotification = { _, id -> canceledIds.add(id); true },
                activeNotifications = { listOf(entry) },
                onAmbiguousApprovalCancel = { _, _, _ -> ambiguousInvoked = true },
                onAmbiguousQuestionCancel = { _, _, _ -> ambiguousInvoked = true },
            )

            assertTrue(result, "Expected direct cancel for $kind ($sessionId)")
            assertFalse(ambiguousInvoked, "Should not route $kind ($sessionId) to reconcileAsync")
            assertTrue(notifId in canceledIds, "Expected notifId $notifId to be canceled for $kind ($sessionId)")
            assertFalse(AgentHubFcmPayloadHandler.isActiveInterventionNotification(notifId))
            assertEquals(listOf(Triple<String, String?, String>(targetId, sessionId, "")), overlayCallbacks)
            assertTrue(AgentHubFcmPayloadHandler.isCanceledTombstone(kind, targetId, sessionKey = sessionId))
        }
    }

    @Test
    fun `resolveCancelTargets keeps multi-session and distinct turnId conflicts in ambiguousEntries`() {
        val multiNative = listOf(
            AgentHubFcmPayloadHandler.ActiveNotificationEntry(
                id = 101, tag = null, sessionId = "sess_1", isIntervention = true, approvalId = "ap-dup", turnId = null,
            ),
            AgentHubFcmPayloadHandler.ActiveNotificationEntry(
                id = 102, tag = null, sessionId = "sess_2", isIntervention = true, approvalId = "ap-dup", turnId = null,
            ),
        )
        val multiRes = InterventionNotificationReconciler.resolveCancelTargets(
            config = InterventionNotificationReconciler.APPROVAL,
            targetId = "ap-dup",
            sessionKey = null,
            turnId = "",
            activeEntries = multiNative,
        )
        assertTrue(multiRes.cancelIds.isEmpty())
        assertEquals(multiNative, multiRes.ambiguousEntries)

        val multiTurn = listOf(
            AgentHubFcmPayloadHandler.ActiveNotificationEntry(
                id = 201, tag = null, sessionId = "sess_1", isIntervention = true, questionId = "q-dup", turnId = "turn-1",
            ),
            AgentHubFcmPayloadHandler.ActiveNotificationEntry(
                id = 202, tag = null, sessionId = "sess_1", isIntervention = true, questionId = "q-dup", turnId = "turn-2",
            ),
        )
        val turnRes = InterventionNotificationReconciler.resolveCancelTargets(
            config = InterventionNotificationReconciler.QUESTION,
            targetId = "q-dup",
            sessionKey = "sess_1",
            turnId = "",
            activeEntries = multiTurn,
        )
        assertTrue(turnRes.cancelIds.isEmpty())
        assertEquals(multiTurn, turnRes.ambiguousEntries)
    }

    @Test
    fun `reconcileAsync clears only resolved remote session and invokes overlay cancel callbacks`() {
        val ctx = Activity()
        val entryA = AgentHubFcmPayloadHandler.ActiveNotificationEntry(
            id = 301,
            tag = null,
            sessionId = "ah:pc-1::hub-1",
            isIntervention = true,
            approvalId = "ap-shared",
            turnId = "turn-1",
        )
        val entryB = AgentHubFcmPayloadHandler.ActiveNotificationEntry(
            id = 302,
            tag = null,
            sessionId = "ah:pc-1::hub-2",
            isIntervention = true,
            approvalId = "ap-shared",
            turnId = "turn-2",
        )
        val approvalSnapshot = """
            {
              "ok": true, "has_more": false,
              "runners": [{"runner_id": "pc-1", "online": true, "hello": {"host_generation": "gen-1",
                "pending_approvals": [{"hub_session_id": "hub-2", "host_generation": "gen-1", "turn_id": "turn-2", "approval_id": "ap-shared"}]}}],
              "sessions": [
                {"runner_id": "pc-1", "online": true, "binding": {"hub_session_id": "hub-1", "execution_state": "running", "current_turn_id": "turn-1", "host_generation": "gen-1"}},
                {"runner_id": "pc-1", "online": true, "binding": {"hub_session_id": "hub-2", "execution_state": "awaiting_permission", "current_turn_id": "turn-2", "host_generation": "gen-1"}}
              ]
            }
        """.trimIndent()

        AgentHubFcmPayloadHandler.trackActiveInterventionNotification(entryA.id)
        AgentHubFcmPayloadHandler.trackActiveInterventionNotification(entryB.id)
        val canceledApprovals = mutableListOf<Int>()
        val overlayApprovals = mutableListOf<Triple<String, String?, String>>()

        InterventionNotificationReconciler.reconcileAsync(
            config = InterventionNotificationReconciler.APPROVAL,
            context = ctx,
            targetId = "ap-shared",
            entries = listOf(entryA, entryB),
            cancelNotification = { _, id -> canceledApprovals.add(id); true },
            onRemoteCancelled = { id, key, turn -> overlayApprovals.add(Triple(id, key, turn)) },
            fetchSnapshot = { approvalSnapshot to { null } },
        )

        assertEquals(listOf(entryA.id), canceledApprovals)
        assertFalse(AgentHubFcmPayloadHandler.isActiveInterventionNotification(entryA.id))
        assertTrue(AgentHubFcmPayloadHandler.isActiveInterventionNotification(entryB.id))
        assertEquals(listOf(Triple<String, String?, String>("ap-shared", "ah:pc-1::hub-1", "turn-1")), overlayApprovals)
        assertTrue(AgentHubFcmPayloadHandler.isCanceledTombstone("approval", "ap-shared", sessionKey = "ah:pc-1::hub-1", turnId = "turn-1"))
        assertFalse(AgentHubFcmPayloadHandler.isCanceledTombstone("approval", "ap-shared", sessionKey = "ah:pc-1::hub-2", turnId = "turn-2"))

        // Verify question overlay callback as well
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
        val qEntryA = AgentHubFcmPayloadHandler.ActiveNotificationEntry(
            id = 401,
            tag = null,
            sessionId = "ah:pc-1::hub-1",
            isIntervention = true,
            questionId = "q-shared",
            turnId = "turn-1",
        )
        val qEntryB = AgentHubFcmPayloadHandler.ActiveNotificationEntry(
            id = 402,
            tag = null,
            sessionId = "ah:pc-1::hub-2",
            isIntervention = true,
            questionId = "q-shared",
            turnId = "turn-2",
        )
        val questionSnapshot = """
            {
              "ok": true, "has_more": false,
              "runners": [{"runner_id": "pc-1", "online": true, "hello": {"host_generation": "gen-1",
                "pending_questions": [{"hub_session_id": "hub-2", "host_generation": "gen-1", "turn_id": "turn-2", "question_id": "q-shared"}]}}],
              "sessions": [
                {"runner_id": "pc-1", "online": true, "binding": {"hub_session_id": "hub-1", "execution_state": "running", "current_turn_id": "turn-1", "host_generation": "gen-1"}},
                {"runner_id": "pc-1", "online": true, "binding": {"hub_session_id": "hub-2", "execution_state": "awaiting_input", "current_turn_id": "turn-2", "host_generation": "gen-1"}}
              ]
            }
        """.trimIndent()

        val canceledQuestions = mutableListOf<Int>()
        val overlayQuestions = mutableListOf<Triple<String, String?, String>>()
        InterventionNotificationReconciler.reconcileAsync(
            config = InterventionNotificationReconciler.QUESTION,
            context = ctx,
            targetId = "q-shared",
            entries = listOf(qEntryA, qEntryB),
            cancelNotification = { _, id -> canceledQuestions.add(id); true },
            onRemoteCancelled = { id, key, turn -> overlayQuestions.add(Triple(id, key, turn)) },
            fetchSnapshot = { questionSnapshot to { null } },
        )

        assertEquals(listOf(qEntryA.id), canceledQuestions)
        assertEquals(listOf(Triple<String, String?, String>("q-shared", "ah:pc-1::hub-1", "turn-1")), overlayQuestions)
    }

    @Test
    fun `quiesceAgentHubAccountState aborts in-flight reconcileAsync before tombstones, cancels, or overlay callbacks`() {
        val ctx = Activity()
        val tempRoot = Files.createTempDirectory("osmat-reconcile-epoch-").toFile()
        val entry = AgentHubFcmPayloadHandler.ActiveNotificationEntry(
            id = 501,
            tag = null,
            sessionId = "ah:pc-1::hub-1",
            isIntervention = true,
            approvalId = "ap-inflight",
            turnId = "turn-1",
        )
        val snapshot = """
            {
              "ok": true, "has_more": false,
              "runners": [{"runner_id": "pc-1", "online": true, "hello": {"host_generation": "gen-1", "pending_approvals": []}}],
              "sessions": [
                {"runner_id": "pc-1", "online": true, "binding": {"hub_session_id": "hub-1", "execution_state": "running", "current_turn_id": "turn-1", "host_generation": "gen-1"}}
              ]
            }
        """.trimIndent()

        val inFlightStarted = CountDownLatch(1)
        val allowFinish = CountDownLatch(1)
        val canceledIds = mutableListOf<Int>()
        val overlayCallbacks = mutableListOf<Triple<String, String?, String>>()

        val worker = Thread {
            InterventionNotificationReconciler.reconcileAsync(
                config = InterventionNotificationReconciler.APPROVAL,
                context = ctx,
                targetId = "ap-inflight",
                entries = listOf(entry),
                cancelNotification = { _, id -> canceledIds.add(id); true },
                onRemoteCancelled = { id, key, turn -> overlayCallbacks.add(Triple(id, key, turn)) },
                fetchSnapshot = {
                    inFlightStarted.countDown()
                    assertTrue(allowFinish.await(5, TimeUnit.SECONDS))
                    snapshot to { null }
                },
            )
        }

        val store = SecureConfigStore(
            secretKey = SecureConfigStore.generateJvmTestKey(),
            storageDir = File(tempRoot, "store"),
        )
        try {
            LoopbackControlServer(
                requestedPort = 0,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
            ).use { server ->
                server.start()
                worker.start()
                assertTrue(inFlightStarted.await(5, TimeUnit.SECONDS))

                // Trigger quiesceAgentHubAccountState via /v1/agenthub/logout while reconcileAsync is in flight
                val conn = (URI("${server.baseUrl}/v1/agenthub/logout").toURL().openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json")
                    server.authToken?.let { setRequestProperty("X-Osmat-Token", it) }
                }
                conn.outputStream.use { it.write("{}".toByteArray(StandardCharsets.UTF_8)) }
                assertEquals(200, conn.responseCode)

                // Re-track a new-account notification with the same ID to verify in-flight worker won't untrack it
                AgentHubFcmPayloadHandler.trackActiveInterventionNotification(entry.id)

                allowFinish.countDown()
                worker.join(5_000L)
                assertFalse(worker.isAlive, "Reconcile worker thread did not finish in time")

                assertTrue(canceledIds.isEmpty(), "Stale in-flight reconcile must not cancel notifications")
                assertTrue(overlayCallbacks.isEmpty(), "Stale in-flight reconcile must not mutate overlay state")
                assertTrue(AgentHubFcmPayloadHandler.isActiveInterventionNotification(entry.id))
                assertFalse(
                    AgentHubFcmPayloadHandler.isCanceledTombstone(
                        "approval",
                        "ap-inflight",
                        sessionKey = "ah:pc-1::hub-1",
                        turnId = "turn-1",
                    ),
                )
            }
        } finally {
            allowFinish.countDown()
            tempRoot.deleteRecursively()
        }
    }
}
