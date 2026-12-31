package dev.tanner.osmat

import android.app.Activity
import android.content.SharedPreferences
import dev.tanner.osmat.keepalive.OsmatNotificationHelper
import dev.tanner.osmat.push.AgentHubFcmPayloadHandler
import org.junit.Before
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ServerErrorFcmRoutingTest {

    @Before
    fun resetDedup() {
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
    }

    @Test
    fun `server error payload honors notifyErrors=false while notifying overlay and recording completion dedup`() {
        val ctx = TestPrefsContext(TestInMemoryPrefs())
        OsmatNotificationHelper.setTaskAlerts(ctx, enabled = true, replies = true, approvals = true, errors = false)
        val finished = mutableListOf<Triple<String, String, Long>>()
        var deliveredCount = 0

        val handled = AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = mapOf(
                "type" to "error",
                "channelId" to OsmatNotificationHelper.ALERT_CHANNEL_ID,
                "sessionId" to "sess_srv_err_1",
                "turn_id" to "run_err_1",
                "event_id" to "osmat:error:sess_srv_err_1:run_err_1",
                "title" to "Osmat · 构建任务 执行异常",
                "body" to "Upstream 502 Bad Gateway",
            ),
            sentAtMs = 1_700_000_000_000L,
            onRemotePushFinished = { key, turn, sentAt -> finished.add(Triple(key, turn, sentAt)) },
            deliverNotification = { _, _, _, _, _, _, _ ->
                deliveredCount++
                true
            },
        )

        assertFalse(handled)
        assertEquals(0, deliveredCount)
        assertEquals(listOf(Triple("sess_srv_err_1", "run_err_1", 1_700_000_000_000L)), finished)
        assertTrue(AgentHubFcmPayloadHandler.duplicateCompletion("sess_srv_err_1", "run_err_1"))
    }

    @Test
    fun `server error payload delivers when notifyReplies=false and notifyErrors=true`() {
        val ctx = TestPrefsContext(TestInMemoryPrefs())
        OsmatNotificationHelper.setTaskAlerts(ctx, enabled = true, replies = false, approvals = true, errors = true)
        var deliveredCount = 0

        val handled = AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = mapOf(
                "type" to "error",
                "channelId" to OsmatNotificationHelper.ALERT_CHANNEL_ID,
                "sessionId" to "sess_srv_err_only",
                "turn_id" to "run_err_only",
                "event_id" to "osmat:error:sess_srv_err_only:run_err_only",
                "title" to "Osmat · 构建任务 执行异常",
                "body" to "Tool execution failed",
            ),
            sentAtMs = 1_700_000_000_500L,
            deliverNotification = { _, _, _, _, _, _, _ ->
                deliveredCount++
                true
            },
        )

        assertTrue(handled)
        assertEquals(1, deliveredCount)
    }

    @Test
    fun `shouldNotifyTask gates error alerts independently from reply alerts with default true`() {
        val ctx = TestPrefsContext(TestInMemoryPrefs())
        assertTrue(OsmatNotificationHelper.shouldNotifyTask(ctx, error = true))

        OsmatNotificationHelper.setTaskAlerts(ctx, enabled = true, replies = false, approvals = true)
        OsmatNotificationHelper.setTaskErrorAlerts(ctx, true)
        assertFalse(OsmatNotificationHelper.shouldNotifyTask(ctx))
        assertTrue(OsmatNotificationHelper.shouldNotifyTask(ctx, error = true))

        OsmatNotificationHelper.setTaskErrorAlerts(ctx, false)
        OsmatNotificationHelper.setTaskAlerts(ctx, enabled = true, replies = true, approvals = true)
        assertTrue(OsmatNotificationHelper.shouldNotifyTask(ctx))
        assertFalse(OsmatNotificationHelper.shouldNotifyTask(ctx, error = true))

        OsmatNotificationHelper.setTaskAlerts(ctx, enabled = false, replies = true, approvals = true, errors = true)
        assertFalse(OsmatNotificationHelper.shouldNotifyTask(ctx, error = true))
    }

    @Test
    fun `muted remote error payload cancels active interventions and records completion dedup`() {
        val ctx = TestPrefsContext(TestInMemoryPrefs())
        OsmatNotificationHelper.setTaskAlerts(ctx, enabled = true, replies = true, approvals = true, errors = false)
        val interventionNotifId = AgentHubFcmPayloadHandler.approvalNotificationId(
            "ap-err-clean",
            "ah:pc-1::hub-err-clean",
            "turn-err-clean",
        )
        val activeEntry = AgentHubFcmPayloadHandler.ActiveNotificationEntry(
            id = interventionNotifId,
            tag = null,
            sessionId = "ah:pc-1::hub-err-clean",
            isIntervention = true,
            turnId = "turn-err-clean",
            approvalId = "ap-err-clean",
        )

        val finished = mutableListOf<Pair<String, String>>()
        val canceledIds = mutableListOf<Int>()
        var deliveredCount = 0
        val handled = AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = mapOf(
                "type" to "error",
                "runner_id" to "pc-1",
                "hub_session_id" to "hub-err-clean",
                "turn_id" to "turn-err-clean",
                "body" to "Build failed",
            ),
            sentAtMs = 1_700_000_010_000L,
            onRemotePushFinished = { key, turn, _ -> finished.add(key to turn) },
            deliverNotification = { _, _, _, _, _, _, _ ->
                deliveredCount++
                true
            },
            activeNotifications = { listOf(activeEntry) },
            cancelNotification = { _, id ->
                canceledIds.add(id)
                true
            },
        )

        assertFalse(handled)
        assertEquals(0, deliveredCount)
        assertEquals(listOf("ah:pc-1::hub-err-clean" to "turn-err-clean"), finished)
        assertEquals(listOf(interventionNotifId), canceledIds)
        assertTrue(AgentHubFcmPayloadHandler.duplicateCompletion("ah:pc-1::hub-err-clean", "turn-err-clean"))
    }

    @Test
    fun `server error payload deduplicates repeated completions across event_id and delivers background alert once`() {
        val ctx = TestPrefsContext(TestInMemoryPrefs())
        OsmatNotificationHelper.setTaskAlerts(ctx, enabled = true, replies = true, approvals = true)
        val prevForeground = OsmatNotificationHelper.isForegroundVisible
        val prevSession = OsmatNotificationHelper.activeSessionKey
        val finished = mutableListOf<Triple<String, String, Long>>()
        val delivered = mutableListOf<Pair<String?, String>>()

        try {
            OsmatNotificationHelper.isForegroundVisible = false
            OsmatNotificationHelper.activeSessionKey = ""

            val first = AgentHubFcmPayloadHandler.handleIncoming(
                context = ctx,
                data = mapOf(
                    "type" to "error",
                    "channelId" to OsmatNotificationHelper.ALERT_CHANNEL_ID,
                    "sessionId" to "sess_srv_err_2",
                    "turn_id" to "run_err_2",
                    "event_id" to "osmat:error:sess_srv_err_2:run_err_2",
                    "title" to "Osmat · 构建任务 执行异常",
                    "body" to "Tool crashed",
                ),
                sentAtMs = 1_700_000_001_000L,
                onRemotePushFinished = { key, turn, sentAt -> finished.add(Triple(key, turn, sentAt)) },
                deliverNotification = { _, _, _, body, sessionKey, _, _ ->
                    delivered.add(sessionKey to body)
                    true
                },
            )
            assertTrue(first)
            assertEquals(listOf<Pair<String?, String>>("sess_srv_err_2" to "Tool crashed"), delivered)
            assertEquals(listOf(Triple("sess_srv_err_2", "run_err_2", 1_700_000_001_000L)), finished)

            // Same sessionId + turn_id with a distinct event_id is dropped by duplicateCompletion
            val duplicateTurn = AgentHubFcmPayloadHandler.handleIncoming(
                context = ctx,
                data = mapOf(
                    "type" to "error",
                    "channelId" to OsmatNotificationHelper.ALERT_CHANNEL_ID,
                    "sessionId" to "sess_srv_err_2",
                    "turn_id" to "run_err_2",
                    "event_id" to "osmat:error:sess_srv_err_2:run_err_2:retry",
                    "title" to "Osmat · 构建任务 执行异常",
                    "body" to "Tool crashed",
                ),
                sentAtMs = 1_700_000_002_000L,
                onRemotePushFinished = { key, turn, sentAt -> finished.add(Triple(key, turn, sentAt)) },
                deliverNotification = { _, _, _, body, sessionKey, _, _ ->
                    delivered.add(sessionKey to body)
                    true
                },
            )
            assertFalse(duplicateTurn)
            assertEquals(1, delivered.size)
            assertEquals(1, finished.size)
        } finally {
            OsmatNotificationHelper.isForegroundVisible = prevForeground
            OsmatNotificationHelper.activeSessionKey = prevSession
        }
    }

    @Test
    fun `server error payload plays foreground alert sound without duplicate banner when session is open`() {
        val ctx = TestPrefsContext(TestInMemoryPrefs())
        OsmatNotificationHelper.setTaskAlerts(ctx, enabled = true, replies = true, approvals = true)
        val prevForeground = OsmatNotificationHelper.isForegroundVisible
        val prevSession = OsmatNotificationHelper.activeSessionKey
        val prevScreenInteractive = OsmatNotificationHelper.screenInteractiveProvider
        val finished = mutableListOf<Triple<String, String, Long>>()
        var deliveredCount = 0
        var soundCalls = 0

        try {
            OsmatNotificationHelper.isForegroundVisible = true
            OsmatNotificationHelper.activeSessionKey = "sess_srv_err_fg"
            OsmatNotificationHelper.screenInteractiveProvider = { true }

            val handled = AgentHubFcmPayloadHandler.handleIncoming(
                context = ctx,
                data = mapOf(
                    "type" to "error",
                    "channelId" to OsmatNotificationHelper.ALERT_CHANNEL_ID,
                    "sessionId" to "sess_srv_err_fg",
                    "turn_id" to "run_err_fg",
                    "event_id" to "osmat:error:sess_srv_err_fg:run_err_fg",
                    "title" to "Osmat · 前台会话 执行异常",
                    "body" to "Rate limit exceeded",
                ),
                sentAtMs = 1_700_000_003_000L,
                onRemotePushFinished = { key, turn, sentAt -> finished.add(Triple(key, turn, sentAt)) },
                deliverNotification = { _, _, _, _, _, _, _ ->
                    deliveredCount++
                    true
                },
                playAlertSound = {
                    soundCalls++
                    true
                },
            )

            assertTrue(handled)
            assertEquals(1, soundCalls)
            assertEquals(0, deliveredCount)
            assertEquals(listOf(Triple("sess_srv_err_fg", "run_err_fg", 1_700_000_003_000L)), finished)
        } finally {
            OsmatNotificationHelper.isForegroundVisible = prevForeground
            OsmatNotificationHelper.activeSessionKey = prevSession
            OsmatNotificationHelper.screenInteractiveProvider = prevScreenInteractive
        }
    }

    private class TestPrefsContext(private val prefs: SharedPreferences) : Activity() {
        override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences = prefs
    }

    private class TestInMemoryPrefs : SharedPreferences {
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
