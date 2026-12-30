package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.keepalive.RemoteQuestionIdentity
import dev.tanner.osmat.keepalive.RemoteWork
import dev.tanner.osmat.keepalive.RemoteWorkMonitor
import dev.tanner.osmat.push.AgentHubFcmPayloadHandler
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class RemoteQuestionMonitorParityTest {
    @get:Rule
    val tempFolder = TemporaryFolder()

    private fun testGatewayClient(): AgentHubGatewayClient =
        AgentHubGatewayClient(SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = tempFolder.newFolder()))

    @Test
    fun `RemoteQuestionIdentity resolve selects primary candidate deterministically and rejects ambiguous blank turns`() {
        val singleTurnHello = Json.parseToJsonElement(
            """{"pending_questions":[
                {"hub_session_id":"hub-q","turn_id":"turn-same","host_generation":"g1","question_id":"q-1"},
                {"hub_session_id":"hub-q","turn_id":"turn-same","host_generation":"g1","question_id":"q-2"}
            ]}""",
        ) as JsonObject

        // Blank turn with multiple questions sharing one non-blank turn_id selects first and preserves turn_id
        assertEquals(
            RemoteQuestionIdentity(questionId = "q-1", turnId = "turn-same"),
            RemoteQuestionIdentity.resolve(singleTurnHello, "hub-q", "", "g1"),
        )
        // Explicit turn selects first matching candidate while respecting session & generation
        assertEquals(
            RemoteQuestionIdentity(questionId = "q-1", turnId = "turn-same"),
            RemoteQuestionIdentity.resolve(singleTurnHello, "hub-q", "turn-same", "g1"),
        )
        assertNull(RemoteQuestionIdentity.resolve(singleTurnHello, "hub-q", "turn-other", "g1"))
        assertNull(RemoteQuestionIdentity.resolve(singleTurnHello, "hub-q", "turn-same", "g2"))
        assertNull(RemoteQuestionIdentity.resolve(singleTurnHello, "hub-other", "turn-same", "g1"))
        assertNull(RemoteQuestionIdentity.resolve(singleTurnHello, "", "turn-same", "g1"))
        assertNull(RemoteQuestionIdentity.resolve(singleTurnHello, "hub-q", "turn-same", ""))

        // Single candidate on blank turn preserves turn_id
        val singleHello = Json.parseToJsonElement(
            """{"pending_questions":[
                {"hub_session_id":"hub-q","turn_id":"turn-recovered","host_generation":"g1","question_id":"q-only"}
            ]}""",
        ) as JsonObject
        assertEquals(
            RemoteQuestionIdentity(questionId = "q-only", turnId = "turn-recovered"),
            RemoteQuestionIdentity.resolve(singleHello, "hub-q", "", "g1"),
        )

        // Blank turn with different turn_ids is ambiguous and returns null
        val diffTurnHello = Json.parseToJsonElement(
            """{"pending_questions":[
                {"hub_session_id":"hub-q","turn_id":"t1","host_generation":"g1","question_id":"q-1"},
                {"hub_session_id":"hub-q","turn_id":"t2","host_generation":"g1","question_id":"q-2"}
            ]}""",
        ) as JsonObject
        assertNull(RemoteQuestionIdentity.resolve(diffTurnHello, "hub-q", "", "g1"))

        // Blank turn with any blank turn_id across multiple candidates returns null
        val mixedBlankHello = Json.parseToJsonElement(
            """{"pending_questions":[
                {"hub_session_id":"hub-q","turn_id":"t1","host_generation":"g1","question_id":"q-1"},
                {"hub_session_id":"hub-q","turn_id":"","host_generation":"g1","question_id":"q-2"}
            ]}""",
        ) as JsonObject
        assertNull(RemoteQuestionIdentity.resolve(mixedBlankHello, "hub-q", "", "g1"))

        val allBlankHello = Json.parseToJsonElement(
            """{"pending_questions":[
                {"hub_session_id":"hub-q","turn_id":"","host_generation":"g1","question_id":"q-1"},
                {"hub_session_id":"hub-q","turn_id":"","host_generation":"g1","question_id":"q-2"}
            ]}""",
        ) as JsonObject
        assertNull(RemoteQuestionIdentity.resolve(allBlankHello, "hub-q", "", "g1"))
    }

    @Test
    fun `reconcile preserves turnId on desktop-observed blank current_turn_id for scoped question dedup and retraction`() {
        val work = RemoteWork("pc-1", "hub-desk", "", 1_000L, state = "running", start = true)
        val snapshot = """{"runners":[{"runner_id":"pc-1","hello":{"discovery":{"candidates":[]}}}],
            "sessions":[{"runner_id":"pc-1","binding":{"hub_session_id":"hub-desk","current_turn_id":"",
            "host_generation":"g1","execution_state":"awaiting_input"}}]}"""
        var helloFetches = 0
        val fullHello = """{"hello":{"host_generation":"g1","pending_questions":[
            {"hub_session_id":"hub-desk","turn_id":"turn-desk-1","host_generation":"g1","question_id":"q-1"},
            {"hub_session_id":"hub-desk","turn_id":"turn-desk-1","host_generation":"g1","question_id":"q-2"}
        ]}}"""

        val updates = RemoteWorkMonitor.reconcile(mapOf(work.key to work), snapshot) {
            helloFetches++
            fullHello
        }
        assertEquals(1, helloFetches)
        val updated = updates.single()
        assertEquals("waiting_input", updated.state)
        assertEquals("q-1", updated.questionId)
        assertEquals("turn-desk-1", updated.turnId)

        // Feed reconciled update into monitor and verify scoped dedup + turn-scoped retraction
        val notified = mutableListOf<Pair<String, String>>()
        val retracted = mutableListOf<Int>()
        val monitor = RemoteWorkMonitor(
            onChange = {},
            onFinish = {},
            onQuestion = { w, qId ->
                notified.add(w.turnId to qId)
                true
            },
            onRetractNotification = { retracted.add(it) },
        )
        monitor.update(work)
        monitor.update(updated, fromSnapshot = true)
        assertEquals(listOf("turn-desk-1" to "q-1"), notified)

        monitor.cancelQuestionFromPush("q-1", work.key, "turn-desk-1")
        assertEquals(
            listOf(AgentHubFcmPayloadHandler.questionNotificationId("q-1", work.key, "turn-desk-1")),
            retracted,
        )
    }

    @Test
    fun `cancelQuestionFromPush in foreground triggers authoritative refresh and surfaces follow-up question`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        var pollCount = 0
        var nextSnapshot = """{"runners":[{"runner_id":"pc-1","hello":{"host_generation":"g1","pending_questions":[
            {"hub_session_id":"hub-q","turn_id":"turn-1","host_generation":"g1","question_id":"q-2"}
        ]}}],"sessions":[{"runner_id":"pc-1","binding":{"hub_session_id":"hub-q","current_turn_id":"turn-1",
            "host_generation":"g1","execution_state":"awaiting_input"}}]}"""
        val emitted = mutableListOf<String>()
        val retracted = mutableListOf<Int>()
        val monitor = RemoteWorkMonitor(
            onChange = {},
            onFinish = {},
            onQuestion = { _, qId ->
                emitted.add(qId)
                true
            },
            onRetractNotification = { retracted.add(it) },
            scope = this,
            ioDispatcher = dispatcher,
            pollGateway = { _, requested ->
                pollCount++
                RemoteWorkMonitor.GatewayPollResult(200, RemoteWorkMonitor.reconcile(requested, nextSnapshot))
            },
        )
        monitor.bind(testGatewayClient())
        val work = RemoteWork("pc-1", "hub-q", "turn-1", 1_000L, state = "waiting_input", start = true, questionId = "q-1")
        monitor.update(work)
        assertEquals(listOf("q-1"), emitted)

        // Runner-scoped cancel clears q-1, retracts notification, and refreshes to surface q-2
        monitor.cancelQuestionFromPush("q-1", "ah:pc-1::hub-q", "turn-1")
        assertEquals("running", monitor.visibleWork().single().state)
        assertEquals("", monitor.visibleWork().single().questionId)
        assertEquals(listOf(AgentHubFcmPayloadHandler.questionNotificationId("q-1", work.key, "turn-1")), retracted)
        runCurrent()
        assertEquals(1, pollCount)
        assertEquals("waiting_input", monitor.visibleWork().single().state)
        assertEquals("q-2", monitor.visibleWork().single().questionId)
        assertEquals(listOf("q-1", "q-2"), emitted)

        // Runnerless cancel clears q-2 and triggers authoritative refresh to surface q-3
        nextSnapshot = """{"runners":[{"runner_id":"pc-1","hello":{"host_generation":"g1","pending_questions":[
            {"hub_session_id":"hub-q","turn_id":"turn-1","host_generation":"g1","question_id":"q-3"}
        ]}}],"sessions":[{"runner_id":"pc-1","binding":{"hub_session_id":"hub-q","current_turn_id":"turn-1",
            "host_generation":"g1","execution_state":"awaiting_input"}}]}"""
        monitor.cancelQuestionFromPush("q-2", "ah::hub-q", "turn-1")
        assertEquals("running", monitor.visibleWork().single().state)
        runCurrent()
        assertEquals(2, pollCount)
        assertEquals("waiting_input", monitor.visibleWork().single().state)
        assertEquals("q-3", monitor.visibleWork().single().questionId)
        assertEquals(listOf("q-1", "q-2", "q-3"), emitted)
        monitor.bind(null)
    }

    @Test
    fun `cancelQuestionFromPush in background resets backoff and immediately polls to surface follow-up question`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        var pollCount = 0
        var nextSnapshot = """{"runners":[{"runner_id":"pc-1","hello":{"host_generation":"g1","pending_questions":[
            {"hub_session_id":"hub-bg","turn_id":"turn-bg","host_generation":"g1","question_id":"q-1"},
            {"hub_session_id":"hub-bg","turn_id":"turn-bg","host_generation":"g1","question_id":"q-2"}
        ]}}],"sessions":[{"runner_id":"pc-1","binding":{"hub_session_id":"hub-bg","current_turn_id":"turn-bg",
            "host_generation":"g1","execution_state":"awaiting_input"}}]}"""
        val emitted = mutableListOf<String>()
        val monitor = RemoteWorkMonitor(
            onChange = {},
            onFinish = {},
            isFcmActive = { true },
            onQuestion = { _, qId ->
                emitted.add(qId)
                true
            },
            scope = this,
            ioDispatcher = dispatcher,
            pollGateway = { _, requested ->
                pollCount++
                RemoteWorkMonitor.GatewayPollResult(200, RemoteWorkMonitor.reconcile(requested, nextSnapshot))
            },
        )
        monitor.bind(testGatewayClient())
        val work = RemoteWork("pc-1", "hub-bg", "turn-bg", 1_000L, state = "waiting_input", start = true, questionId = "q-1")
        monitor.update(work)
        monitor.setBackground(true)

        // Initial background poll completes and enters backoff sleep (15s)
        runCurrent()
        assertEquals(1, pollCount)
        assertTrue(monitor.currentPollIntervalMs() >= RemoteWorkMonitor.BACKOFF_INITIAL_MS)

        // Now q-1 is answered on desktop while q-2 remains queued; push cancels q-1 in background
        nextSnapshot = """{"runners":[{"runner_id":"pc-1","hello":{"host_generation":"g1","pending_questions":[
            {"hub_session_id":"hub-bg","turn_id":"turn-bg","host_generation":"g1","question_id":"q-2"}
        ]}}],"sessions":[{"runner_id":"pc-1","binding":{"hub_session_id":"hub-bg","current_turn_id":"turn-bg",
            "host_generation":"g1","execution_state":"awaiting_input"}}]}"""
        monitor.cancelQuestionFromPush("q-1", "ah:pc-1::hub-bg", "turn-bg")
        runCurrent()

        // Must poll immediately without waiting for backoff delay, surfacing q-2
        assertEquals(2, pollCount)
        assertEquals("waiting_input", monitor.visibleWork().single().state)
        assertEquals("q-2", monitor.visibleWork().single().questionId)
        assertEquals(listOf("q-1", "q-2"), emitted)
        monitor.bind(null)
    }
}
