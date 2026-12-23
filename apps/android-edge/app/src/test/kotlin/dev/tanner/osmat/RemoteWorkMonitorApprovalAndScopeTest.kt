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
            onApproval = { work, approval -> emitted.add(work.key to approval.id) },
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

        // 1. Disallowed by permission/setting -> skipped and does NOT poison dedup cache
        assertFalse(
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

        // 2. Allowed in background -> posts once with deterministic approvalNotificationId and sessionKey
        assertTrue(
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
            listOf(Triple<Int, String, String?>(AgentHubFcmPayloadHandler.approvalNotificationId("ap-99"), "Deploy", "ah:pc-1::hub-7")),
            posted,
        )

        // 3. Repeated poll or subsequent FCM for same approval.id is deduplicated
        assertFalse(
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
        assertTrue(AgentHubFcmPayloadHandler.duplicateApproval("ap-99"))
        assertEquals(1, posted.size)

        // 4. Cancel tombstone blocks stale polled approval
        AgentHubFcmPayloadHandler.recordCancelTombstone("approval", "ap-cancelled")
        assertFalse(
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

        // 5. Same session in foreground plays sound only without posting notification
        assertTrue(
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
                onApproval = { _, approval -> emittedApprovals.add(approval.id) },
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
                            200 to RemoteWorkMonitor.reconcile(requested, snapshot)
                        }
                        2 -> throw IllegalStateException("transient poll failure")
                        else -> {
                            val snapshot = """{"runners":[{"runner_id":"pc","hello":{"pending_approvals":[
                              {"hub_session_id":"hub","turn_id":"t1","host_generation":"g1","approval_id":"ap-poll-2",
                               "tool_name":"bash","command_preview":"npm run build"}]}}],
                              "sessions":[{"runner_id":"pc","binding":{"hub_session_id":"hub","current_turn_id":"t1",
                              "host_generation":"g1","execution_state":"awaiting_permission"}}]}"""
                            200 to RemoteWorkMonitor.reconcile(requested, snapshot)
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
