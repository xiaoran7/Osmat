package dev.tanner.osmat

import android.app.Activity
import android.content.SharedPreferences
import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.keepalive.OsmatNotificationHelper
import dev.tanner.osmat.keepalive.OsmatWorkOverlayManager
import dev.tanner.osmat.keepalive.RemoteWork
import dev.tanner.osmat.keepalive.RemoteWorkMonitor
import dev.tanner.osmat.keepalive.WorkApproval
import dev.tanner.osmat.push.AgentHubFcmPayloadHandler
import dev.tanner.osmat.push.QuestionNotificationReconciler
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Before
import org.junit.Test
import java.nio.file.Files
import javax.crypto.KeyGenerator
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

/**
 * Unit tests for Android remote question delivery, cross-path FCM/poll deduplication,
 * deterministic shade retraction on poll/sync/completion/account-switch, and
 * sessionless cancel_question matching by questionId.
 * Author: Tanner
 */
class RemoteInterventionNotificationTest {

    @Before
    fun resetState() {
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
        OsmatNotificationHelper.isForegroundVisible = false
        OsmatNotificationHelper.activeSessionKey = ""
    }

    @Test
    fun `onQuestion fires once per unique questionId, retries on false, and resets on account switch and unbind`() {
        val emitted = mutableListOf<Pair<String, String>>()
        var allowEmit = true
        val monitor = RemoteWorkMonitor(
            onChange = {},
            onFinish = {},
            onQuestion = { work, questionId ->
                if (!allowEmit) {
                    false
                } else {
                    emitted.add(work.key to questionId)
                    true
                }
            },
        )
        val task = RemoteWork("pc", "hub", "turn-1", 100L, title = "Deploy", state = "running", start = true)
        monitor.update(task)
        assertTrue(emitted.isEmpty())

        // Non-waiting_input state or blank questionId or active approval must not emit onQuestion
        monitor.update(task.copy(start = false, state = "running", questionId = "q-ignored"))
        monitor.update(task.copy(start = false, state = "waiting_input", questionId = "   "))
        monitor.update(task.copy(start = false, state = "waiting_input", questionId = "q-with-ap", approval = WorkApproval("ap-1")))
        assertTrue(emitted.isEmpty())

        // Retry when onQuestion returns false, then emit once on next poll
        allowEmit = false
        val qWork = task.copy(start = false, state = "waiting_input", questionId = "q-1", approval = null)
        monitor.update(qWork, fromSnapshot = true)
        assertTrue(emitted.isEmpty())

        allowEmit = true
        monitor.applyPollUpdates(mapOf(qWork.key to qWork), emptyList())
        monitor.update(qWork, fromSnapshot = true)
        assertEquals(listOf("ah:pc::hub" to "q-1"), emitted)

        // Distinct questionId emits once
        monitor.update(task.copy(start = false, state = "waiting_input", questionId = "q-2"), fromSnapshot = true)
        assertEquals(listOf("ah:pc::hub" to "q-1", "ah:pc::hub" to "q-2"), emitted)

        // resetForAccountSwitch clears notifiedQuestionIds
        monitor.resetForAccountSwitch()
        monitor.update(task.copy(state = "waiting_input", questionId = "q-1"))
        assertEquals(listOf("ah:pc::hub" to "q-1", "ah:pc::hub" to "q-2", "ah:pc::hub" to "q-1"), emitted)

        // bind(null) also clears notifiedQuestionIds
        monitor.bind(null)
        monitor.update(task.copy(state = "waiting_input", questionId = "q-1"))
        assertEquals(4, emitted.size)
    }

    @Test
    fun `handlePolledQuestion respects permission, tombstone, FCM dedup, foreground sound-only, and deterministic notifId`() {
        val ctx = TestQuestionActivity(InMemoryQuestionPrefs())
        val work = RemoteWork("pc-1", "hub-7", "turn-1", 1_000L, title = "Release", state = "waiting_input", start = true, questionId = "q-99")
        val posted = mutableListOf<Triple<Int, String, String?>>()
        var soundCalls = 0

        // 1. Disallowed by permission/setting -> RETRY without poisoning dedup cache
        assertEquals(
            OsmatWorkOverlayManager.PolledApprovalResult.RETRY,
            OsmatWorkOverlayManager.handlePolledQuestion(
                ctx = ctx,
                work = work,
                questionId = "q-99",
                shouldNotify = { false },
                isForeground = { false },
                playSound = { soundCalls++; true },
                postNotification = { _, id, title, _, sessionKey -> posted.add(Triple(id, title, sessionKey)); true },
            ),
        )
        assertTrue(posted.isEmpty())

        // 2. Delivery failure -> RETRY and rolls back dedup cache
        assertEquals(
            OsmatWorkOverlayManager.PolledApprovalResult.RETRY,
            OsmatWorkOverlayManager.handlePolledQuestion(
                ctx = ctx,
                work = work,
                questionId = "q-99",
                shouldNotify = { true },
                isForeground = { false },
                playSound = { soundCalls++; true },
                postNotification = { _, _, _, _, _ -> false },
            ),
        )
        assertTrue(posted.isEmpty())

        // 3. Allowed in background -> posts once with deterministic questionNotificationId
        assertEquals(
            OsmatWorkOverlayManager.PolledApprovalResult.NOTIFIED,
            OsmatWorkOverlayManager.handlePolledQuestion(
                ctx = ctx,
                work = work,
                questionId = "q-99",
                shouldNotify = { true },
                isForeground = { false },
                playSound = { soundCalls++; true },
                postNotification = { _, id, title, _, sessionKey -> posted.add(Triple(id, title, sessionKey)); true },
            ),
        )
        assertEquals(
            listOf(
                Triple<Int, String, String?>(
                    AgentHubFcmPayloadHandler.questionNotificationId("q-99", work.key, work.turnId),
                    "Release",
                    "ah:pc-1::hub-7",
                ),
            ),
            posted,
        )

        // 4. Subsequent poll or FCM for the same session+questionId is deduplicated
        assertEquals(
            OsmatWorkOverlayManager.PolledApprovalResult.DEDUPED,
            OsmatWorkOverlayManager.handlePolledQuestion(
                ctx = ctx,
                work = work,
                questionId = "q-99",
                shouldNotify = { true },
                isForeground = { false },
                playSound = { soundCalls++; true },
                postNotification = { _, id, title, _, sessionKey -> posted.add(Triple(id, title, sessionKey)); true },
            ),
        )
        assertTrue(AgentHubFcmPayloadHandler.duplicateQuestion("q-99", sessionKey = work.key, turnId = work.turnId))
        assertEquals(1, posted.size)

        // 5. Cancel tombstone blocks stale polled question
        AgentHubFcmPayloadHandler.recordCancelTombstone("question", "q-cancelled")
        assertEquals(
            OsmatWorkOverlayManager.PolledApprovalResult.DEDUPED,
            OsmatWorkOverlayManager.handlePolledQuestion(
                ctx = ctx,
                work = work,
                questionId = "q-cancelled",
                shouldNotify = { true },
                isForeground = { false },
                playSound = { soundCalls++; true },
                postNotification = { _, id, title, _, sessionKey -> posted.add(Triple(id, title, sessionKey)); true },
            ),
        )
        assertEquals(1, posted.size)

        // 6. Foreground session plays sound only without posting banner
        assertEquals(
            OsmatWorkOverlayManager.PolledApprovalResult.NOTIFIED,
            OsmatWorkOverlayManager.handlePolledQuestion(
                ctx = ctx,
                work = work,
                questionId = "q-fg",
                shouldNotify = { true },
                isForeground = { it == "ah:pc-1::hub-7" },
                playSound = { soundCalls++; true },
                postNotification = { _, id, title, _, sessionKey -> posted.add(Triple(id, title, sessionKey)); true },
            ),
        )
        assertEquals(1, soundCalls)
        assertEquals(1, posted.size)
    }

    @Test
    fun `FCM question and polled question deduplicate symmetrically across paths`() {
        val ctx = TestQuestionActivity(InMemoryQuestionPrefs())
        val work = RemoteWork("pc-1", "hub-1", "turn-1", 1_000L, title = "Build", state = "waiting_input", start = true, questionId = "q-shared")

        // Path A: poll posts first -> FCM with different event_id for same question_id is suppressed
        assertEquals(
            OsmatWorkOverlayManager.PolledApprovalResult.NOTIFIED,
            OsmatWorkOverlayManager.handlePolledQuestion(
                ctx = ctx,
                work = work,
                questionId = "q-shared",
                shouldNotify = { true },
                isForeground = { false },
                playSound = { true },
                postNotification = { _, _, _, _, _ -> true },
            ),
        )
        var fcmDelivered = 0
        val fcmResult = AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = mapOf(
                "type" to "question",
                "event_id" to "evt-q-1",
                "runner_id" to "pc-1",
                "hub_session_id" to "hub-1",
                "question_id" to "q-shared",
                "body" to "Choose target?",
            ),
            deliverNotification = { _, _, _, _, _, _, _ -> fcmDelivered++; true },
        )
        assertFalse(fcmResult)
        assertEquals(0, fcmDelivered)

        // Path B: duplicateQuestion / clearQuestionDedup rollback works
        assertFalse(AgentHubFcmPayloadHandler.duplicateQuestion("q-retry"))
        assertTrue(AgentHubFcmPayloadHandler.duplicateQuestion("q-retry"))
        AgentHubFcmPayloadHandler.clearQuestionDedup("q-retry")
        assertFalse(AgentHubFcmPayloadHandler.duplicateQuestion("q-retry"))
    }

    @Test
    fun `RemoteWorkMonitor retracts active approval and question notifications on clear, replace, completion, and account switch`() {
        val retracted = mutableListOf<Int>()
        val monitor = RemoteWorkMonitor(
            onChange = {},
            onFinish = {},
            onRetractNotification = { retracted.add(it) },
        )

        // 1. Approval ap-1 -> replaced by ap-2 -> cleared to running
        val approvalTask = RemoteWork("pc-1", "hub-a", "turn-1", 1_000L, state = "waiting", start = true, approval = WorkApproval("ap-1"))
        monitor.update(approvalTask)
        assertTrue(retracted.isEmpty())

        monitor.update(approvalTask.copy(start = false, state = "waiting", approval = WorkApproval("ap-2")), fromSnapshot = true)
        assertEquals(listOf(AgentHubFcmPayloadHandler.approvalNotificationId("ap-1", approvalTask.key, "turn-1")), retracted)

        monitor.update(approvalTask.copy(start = false, state = "running", approval = null), fromSnapshot = true)
        assertEquals(
            listOf(
                AgentHubFcmPayloadHandler.approvalNotificationId("ap-1", approvalTask.key, "turn-1"),
                AgentHubFcmPayloadHandler.approvalNotificationId("ap-2", approvalTask.key, "turn-1"),
            ),
            retracted,
        )

        // 2. Question q-1 -> replaced by q-2 -> session completes
        retracted.clear()
        val questionTask = RemoteWork("pc-1", "hub-q", "turn-2", 2_000L, state = "waiting_input", start = true, questionId = "q-1")
        monitor.update(questionTask)
        monitor.update(questionTask.copy(start = false, state = "waiting_input", questionId = "q-2"), fromSnapshot = true)
        assertEquals(listOf(AgentHubFcmPayloadHandler.questionNotificationId("q-1", questionTask.key, "turn-2")), retracted)

        monitor.update(questionTask.copy(start = false, state = "completed", questionId = ""), fromSnapshot = true)
        assertEquals(
            listOf(
                AgentHubFcmPayloadHandler.questionNotificationId("q-1", questionTask.key, "turn-2"),
                AgentHubFcmPayloadHandler.questionNotificationId("q-2", questionTask.key, "turn-2"),
            ),
            retracted,
        )

        // 3. resetForAccountSwitch retracts remaining watched approval & question cards
        retracted.clear()
        val resetA = RemoteWork("pc-1", "hub-x", "turn-3", 3_000L, state = "waiting", start = true, approval = WorkApproval("ap-3"))
        val resetQ = RemoteWork("pc-2", "hub-y", "turn-4", 4_000L, state = "waiting_input", start = true, questionId = "q-3")
        monitor.update(resetA)
        monitor.update(resetQ)
        monitor.resetForAccountSwitch()
        assertEquals(
            listOf(
                AgentHubFcmPayloadHandler.approvalNotificationId("ap-3", resetA.key, "turn-3"),
                AgentHubFcmPayloadHandler.questionNotificationId("q-3", resetQ.key, "turn-4"),
            ),
            retracted,
        )
    }

    @Test
    fun `retractInterventionNotification untracks activeInterventionNotifIds and cancels notification`() {
        val ctx = TestQuestionActivity(InMemoryQuestionPrefs())
        val notifId = AgentHubFcmPayloadHandler.questionNotificationId("q-retract")
        AgentHubFcmPayloadHandler.trackActiveInterventionNotification(notifId)

        val canceledIds = mutableListOf<Int>()
        OsmatWorkOverlayManager.retractInterventionNotification(
            ctx = ctx,
            notifId = notifId,
            cancelNotification = { _, id -> canceledIds.add(id) },
        )
        assertEquals(listOf(notifId), canceledIds)

        // Already untracked, so cancelActiveInterventionNotifications sees 0 remaining tracked IDs
        val remaining = mutableListOf<Int>()
        assertEquals(0, AgentHubFcmPayloadHandler.cancelActiveInterventionNotifications { remaining.add(it) })
        assertTrue(remaining.isEmpty())
    }

    @Test
    fun `sessionless cancel_question matches watched session by questionId without affecting other sessions`() {
        val retracted = mutableListOf<Int>()
        val monitor = RemoteWorkMonitor(
            onChange = {},
            onFinish = {},
            onRetractNotification = { retracted.add(it) },
        )
        val q1 = RemoteWork("pc-1", "hub-1", "turn-1", 1_000L, state = "waiting_input", start = true, questionId = "q-1")
        val q2 = RemoteWork("pc-2", "hub-2", "turn-2", 1_000L, state = "waiting_input", start = true, questionId = "q-2")
        val ap = RemoteWork("pc-1", "hub-3", "turn-3", 1_000L, state = "waiting", start = true, approval = WorkApproval("ap-1"))
        monitor.update(q1)
        monitor.update(q2)
        monitor.update(ap)

        // Blank questionId + blank sessionKey is ignored
        monitor.cancelQuestionFromPush("", null, "")
        assertEquals("waiting_input", monitor.visibleWork().first { it.key == q1.key }.state)

        // Sessionless cancel_question with questionId="q-1" clears only q1 and retracts its notifId
        monitor.cancelQuestionFromPush("q-1", null, "")
        val afterQ1 = monitor.visibleWork().associateBy { it.key }
        assertEquals("running", afterQ1[q1.key]?.state)
        assertEquals("", afterQ1[q1.key]?.questionId)
        assertEquals("waiting_input", afterQ1[q2.key]?.state)
        assertEquals("q-2", afterQ1[q2.key]?.questionId)
        assertEquals("waiting", afterQ1[ap.key]?.state)
        assertEquals(listOf(AgentHubFcmPayloadHandler.questionNotificationId("q-1", q1.key, q1.turnId)), retracted)

        // Whitespace-only sessionKey also matches by questionId
        monitor.cancelQuestionFromPush("q-2", "   ", "turn-2")
        assertEquals("running", monitor.visibleWork().first { it.key == q2.key }.state)

        // FCM handleIncoming with sessionless cancel_question invokes onRemoteQuestionCancelled with null sessionKey
        val ctx = TestQuestionActivity(InMemoryQuestionPrefs())
        val callbackArgs = mutableListOf<Triple<String, String?, String>>()
        AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = mapOf("type" to "cancel_question", "question_id" to "q-push"),
            onRemoteQuestionCancelled = { id, sessionKey, turnId -> callbackArgs.add(Triple(id, sessionKey, turnId)) },
        )
        assertEquals(listOf(Triple<String, String?, String>("q-push", null, "")), callbackArgs)
        assertTrue(AgentHubFcmPayloadHandler.isCanceledTombstone("question", "q-push"))
    }

    @Test
    fun `two sessions with identical questionId both notify with distinct ids and retract independently`() {
        val ctx = TestQuestionActivity(InMemoryQuestionPrefs())
        val posted = mutableListOf<Triple<Int, String, String?>>()
        val retracted = mutableListOf<Int>()
        val monitor = RemoteWorkMonitor(
            onChange = {},
            onFinish = {},
            onQuestion = { work, questionId ->
                OsmatWorkOverlayManager.handlePolledQuestion(
                    ctx = ctx,
                    work = work,
                    questionId = questionId,
                    shouldNotify = { true },
                    isForeground = { false },
                    playSound = { true },
                    postNotification = { _, id, title, _, sessionKey ->
                        posted.add(Triple(id, title, sessionKey))
                        true
                    },
                ) != OsmatWorkOverlayManager.PolledApprovalResult.RETRY
            },
            onRetractNotification = { retracted.add(it) },
        )

        val workA = RemoteWork("pc-1", "hub-1", "turn-1", 1_000L, title = "Task A", state = "waiting_input", start = true, questionId = "q-1")
        val workB = RemoteWork("pc-1", "hub-2", "turn-1", 1_000L, title = "Task B", state = "waiting_input", start = true, questionId = "q-1")
        monitor.update(workA)
        monitor.update(workB)

        val notifA = AgentHubFcmPayloadHandler.questionNotificationId("q-1", workA.key, workA.turnId)
        val notifB = AgentHubFcmPayloadHandler.questionNotificationId("q-1", workB.key, workB.turnId)
        assertNotEquals(notifA, notifB)
        assertEquals(
            listOf(
                Triple<Int, String, String?>(notifA, "Task A", workA.key),
                Triple<Int, String, String?>(notifB, "Task B", workB.key),
            ),
            posted,
        )

        // Repeated updates for either session remain deduplicated
        monitor.update(workA.copy(start = false), fromSnapshot = true)
        monitor.update(workB.copy(start = false), fromSnapshot = true)
        assertEquals(2, posted.size)

        // Resolving session A retracts only session A's notification, leaving session B active
        monitor.update(workA.copy(start = false, state = "running", questionId = ""), fromSnapshot = true)
        assertEquals(listOf(notifA), retracted)
        assertEquals("waiting_input", monitor.visibleWork().first { it.key == workB.key }.state)

        // New turn on session A with the same questionId="q-1" notifies again with a distinct turn-scoped id
        val workATurn2 = workA.copy(turnId = "turn-2", startedAtMs = 2_000L, start = true)
        monitor.update(workATurn2)
        val notifATurn2 = AgentHubFcmPayloadHandler.questionNotificationId("q-1", workATurn2.key, "turn-2")
        assertNotEquals(notifA, notifATurn2)
        assertEquals(3, posted.size)
        assertEquals(Triple<Int, String, String?>(notifATurn2, "Task A", workA.key), posted.last())

        // Session-scoped cancel tombstone for session A does not block session C with the same questionId
        AgentHubFcmPayloadHandler.recordCancelTombstone("question", "q-1", sessionKey = workA.key, turnId = "turn-2")
        val workC = RemoteWork("pc-2", "hub-3", "turn-2", 3_000L, title = "Task C", state = "waiting_input", start = true, questionId = "q-1")
        monitor.update(workC)
        assertEquals(4, posted.size)
        assertEquals(workC.key, posted.last().third)
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun `sessionless cancel_question refreshes instead of clearing when multiple sessions share the same questionId`() = runTest {
        val tempDir = Files.createTempDirectory("osmat-sessionless-ambiguous-q").toFile()
        try {
            val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
            val gateway = AgentHubGatewayClient(SecureConfigStore(key, storageDir = tempDir))
            val dispatcher = StandardTestDispatcher(testScheduler)
            val scope = RemoteWorkMonitor.defaultScope(dispatcher) {}
            var pollCount = 0
            val retracted = mutableListOf<Int>()

            val monitor = RemoteWorkMonitor(
                onChange = {},
                onFinish = {},
                onRetractNotification = { retracted.add(it) },
                scope = scope,
                ioDispatcher = dispatcher,
                pollGateway = { _, _ ->
                    pollCount++
                    RemoteWorkMonitor.GatewayPollResult(200, emptyList())
                },
            )
            monitor.bind(gateway)

            val workA = RemoteWork("pc-1", "hub-1", "turn-1", 1_000L, state = "waiting_input", start = true, questionId = "q-shared")
            val workB = RemoteWork("pc-1", "hub-2", "turn-2", 1_000L, state = "waiting_input", start = true, questionId = "q-shared")
            monitor.update(workA)
            monitor.update(workB)

            // Ambiguous sessionless cancel_question (matches both workA and workB): must refresh, NOT clear either
            monitor.cancelQuestionFromPush("q-shared", null, "")
            advanceUntilIdle()
            assertEquals(1, pollCount)
            assertTrue(retracted.isEmpty())
            val afterAmbiguous = monitor.visibleWork().associateBy { it.key }
            assertEquals("waiting_input", afterAmbiguous[workA.key]?.state)
            assertEquals("q-shared", afterAmbiguous[workA.key]?.questionId)
            assertEquals("waiting_input", afterAmbiguous[workB.key]?.state)
            assertEquals("q-shared", afterAmbiguous[workB.key]?.questionId)

            // When turnId disambiguates to a single session, clears and retracts only that session, then refreshes authoritative state
            monitor.cancelQuestionFromPush("q-shared", null, "turn-1")
            advanceUntilIdle()
            assertEquals(2, pollCount)
            assertEquals(listOf(AgentHubFcmPayloadHandler.questionNotificationId("q-shared", workA.key, "turn-1")), retracted)
            val afterTurnMatch = monitor.visibleWork().associateBy { it.key }
            assertEquals("running", afterTurnMatch[workA.key]?.state)
            assertEquals("", afterTurnMatch[workA.key]?.questionId)
            assertEquals("waiting_input", afterTurnMatch[workB.key]?.state)
            assertEquals("q-shared", afterTurnMatch[workB.key]?.questionId)

            // When the sole waiting_input session has a blank questionId, sessionless cancel must still refresh authoritative state
            monitor.resetForAccountSwitch()
            val blankQuestionWork = RemoteWork("pc-1", "hub-blank", "turn-3", 2_000L, state = "waiting_input", start = true, questionId = "")
            monitor.update(blankQuestionWork)
            monitor.cancelQuestionFromPush("q-unknown", null, "")
            advanceUntilIdle()
            assertEquals(3, pollCount)
            assertEquals("waiting_input", monitor.visibleWork().first { it.key == blankQuestionWork.key }.state)

            // Non-matching non-blank questionId without any blank-questionId session must NOT trigger refresh
            monitor.update(blankQuestionWork.copy(start = false, questionId = "q-other"))
            monitor.cancelQuestionFromPush("q-unrelated", null, "")
            advanceUntilIdle()
            assertEquals(3, pollCount)
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun `FCM question and cancel_question use scoped notification ids across sessions and clean legacy ids on cancel`() {
        val postA = assertIs<AgentHubFcmPayloadHandler.ParsedAction.Post>(
            AgentHubFcmPayloadHandler.parsePayload(
                mapOf(
                    "type" to "question",
                    "runner_id" to "pc-1",
                    "hub_session_id" to "hub-1",
                    "turn_id" to "turn-1",
                    "question_id" to "q-dup",
                    "body" to "Session A question",
                ),
            ),
        )
        val postB = assertIs<AgentHubFcmPayloadHandler.ParsedAction.Post>(
            AgentHubFcmPayloadHandler.parsePayload(
                mapOf(
                    "type" to "question",
                    "runner_id" to "pc-1",
                    "hub_session_id" to "hub-2",
                    "turn_id" to "turn-1",
                    "question_id" to "q-dup",
                    "body" to "Session B question",
                ),
            ),
        )
        val expectedA = AgentHubFcmPayloadHandler.questionNotificationId("q-dup", "ah:pc-1::hub-1", "turn-1")
        val expectedB = AgentHubFcmPayloadHandler.questionNotificationId("q-dup", "ah:pc-1::hub-2", "turn-1")
        val sessionOnlyA = AgentHubFcmPayloadHandler.questionNotificationId("q-dup", "ah:pc-1::hub-1")
        val legacyId = AgentHubFcmPayloadHandler.questionNotificationId("q-dup")
        assertEquals(expectedA, postA.notifId)
        assertEquals(expectedB, postB.notifId)
        assertNotEquals(postA.notifId, postB.notifId)

        // Simulating post-restart cancel_question when RemoteWorkMonitor.watching is empty:
        // must cancel Session A's scoped id (matching polled notification), session-only id, and legacy unscoped id,
        // without canceling Session B's scoped notification id.
        val ctx = TestQuestionActivity(InMemoryQuestionPrefs())
        AgentHubFcmPayloadHandler.trackActiveInterventionNotification(expectedA)
        AgentHubFcmPayloadHandler.trackActiveInterventionNotification(expectedB)
        AgentHubFcmPayloadHandler.trackActiveInterventionNotification(legacyId)
        val canceledIds = mutableListOf<Int>()
        val handled = AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = mapOf(
                "type" to "cancel_question",
                "runner_id" to "pc-1",
                "hub_session_id" to "hub-1",
                "turn_id" to "turn-1",
                "question_id" to "q-dup",
            ),
            onRemoteQuestionCancelled = { _, _, _ -> },
            cancelNotification = { _, id ->
                canceledIds.add(id)
                true
            },
        )
        assertTrue(handled)
        assertEquals(listOf(expectedA, sessionOnlyA, legacyId), canceledIds)
        assertFalse(AgentHubFcmPayloadHandler.isActiveInterventionNotification(expectedA))
        assertFalse(AgentHubFcmPayloadHandler.isActiveInterventionNotification(legacyId))
        assertTrue(AgentHubFcmPayloadHandler.isActiveInterventionNotification(expectedB))
    }

    @Test
    fun `upstream sessionless cancel_question retracts unique scoped notification across restart without clearing ambiguous multi-session cards`() {
        val ctx = TestQuestionActivity(InMemoryQuestionPrefs())
        // Real upstream AgentHub question payload: runner_id + hub_session_id + question_id (no turn_id)
        val postA = assertIs<AgentHubFcmPayloadHandler.ParsedAction.Post>(
            AgentHubFcmPayloadHandler.parsePayload(
                mapOf(
                    "type" to "question",
                    "runner_id" to "pc-1",
                    "hub_session_id" to "hub-1",
                    "question_id" to "q-dup",
                    "body" to "Session A question",
                ),
            ),
        )
        val postB = assertIs<AgentHubFcmPayloadHandler.ParsedAction.Post>(
            AgentHubFcmPayloadHandler.parsePayload(
                mapOf(
                    "type" to "question",
                    "runner_id" to "pc-1",
                    "hub_session_id" to "hub-2",
                    "question_id" to "q-dup",
                    "body" to "Session B question",
                ),
            ),
        )
        val legacyId = AgentHubFcmPayloadHandler.questionNotificationId("q-dup")
        assertNotEquals(postA.notifId, legacyId)
        assertNotEquals(postA.notifId, postB.notifId)

        // Case 1: Unique active card with known turn-1 -> sessionless cancel retracts it and writes exact turn-1 tombstone,
        // so stale turn-1 is blocked while turn-2 with the SAME questionId still notifies within 5 minutes.
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
        val notifATurn1 = AgentHubFcmPayloadHandler.questionNotificationId("q-dup", "ah:pc-1::hub-1", "turn-1")
        val entryATurn1 = AgentHubFcmPayloadHandler.ActiveNotificationEntry(
            id = notifATurn1,
            tag = null,
            sessionId = "ah:pc-1::hub-1",
            isIntervention = true,
            questionId = "q-dup",
            turnId = "turn-1",
        )
        val canceledSingle = mutableListOf<Int>()
        var ambiguousCalls = 0
        val handledSingle = AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = mapOf("type" to "cancel_question", "question_id" to "q-dup"),
            onRemoteQuestionCancelled = { _, _, _ -> },
            cancelNotification = { _, id -> canceledSingle.add(id); true },
            activeNotifications = { listOf(entryATurn1) },
            onAmbiguousQuestionCancel = { _, _, _ -> ambiguousCalls++ },
        )
        assertTrue(handledSingle)
        assertEquals(0, ambiguousCalls)
        assertTrue(notifATurn1 in canceledSingle)
        assertTrue(legacyId in canceledSingle)
        assertTrue(AgentHubFcmPayloadHandler.isCanceledTombstone("question", "q-dup", sessionKey = "ah:pc-1::hub-1", turnId = "turn-1"))
        assertFalse(AgentHubFcmPayloadHandler.isCanceledTombstone("question", "q-dup", sessionKey = "ah:pc-1::hub-1", turnId = "turn-2"))
        assertFalse(AgentHubFcmPayloadHandler.isCanceledTombstone("question", "q-dup", sessionKey = "ah:pc-1::hub-2", turnId = "turn-1"))

        val polledIds = mutableListOf<Int>()
        val workTurn1 = RemoteWork("pc-1", "hub-1", "turn-1", 1_000L, title = "Task A", state = "waiting_input", start = true, questionId = "q-dup")
        val workTurn2 = workTurn1.copy(turnId = "turn-2", startedAtMs = 2_000L)
        assertEquals(
            OsmatWorkOverlayManager.PolledApprovalResult.DEDUPED,
            OsmatWorkOverlayManager.handlePolledQuestion(
                ctx = ctx, work = workTurn1, questionId = "q-dup",
                shouldNotify = { true }, isForeground = { false }, playSound = { true },
                postNotification = { _, id, _, _, _ -> polledIds.add(id); true },
            ),
        )
        assertEquals(
            OsmatWorkOverlayManager.PolledApprovalResult.NOTIFIED,
            OsmatWorkOverlayManager.handlePolledQuestion(
                ctx = ctx, work = workTurn2, questionId = "q-dup",
                shouldNotify = { true }, isForeground = { false }, playSound = { true },
                postNotification = { _, id, _, _, _ -> polledIds.add(id); true },
            ),
        )
        assertEquals(listOf(AgentHubFcmPayloadHandler.questionNotificationId("q-dup", "ah:pc-1::hub-1", "turn-2")), polledIds)

        // Case 2: Unknown turnId (upstream turnless FCM card) OR same-session multiple distinct turns ->
        // must NOT blindly cancel or write a session-wide wildcard tombstone; routes to authoritative reconciliation.
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
        val entryATurnless = AgentHubFcmPayloadHandler.ActiveNotificationEntry(
            id = postA.notifId, tag = null, sessionId = "ah:pc-1::hub-1", isIntervention = true, questionId = "q-dup", turnId = null,
        )
        val canceledTurnless = mutableListOf<Int>()
        val turnlessBatches = mutableListOf<List<AgentHubFcmPayloadHandler.ActiveNotificationEntry>>()
        AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = mapOf("type" to "cancel_question", "question_id" to "q-dup"),
            onRemoteQuestionCancelled = { _, _, _ -> },
            cancelNotification = { _, id -> canceledTurnless.add(id); true },
            activeNotifications = { listOf(entryATurnless) },
            onAmbiguousQuestionCancel = { _, _, entries -> turnlessBatches.add(entries) },
        )
        assertFalse(postA.notifId in canceledTurnless)
        assertEquals(listOf(listOf(entryATurnless)), turnlessBatches)
        assertFalse(AgentHubFcmPayloadHandler.isCanceledTombstone("question", "q-dup", sessionKey = "ah:pc-1::hub-1", turnId = "turn-2"))

        val entryATurn2 = entryATurn1.copy(
            id = AgentHubFcmPayloadHandler.questionNotificationId("q-dup", "ah:pc-1::hub-1", "turn-2"),
            turnId = "turn-2",
        )
        val sameSessionMultiTurn = QuestionNotificationReconciler.resolveCancelTargets(
            questionId = "q-dup", sessionKey = null, turnId = "", activeEntries = listOf(entryATurn1, entryATurn2),
        )
        assertTrue(sameSessionMultiTurn.cancelIds.isEmpty())
        assertEquals(listOf(entryATurn1, entryATurn2), sameSessionMultiTurn.ambiguousEntries)

        val sameSessionSnapshot = """
            {
              "ok": true, "has_more": false,
              "runners": [{"runner_id": "pc-1", "online": true, "hello": {"host_generation": "gen-1",
                "pending_questions": [{"hub_session_id": "hub-1", "host_generation": "gen-1", "turn_id": "turn-2", "question_id": "q-dup"}]}}],
              "sessions": [{"runner_id": "pc-1", "online": true, "binding": {"hub_session_id": "hub-1", "execution_state": "waiting_input", "current_turn_id": "turn-2", "host_generation": "gen-1"}}]
            }
        """.trimIndent()
        assertEquals(
            listOf(entryATurn1),
            QuestionNotificationReconciler.resolveCanceledEntriesFromSnapshot("q-dup", listOf(entryATurn1, entryATurn2), sameSessionSnapshot),
        )

        // Case 3: Multi-session ambiguous cards (Session A + Session B) -> authoritative reconciliation retracts ONLY resolved Session A
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
        val entryB = AgentHubFcmPayloadHandler.ActiveNotificationEntry(
            id = postB.notifId, tag = null, sessionId = "ah:pc-1::hub-2", isIntervention = true, questionId = "q-dup", turnId = "turn-2",
        )
        val canceledAmbiguous = mutableListOf<Int>()
        val reconciledBatches = mutableListOf<List<AgentHubFcmPayloadHandler.ActiveNotificationEntry>>()
        AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = mapOf("type" to "cancel_question", "question_id" to "q-dup"),
            onRemoteQuestionCancelled = { _, _, _ -> },
            cancelNotification = { _, id -> canceledAmbiguous.add(id); true },
            activeNotifications = { listOf(entryATurnless, entryB) },
            onAmbiguousQuestionCancel = { _, _, entries -> reconciledBatches.add(entries) },
        )
        assertFalse(postA.notifId in canceledAmbiguous)
        assertFalse(postB.notifId in canceledAmbiguous)
        assertEquals(listOf(legacyId), canceledAmbiguous)
        assertEquals(listOf(listOf(entryATurnless, entryB)), reconciledBatches)
        assertFalse(AgentHubFcmPayloadHandler.isCanceledTombstone("question", "q-dup", sessionKey = "ah:pc-1::hub-2"))

        val sessionsPayload = """
            {
              "ok": true, "has_more": false,
              "runners": [{"runner_id": "pc-1", "online": true, "hello": {"host_generation": "gen-1",
                "pending_questions": [{"hub_session_id": "hub-2", "host_generation": "gen-1", "turn_id": "turn-2", "question_id": "q-dup"}]}}],
              "sessions": [
                {"runner_id": "pc-1", "online": true, "binding": {"hub_session_id": "hub-1", "execution_state": "running", "current_turn_id": "turn-1", "host_generation": "gen-1"}},
                {"runner_id": "pc-1", "online": true, "binding": {"hub_session_id": "hub-2", "execution_state": "waiting_input", "current_turn_id": "turn-2", "host_generation": "gen-1"}}
              ]
            }
        """.trimIndent()
        assertEquals(
            listOf(entryATurnless),
            QuestionNotificationReconciler.resolveCanceledEntriesFromSnapshot("q-dup", listOf(entryATurnless, entryB), sessionsPayload),
        )
        assertTrue(
            QuestionNotificationReconciler.resolveCanceledEntriesFromSnapshot("q-dup", listOf(entryATurnless, entryB), """{"ok":false}""").isEmpty(),
        )
    }

    private class TestQuestionActivity(private val prefs: SharedPreferences) : Activity() {
        override fun getApplicationContext() = this
        override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences = prefs
    }

    private class InMemoryQuestionPrefs : SharedPreferences {
        private val map = linkedMapOf<String, Any?>()
        override fun getAll(): MutableMap<String, *> = map
        override fun getString(key: String?, defValue: String?): String? = map[key] as? String ?: defValue
        override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? = defValues
        override fun getInt(key: String?, defValue: Int): Int = map[key] as? Int ?: defValue
        override fun getLong(key: String?, defValue: Long): Long = map[key] as? Long ?: defValue
        override fun getFloat(key: String?, defValue: Float): Float = map[key] as? Float ?: defValue
        override fun getBoolean(key: String?, defValue: Boolean): Boolean = map[key] as? Boolean ?: defValue
        override fun contains(key: String?): Boolean = map.containsKey(key)
        override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}
        override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}
        override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
            override fun putString(key: String?, value: String?) = apply { if (key != null) map[key] = value }
            override fun putStringSet(key: String?, values: MutableSet<String>?) = apply { if (key != null) map[key] = values }
            override fun putInt(key: String?, value: Int) = apply { if (key != null) map[key] = value }
            override fun putLong(key: String?, value: Long) = apply { if (key != null) map[key] = value }
            override fun putFloat(key: String?, value: Float) = apply { if (key != null) map[key] = value }
            override fun putBoolean(key: String?, value: Boolean) = apply { if (key != null) map[key] = value }
            override fun remove(key: String?) = apply { if (key != null) map.remove(key) }
            override fun clear() = apply { map.clear() }
            override fun commit(): Boolean = true
            override fun apply() {}
        }
    }
}
