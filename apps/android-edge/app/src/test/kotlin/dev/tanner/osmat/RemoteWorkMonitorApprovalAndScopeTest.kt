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
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.isActive
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Before
import org.junit.Test
import java.nio.file.Files
import javax.crypto.KeyGenerator
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Unit tests for polled remote approval alerts, cross-path FCM deduplication,
 * and SupervisorJob-backed polling scope reuse in [RemoteWorkMonitor].
 * Author: Tanner
 */
@OptIn(ExperimentalCoroutinesApi::class)
class RemoteWorkMonitorApprovalAndScopeTest {

    @Before
    fun resetState() {
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
        OsmatNotificationHelper.isForegroundVisible = false
        OsmatNotificationHelper.activeSessionKey = ""
    }

    @Test
    fun `onApproval fires once per unique approval id and resets on account switch and unbind`() {
        val emitted = mutableListOf<Pair<String, String>>()
        val monitor = RemoteWorkMonitor(
            onChange = {},
            onFinish = {},
            onApproval = { work, approval ->
                emitted.add(work.key to approval.id)
                true
            },
        )
        val task = RemoteWork("pc", "hub", "turn-1", 100L, title = "Build", state = "running", start = true)
        monitor.update(task)
        assertTrue(emitted.isEmpty())

        // Non-waiting state with approval must not emit
        monitor.update(task.copy(start = false, state = "running", approval = WorkApproval("ap-ignored")))
        assertTrue(emitted.isEmpty())

        // Waiting with blank approval id must not emit
        monitor.update(task.copy(start = false, state = "waiting", approval = WorkApproval("   ")))
        assertTrue(emitted.isEmpty())

        // First waiting approval emits once; repeated polls for the same approval id do not re-emit
        monitor.update(task.copy(start = false, state = "waiting", approval = WorkApproval("ap-1", tool = "bash", target = "npm test")), fromSnapshot = true)
        monitor.update(task.copy(start = false, state = "waiting", approval = WorkApproval("ap-1", tool = "bash", target = "npm test")), fromSnapshot = true)
        assertEquals(listOf("ah:pc::hub" to "ap-1"), emitted)

        // New distinct approval id emits once
        monitor.update(task.copy(start = false, state = "waiting", approval = WorkApproval("ap-2")), fromSnapshot = true)
        assertEquals(listOf("ah:pc::hub" to "ap-1", "ah:pc::hub" to "ap-2"), emitted)

        // resetForAccountSwitch clears dedup state so re-watching allows ap-1 again
        monitor.resetForAccountSwitch()
        monitor.update(task.copy(state = "waiting", approval = WorkApproval("ap-1")))
        assertEquals(listOf("ah:pc::hub" to "ap-1", "ah:pc::hub" to "ap-2", "ah:pc::hub" to "ap-1"), emitted)

        // bind(null) also clears dedup state
        monitor.bind(null)
        monitor.update(task.copy(state = "waiting", approval = WorkApproval("ap-1")))
        assertEquals(4, emitted.size)
    }

    @Test
    fun `handlePolledApproval respects permission, tombstone, FCM dedup, foreground sound-only, and deterministic notifId`() {
        val ctx = TestActivity(InMemoryPrefs())
        val work = RemoteWork("pc-1", "hub-7", "turn-1", 1_000L, title = "Deploy", state = "waiting", start = true)
        val approval = WorkApproval(id = "ap-99", tool = "bash", target = "npm run build", reason = "Run build")

        val posted = mutableListOf<Triple<Int, String, String?>>()
        var soundCalls = 0

        // 1. Disallowed by permission/setting -> RETRY and does NOT poison dedup cache
        assertEquals(
            OsmatWorkOverlayManager.PolledApprovalResult.RETRY,
            OsmatWorkOverlayManager.handlePolledApproval(
                ctx = ctx,
                work = work,
                approval = approval,
                shouldNotify = { false },
                isForeground = { false },
                playSound = { soundCalls++; true },
                postNotification = { _, id, title, _, sessionKey -> posted.add(Triple(id, title, sessionKey)); true },
            ),
        )
        assertTrue(posted.isEmpty())

        // 2. Delivery failure -> RETRY and rolls back dedup cache so next attempt succeeds
        assertEquals(
            OsmatWorkOverlayManager.PolledApprovalResult.RETRY,
            OsmatWorkOverlayManager.handlePolledApproval(
                ctx = ctx,
                work = work,
                approval = approval,
                shouldNotify = { true },
                isForeground = { false },
                playSound = { soundCalls++; true },
                postNotification = { _, _, _, _, _ -> false },
            ),
        )
        assertTrue(posted.isEmpty())

        // 3. Allowed in background -> posts once with deterministic approvalNotificationId and sessionKey
        assertEquals(
            OsmatWorkOverlayManager.PolledApprovalResult.NOTIFIED,
            OsmatWorkOverlayManager.handlePolledApproval(
                ctx = ctx,
                work = work,
                approval = approval,
                shouldNotify = { true },
                isForeground = { false },
                playSound = { soundCalls++; true },
                postNotification = { _, id, title, _, sessionKey -> posted.add(Triple(id, title, sessionKey)); true },
            ),
        )
        assertEquals(
            listOf(
                Triple<Int, String, String?>(
                    AgentHubFcmPayloadHandler.approvalNotificationId("ap-99", work.key, work.turnId),
                    "Deploy",
                    "ah:pc-1::hub-7",
                ),
            ),
            posted,
        )

        // 4. Repeated poll or subsequent FCM for same approval.id is deduplicated (DEDUPED)
        assertEquals(
            OsmatWorkOverlayManager.PolledApprovalResult.DEDUPED,
            OsmatWorkOverlayManager.handlePolledApproval(
                ctx = ctx,
                work = work,
                approval = approval,
                shouldNotify = { true },
                isForeground = { false },
                playSound = { soundCalls++; true },
                postNotification = { _, id, title, _, sessionKey -> posted.add(Triple(id, title, sessionKey)); true },
            ),
        )
        assertTrue(AgentHubFcmPayloadHandler.duplicateApproval("ap-99", sessionKey = work.key, turnId = work.turnId))
        assertEquals(1, posted.size)

        // 5. Cancel tombstone blocks stale polled approval (DEDUPED)
        AgentHubFcmPayloadHandler.recordCancelTombstone("approval", "ap-cancelled")
        assertEquals(
            OsmatWorkOverlayManager.PolledApprovalResult.DEDUPED,
            OsmatWorkOverlayManager.handlePolledApproval(
                ctx = ctx,
                work = work,
                approval = approval.copy(id = "ap-cancelled"),
                shouldNotify = { true },
                isForeground = { false },
                playSound = { soundCalls++; true },
                postNotification = { _, id, title, _, sessionKey -> posted.add(Triple(id, title, sessionKey)); true },
            ),
        )
        assertEquals(1, posted.size)

        // 6. Same session in foreground plays sound only without posting notification
        assertEquals(
            OsmatWorkOverlayManager.PolledApprovalResult.NOTIFIED,
            OsmatWorkOverlayManager.handlePolledApproval(
                ctx = ctx,
                work = work,
                approval = approval.copy(id = "ap-fg"),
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
    fun `silent foreground approval settles without retry loop or duplicate banner on background switch`() {
        val ctx = TestActivity(InMemoryPrefs())
        var inForeground = true
        var retryCount = 0
        var soundAttempts = 0
        var bannerCount = 0
        val monitor = RemoteWorkMonitor(
            onChange = {},
            onFinish = {},
            onApproval = { work, approval ->
                val result = OsmatWorkOverlayManager.handlePolledApproval(
                    ctx = ctx,
                    work = work,
                    approval = approval,
                    shouldNotify = { true },
                    isForeground = { inForeground && it == work.key },
                    playSound = { soundAttempts++; false },
                    postNotification = { _, _, _, _, _ -> bannerCount++; true },
                )
                if (result == OsmatWorkOverlayManager.PolledApprovalResult.RETRY) retryCount++
                result != OsmatWorkOverlayManager.PolledApprovalResult.RETRY
            },
        )

        val running = RemoteWork("pc-1", "hub-1", "t-1", 100L, title = "Build", state = "running", start = true)
        monitor.update(running)
        val waitingSnapshot = """{"runners":[{"runner_id":"pc-1","hello":{"pending_approvals":[
          {"hub_session_id":"hub-1","turn_id":"t-1","host_generation":"g1","approval_id":"ap-fg-bg",
           "tool_name":"bash","command_preview":"npm test"}]}}],
          "sessions":[{"runner_id":"pc-1","binding":{"hub_session_id":"hub-1","current_turn_id":"t-1",
          "host_generation":"g1","execution_state":"awaiting_permission"}}]}"""

        repeat(5) {
            val current = monitor.visibleWork().single()
            val req = mapOf(current.key to current)
            monitor.applyPollUpdates(req, RemoteWorkMonitor.reconcile(req, waitingSnapshot))
        }
        inForeground = false
        val afterBg = monitor.visibleWork().single()
        val reqBg = mapOf(afterBg.key to afterBg)
        monitor.applyPollUpdates(reqBg, RemoteWorkMonitor.reconcile(reqBg, waitingSnapshot))

        val metrics = "retryCount=$retryCount soundAttempts=$soundAttempts bannerCount=$bannerCount"
        assertEquals(0, retryCount, metrics)
        assertEquals(1, soundAttempts, metrics)
        assertEquals(0, bannerCount, metrics)
        assertTrue(AgentHubFcmPayloadHandler.duplicateApproval("ap-fg-bg", sessionKey = "ah:pc-1::hub-1", turnId = "t-1"), metrics)

        val directWork = RemoteWork("pc-1", "hub-7", "turn-1", 100L, title = "Build", state = "waiting")
        val directApproval = WorkApproval("ap-fg-silent", "exec_shell", "npm test", "")
        var directSounds = 0
        var directBanners = 0
        assertEquals(
            OsmatWorkOverlayManager.PolledApprovalResult.NOTIFIED,
            OsmatWorkOverlayManager.handlePolledApproval(
                ctx = ctx,
                work = directWork,
                approval = directApproval,
                shouldNotify = { true },
                isForeground = { it == directWork.key },
                playSound = { directSounds++; false },
                postNotification = { _, _, _, _, _ -> directBanners++; true },
            ),
        )
        assertEquals(1, directSounds)
        assertEquals(0, directBanners)
        assertTrue(AgentHubFcmPayloadHandler.duplicateApproval("ap-fg-silent", sessionKey = directWork.key, turnId = directWork.turnId))
    }

    @Test
    fun `waiting approval retries across polls after notifications re-enabled or delivery fails`() {
        val ctx = TestActivity(InMemoryPrefs())
        var notificationsEnabled = false
        var deliverySucceeds = false
        var callbackAttempts = 0
        val delivered = mutableListOf<String>()

        val monitor = RemoteWorkMonitor(
            onChange = {},
            onFinish = {},
            onApproval = { work, approval ->
                callbackAttempts++
                val result = OsmatWorkOverlayManager.handlePolledApproval(
                    ctx = ctx,
                    work = work,
                    approval = approval,
                    shouldNotify = { notificationsEnabled },
                    isForeground = { false },
                    postNotification = { _, _, _, _, _ ->
                        if (deliverySucceeds) {
                            delivered.add(approval.id)
                            true
                        } else {
                            false
                        }
                    },
                )
                result != OsmatWorkOverlayManager.PolledApprovalResult.RETRY
            },
        )

        val running = RemoteWork("pc-1", "hub-1", "t-1", 100L, title = "Build", state = "running", start = true)
        monitor.update(running)

        val waitingSnapshot = """{"runners":[{"runner_id":"pc-1","hello":{"pending_approvals":[
          {"hub_session_id":"hub-1","turn_id":"t-1","host_generation":"g1","approval_id":"ap-retry",
           "tool_name":"bash","command_preview":"npm test"}]}}],
          "sessions":[{"runner_id":"pc-1","binding":{"hub_session_id":"hub-1","current_turn_id":"t-1",
          "host_generation":"g1","execution_state":"awaiting_permission"}}]}"""

        // Poll 1: approval arrives while notifications are disabled -> not delivered, NOT marked as notified
        val req1 = mapOf(running.key to running)
        monitor.applyPollUpdates(req1, RemoteWorkMonitor.reconcile(req1, waitingSnapshot))
        assertEquals(1, callbackAttempts)
        assertTrue(delivered.isEmpty())

        // Poll 2: notifications re-enabled while approval still waiting (unchanged snapshot -> empty reconcile diff),
        // but delivery fails -> rolls back dedup key and still NOT marked as notified
        notificationsEnabled = true
        val currentWaiting = monitor.visibleWork().single()
        val req2 = mapOf(currentWaiting.key to currentWaiting)
        val updates2 = RemoteWorkMonitor.reconcile(req2, waitingSnapshot)
        assertTrue(updates2.isEmpty(), "Unchanged waiting snapshot produces no reconcile diff")
        monitor.applyPollUpdates(req2, updates2)
        assertEquals(2, callbackAttempts)
        assertTrue(delivered.isEmpty())

        // Poll 3: delivery now succeeds on unchanged waiting snapshot -> alerts once and marks notified
        deliverySucceeds = true
        monitor.applyPollUpdates(req2, RemoteWorkMonitor.reconcile(req2, waitingSnapshot))
        assertEquals(3, callbackAttempts)
        assertEquals(listOf("ap-retry"), delivered)

        // Poll 4: already marked notified -> callback is not invoked again
        monitor.applyPollUpdates(req2, RemoteWorkMonitor.reconcile(req2, waitingSnapshot))
        assertEquals(3, callbackAttempts)
        assertEquals(listOf("ap-retry"), delivered)
    }

    @Test
    fun `FCM and polling together alert exactly once regardless of arrival order`() {
        val ctx = TestActivity(InMemoryPrefs())
        OsmatNotificationHelper.setTaskAlerts(ctx, enabled = true, replies = true, approvals = true)

        // Case 1: FCM delivers first, then polling observes the same approval -> total alerts = 1
        var case1TotalAlerts = 0
        var case1PollCallbacks = 0
        assertTrue(
            AgentHubFcmPayloadHandler.handleIncoming(
                context = ctx,
                data = mapOf(
                    "type" to "approval",
                    "event_id" to "evt-fcm-first",
                    "runner_id" to "pc-1",
                    "hub_session_id" to "hub-1",
                    "approval_id" to "ap-fcm-first",
                    "body" to "npm test",
                ),
                deliverNotification = { _, _, _, _, _, _, _ ->
                    case1TotalAlerts++
                    true
                },
            ),
        )
        val monitor1 = RemoteWorkMonitor(
            onChange = {},
            onFinish = {},
            onApproval = { work, approval ->
                case1PollCallbacks++
                OsmatWorkOverlayManager.handlePolledApproval(
                    ctx = ctx,
                    work = work,
                    approval = approval,
                    shouldNotify = { true },
                    isForeground = { false },
                    postNotification = { _, _, _, _, _ ->
                        case1TotalAlerts++
                        true
                    },
                ) != OsmatWorkOverlayManager.PolledApprovalResult.RETRY
            },
        )
        val work1 = RemoteWork("pc-1", "hub-1", "t-1", 100L, state = "waiting", start = true, approval = WorkApproval("ap-fcm-first"))
        monitor1.update(work1)
        // Second poll after DEDUPED must not invoke onApproval again
        monitor1.applyPollUpdates(mapOf(work1.key to work1), emptyList())
        assertEquals(1, case1TotalAlerts)
        assertEquals(1, case1PollCallbacks)

        // Case 2: Polling delivers first, then FCM arrives for the same approval -> total alerts = 1
        var case2TotalAlerts = 0
        val monitor2 = RemoteWorkMonitor(
            onChange = {},
            onFinish = {},
            onApproval = { work, approval ->
                OsmatWorkOverlayManager.handlePolledApproval(
                    ctx = ctx,
                    work = work,
                    approval = approval,
                    shouldNotify = { true },
                    isForeground = { false },
                    postNotification = { _, _, _, _, _ ->
                        case2TotalAlerts++
                        true
                    },
                ) != OsmatWorkOverlayManager.PolledApprovalResult.RETRY
            },
        )
        monitor2.update(RemoteWork("pc-1", "hub-2", "t-2", 200L, state = "waiting", start = true, approval = WorkApproval("ap-poll-first")))
        assertFalse(
            AgentHubFcmPayloadHandler.handleIncoming(
                context = ctx,
                data = mapOf(
                    "type" to "approval",
                    "event_id" to "evt-poll-first",
                    "runner_id" to "pc-1",
                    "hub_session_id" to "hub-2",
                    "approval_id" to "ap-poll-first",
                    "body" to "npm test",
                ),
                deliverNotification = { _, _, _, _, _, _, _ ->
                    case2TotalAlerts++
                    true
                },
            ),
        )
        assertEquals(1, case2TotalAlerts)

        // Case 3: FCM delivery fails -> polling falls back and alerts once
        var case3TotalAlerts = 0
        assertFalse(
            AgentHubFcmPayloadHandler.handleIncoming(
                context = ctx,
                data = mapOf(
                    "type" to "approval",
                    "event_id" to "evt-fcm-fail",
                    "runner_id" to "pc-1",
                    "hub_session_id" to "hub-3",
                    "approval_id" to "ap-fcm-fail",
                    "body" to "npm test",
                ),
                deliverNotification = { _, _, _, _, _, _, _ -> false },
            ),
        )
        val monitor3 = RemoteWorkMonitor(
            onChange = {},
            onFinish = {},
            onApproval = { work, approval ->
                OsmatWorkOverlayManager.handlePolledApproval(
                    ctx = ctx,
                    work = work,
                    approval = approval,
                    shouldNotify = { true },
                    isForeground = { false },
                    postNotification = { _, _, _, _, _ ->
                        case3TotalAlerts++
                        true
                    },
                ) != OsmatWorkOverlayManager.PolledApprovalResult.RETRY
            },
        )
        monitor3.update(RemoteWork("pc-1", "hub-3", "t-3", 300L, state = "waiting", start = true, approval = WorkApproval("ap-fcm-fail")))
        assertEquals(1, case3TotalAlerts)
    }

    @Test
    fun `sync reuses SupervisorJob scope across stop, unbind, account switch, and uncaught poll exceptions`() = runTest {
        val tempDir = Files.createTempDirectory("osmat-monitor-scope").toFile()
        try {
            val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
            val gateway = AgentHubGatewayClient(SecureConfigStore(key, storageDir = tempDir))
            val dispatcher = StandardTestDispatcher(testScheduler)
            val unhandled = mutableListOf<Throwable>()
            val scope = RemoteWorkMonitor.defaultScope(dispatcher) { unhandled.add(it) }
            val emittedApprovals = mutableListOf<String>()
            var pollAttempt = 0

            val monitor = RemoteWorkMonitor(
                onChange = {},
                onFinish = {},
                onApproval = { _, approval ->
                    emittedApprovals.add(approval.id)
                    true
                },
                scope = scope,
                ioDispatcher = dispatcher,
                pollGateway = { _, requested ->
                    pollAttempt++
                    when (pollAttempt) {
                        1 -> {
                            val snapshot = """{"runners":[{"runner_id":"pc","hello":{"pending_approvals":[
                              {"hub_session_id":"hub","turn_id":"t1","host_generation":"g1","approval_id":"ap-poll-1",
                               "tool_name":"bash","command_preview":"npm test"}]}}],
                              "sessions":[{"runner_id":"pc","binding":{"hub_session_id":"hub","current_turn_id":"t1",
                              "host_generation":"g1","execution_state":"awaiting_permission"}}]}"""
                            RemoteWorkMonitor.GatewayPollResult(200, RemoteWorkMonitor.reconcile(requested, snapshot))
                        }
                        2 -> throw IllegalStateException("transient poll failure")
                        else -> {
                            val snapshot = """{"runners":[{"runner_id":"pc","hello":{"pending_approvals":[
                              {"hub_session_id":"hub","turn_id":"t1","host_generation":"g1","approval_id":"ap-poll-2",
                               "tool_name":"bash","command_preview":"npm run build"}]}}],
                              "sessions":[{"runner_id":"pc","binding":{"hub_session_id":"hub","current_turn_id":"t1",
                              "host_generation":"g1","execution_state":"awaiting_permission"}}]}"""
                            RemoteWorkMonitor.GatewayPollResult(200, RemoteWorkMonitor.reconcile(requested, snapshot))
                        }
                    }
                },
            )

            val work = RemoteWork("pc", "hub", "t1", 100L, state = "running", start = true)
            monitor.bind(gateway)
            monitor.setBackground(true)
            monitor.update(work)
            runCurrent()

            // Cycle 1: polled waiting approval triggers onApproval once
            assertEquals(listOf("ap-poll-1"), emittedApprovals)
            assertTrue(scope.isActive)

            // Stop transition (foreground) cancels child checkJob without cancelling SupervisorJob
            monitor.setBackground(false)
            assertTrue(scope.isActive)

            // Cycle 2: resume background polling -> throws uncaught exception -> handled by CoroutineExceptionHandler
            monitor.setBackground(true)
            runCurrent()
            assertEquals(1, unhandled.size)
            assertEquals("transient poll failure", unhandled.single().message)
            assertTrue(scope.isActive, "SupervisorJob must remain active after child coroutine failure")

            // Cycle 3: bind(null) and resetForAccountSwitch cancel child job without cancelling SupervisorJob
            monitor.bind(null)
            monitor.resetForAccountSwitch()
            assertTrue(scope.isActive)

            // Rebind and start a new polling cycle on the exact same scope -> succeeds
            monitor.bind(gateway)
            monitor.setBackground(true)
            monitor.update(work)
            runCurrent()
            assertEquals(listOf("ap-poll-1", "ap-poll-2"), emittedApprovals)
            assertTrue(scope.isActive)

            // Advancing time triggers another poll without duplicating ap-poll-2
            advanceTimeBy(RemoteWorkMonitor.STATUS_CHECK_MS + 100L)
            runCurrent()
            assertEquals(listOf("ap-poll-1", "ap-poll-2"), emittedApprovals)

            // Cleanly stop child job before test exits
            monitor.bind(null)
            assertTrue(scope.isActive)
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun `settled Codex release maps to stopped, clears watching, retracts interventions, stops polling, and suppresses onFinish`() = runTest {
        val tempDir = Files.createTempDirectory("osmat-monitor-release").toFile()
        try {
            val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
            val gateway = AgentHubGatewayClient(SecureConfigStore(key, storageDir = tempDir))
            val dispatcher = StandardTestDispatcher(testScheduler)
            val scope = RemoteWorkMonitor.defaultScope(dispatcher)
            val published = mutableListOf<RemoteWork?>()
            val finished = mutableListOf<RemoteWork>()
            val retracted = mutableListOf<Int>()
            var pollCalls = 0

            val releasingSnapshot = """{"ok":true,"sessions":[{"runner_id":"pc-1","online":true,"binding":{
                "hub_session_id":"hub-1","current_turn_id":null,"control_connected":false,
                "execution_state":"releasing_control"}}]}"""
            val settledSnapshot = """{"ok":true,"sessions":[{"runner_id":"pc-1","online":true,"binding":{
                "hub_session_id":"hub-1","current_turn_id":null,"control_connected":false,
                "execution_state":"unknown"}}]}"""

            val monitor = RemoteWorkMonitor(
                onChange = { published.add(it) },
                onFinish = { finished.add(it) },
                onRetractNotification = { retracted.add(it) },
                scope = scope,
                ioDispatcher = dispatcher,
                pollGateway = { _, requested ->
                    pollCalls++
                    val payload = if (pollCalls == 1) releasingSnapshot else settledSnapshot
                    RemoteWorkMonitor.GatewayPollResult(200, RemoteWorkMonitor.reconcile(requested, payload))
                },
            )

            val controlled = RemoteWork(
                runnerId = "pc-1",
                hubSessionId = "hub-1",
                turnId = "turn-1",
                startedAtMs = 1_000L,
                title = "Codex Release",
                state = "waiting",
                start = true,
                approval = WorkApproval(id = "ap-release-1", tool = "bash", target = "npm test"),
                notifyOnFinish = true,
            )
            monitor.bind(gateway)
            monitor.setBackground(true)
            monitor.update(controlled)
            runCurrent()

            // Poll 1: releasing_control maps directly to stopped -> clears watching, retracts approval, suppresses onFinish, stops polling
            assertEquals(1, pollCalls)
            assertTrue(monitor.visibleWork().isEmpty())
            assertFalse(monitor.isWatching(controlled.overlayId))
            assertEquals(null, published.last())
            assertTrue(published.none { it?.state == "releasing_control" })
            assertTrue(finished.isEmpty())
            assertTrue(AgentHubFcmPayloadHandler.approvalNotificationId("ap-release-1", controlled.key, controlled.turnId) in retracted)

            // No further polls occur after watching becomes empty
            advanceTimeBy(RemoteWorkMonitor.MAX_RETRY_MS * 2)
            runCurrent()
            assertEquals(1, pollCalls)

            // Settled unknown release snapshot also maps to stopped
            assertEquals(
                "stopped",
                RemoteWorkMonitor.reconcile(mapOf(controlled.key to controlled), settledSnapshot).single().state,
            )

            // Explicit desktop_active=false on settled release also maps to stopped (never idle/onFinish)
            val explicitFalseSnapshot = """{"ok":true,"sessions":[{"runner_id":"pc-1","online":true,"desktop_active":false,"binding":{
                "hub_session_id":"hub-1","current_turn_id":null,"control_connected":false,
                "execution_state":"unknown"}}]}"""
            assertEquals(
                "stopped",
                RemoteWorkMonitor.reconcile(mapOf(controlled.key to controlled), explicitFalseSnapshot).single().state,
            )

            // desktop_active=true continues preview tracking as running (not cleared)
            val desktopActiveSnapshot = """{"ok":true,"sessions":[{"runner_id":"pc-1","online":true,"desktop_active":true,"binding":{
                "hub_session_id":"hub-1","current_turn_id":null,"control_connected":false,
                "execution_state":"unknown"}}]}"""
            assertEquals(
                "running",
                RemoteWorkMonitor.reconcile(mapOf(controlled.key to controlled), desktopActiveSnapshot).single().state,
            )

            // setNetworkAvailable(false) preserves watched work locally as network_lost without clearing
            val running = RemoteWork("pc-1", "hub-2", "turn-2", 2_000L, state = "running", start = true)
            monitor.update(running)
            monitor.setNetworkAvailable(false)
            assertTrue(monitor.isWatching(running.overlayId))
            assertEquals("network_lost", monitor.visibleWork().single().state)
            assertTrue(finished.isEmpty())

            monitor.bind(null)
        } finally {
            tempDir.deleteRecursively()
        }
    }

    private class TestActivity(private val prefs: SharedPreferences) : Activity() {
        override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences = prefs
    }

    private class InMemoryPrefs : SharedPreferences {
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
            override fun putStringSet(key: String?, values: MutableSet<String>?) = apply { if (key != null) pending[key] = values?.toSet() }
            override fun putInt(key: String?, value: Int) = apply { if (key != null) pending[key] = value }
            override fun putLong(key: String?, value: Long) = apply { if (key != null) pending[key] = value }
            override fun putFloat(key: String?, value: Float) = apply { if (key != null) pending[key] = value }
            override fun putBoolean(key: String?, value: Boolean) = apply { if (key != null) pending[key] = value }
            override fun remove(key: String?) = apply { if (key != null) pending[key] = null }
            override fun clear() = apply { clearAll = true }
            override fun commit(): Boolean { apply(); return true }
            override fun apply() {
                if (clearAll) data.clear()
                pending.forEach { (k, v) -> if (v == null) data.remove(k) else data[k] = v }
            }
        }
    }
}
