package dev.tanner.osmat

import android.app.Activity
import android.content.SharedPreferences
import androidx.core.app.NotificationCompat
import dev.tanner.osmat.keepalive.OsmatNotificationHelper
import dev.tanner.osmat.keepalive.matchesAgentHubSessionKey
import dev.tanner.osmat.push.AgentHubFcmPayloadHandler
import org.junit.Before
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertTrue

class AgentHubFcmPayloadHandlerTest {

    @Before
    fun resetDedup() {
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
    }

    @Test
    fun `native completion and push share one alert per workstation session and turn`() {
        assertFalse(AgentHubFcmPayloadHandler.duplicateCompletion("ah:runner::one", "turn"))
        assertTrue(AgentHubFcmPayloadHandler.duplicateCompletion("ah:runner::one", "turn"))
        assertFalse(AgentHubFcmPayloadHandler.duplicateCompletion("ah:runner::one", "next"))
        assertFalse(AgentHubFcmPayloadHandler.duplicateCompletion("ah:runner::two", "turn"))
    }

    @Test
    fun `delayed push without a turn cannot duplicate a snapshot or mute a later reply`() {
        val key = "ah:runner::one"
        assertFalse(AgentHubFcmPayloadHandler.duplicateCompletion(key, "one", nowMs = 10_000L))
        assertTrue(AgentHubFcmPayloadHandler.duplicateCompletion(key, "", sentAtMs = 9_950L, nowMs = 10_100L))
        // +2s server clock lead is still deduplicated within the bounded skew window
        assertTrue(AgentHubFcmPayloadHandler.duplicateCompletion(key, "", sentAtMs = 12_000L, nowMs = 10_200L))
        // A distinct known turn_id is not muted even shortly after "one"
        assertFalse(AgentHubFcmPayloadHandler.duplicateCompletion(key, "two", sentAtMs = 10_250L, nowMs = 10_300L))
        // A genuinely later blank-turn reply outside the bounded skew window is not muted
        assertFalse(AgentHubFcmPayloadHandler.duplicateCompletion(key, "", sentAtMs = 16_000L, nowMs = 16_100L))
        // A later turn outside the blank-turn dedup window is also not muted
        assertFalse(AgentHubFcmPayloadHandler.duplicateCompletion(key, "three", sentAtMs = 22_000L, nowMs = 22_100L))
    }

    @Test
    fun `symmetric dedup drops poll after blank-turn FCM and allows later turns outside window`() {
        val key = "ah:runner::sym"
        // Blank-turn_id FCM arrives first (even with +2s server clock lead)
        assertFalse(AgentHubFcmPayloadHandler.duplicateCompletion(key, "", sentAtMs = 22_000L, nowMs = 20_000L))
        // Subsequent poll for the same turn with a populated turn_id is dropped
        assertTrue(AgentHubFcmPayloadHandler.duplicateCompletion(key, "turn-1", sentAtMs = null, nowMs = 21_500L))
        // Repeated poll for turn-1 remains dropped
        assertTrue(AgentHubFcmPayloadHandler.duplicateCompletion(key, "turn-1", sentAtMs = null, nowMs = 28_000L))
        // Repeated blank-turn FCM within skew window remains dropped
        assertTrue(AgentHubFcmPayloadHandler.duplicateCompletion(key, "", sentAtMs = 24_000L, nowMs = 23_000L))
        // Genuinely later turn outside dedup window is allowed
        assertFalse(AgentHubFcmPayloadHandler.duplicateCompletion(key, "turn-2", sentAtMs = null, nowMs = 30_000L))
        assertFalse(AgentHubFcmPayloadHandler.duplicateCompletion(key, "", sentAtMs = 36_000L, nowMs = 36_100L))
    }

    @Test
    fun `symmetric dedup drops blank-turn poll after blank-turn FCM`() {
        val key = "ah:runner::preview"
        assertFalse(AgentHubFcmPayloadHandler.duplicateCompletion(key, "", sentAtMs = 50_000L, nowMs = 50_000L))
        assertTrue(AgentHubFcmPayloadHandler.duplicateCompletion(key, "", sentAtMs = null, nowMs = 52_000L))
        assertFalse(AgentHubFcmPayloadHandler.duplicateCompletion(key, "", sentAtMs = null, nowMs = 56_000L))
    }

    @Test
    fun `maps approval and cancel_approval to identical deterministic notification id`() {
        val post = AgentHubFcmPayloadHandler.parsePayload(
            mapOf(
                "type" to "approval",
                "event_id" to "appr:ap-42",
                "runner_id" to "pc-win-1",
                "hub_session_id" to "hub-99",
                "turn_id" to "turn-42",
                "approval_id" to "ap-42",
                "title" to "等待审批放行",
                "body" to "npm run build",
            ),
        )
        val postAction = assertIs<AgentHubFcmPayloadHandler.ParsedAction.Post>(post)
        assertEquals("ah:pc-win-1::hub-99", postAction.sessionKey)
        assertEquals("等待审批放行", postAction.title)
        assertEquals("npm run build", postAction.body)
        assertEquals(NotificationCompat.CATEGORY_MESSAGE, postAction.category)
        assertEquals(
            AgentHubFcmPayloadHandler.approvalNotificationId("ap-42", "ah:pc-win-1::hub-99", "turn-42"),
            postAction.notifId,
        )

        // AgentHub cancel_approval carries no body — must emit Cancel with matching scoped notifId
        val cancel = AgentHubFcmPayloadHandler.parsePayload(
            mapOf(
                "type" to "cancel_approval",
                "runner_id" to "pc-win-1",
                "hub_session_id" to "hub-99",
                "turn_id" to "turn-42",
                "approval_id" to "ap-42",
            ),
        )
        val cancelAction = assertIs<AgentHubFcmPayloadHandler.ParsedAction.Cancel>(cancel)
        assertEquals(postAction.notifId, cancelAction.notifId)
        assertEquals("approval", cancelAction.kind)
        assertEquals("ap-42", cancelAction.targetId)
    }

    @Test
    fun `maps question and cancel_question to identical deterministic notification id`() {
        val post = AgentHubFcmPayloadHandler.parsePayload(
            mapOf(
                "type" to "question",
                "event_id" to "q:q-7",
                "runner_id" to "pc-mac",
                "hub_session_id" to "hub-12",
                "turn_id" to "turn-7",
                "question_id" to "q-7",
                "body" to "Choose target environment?",
            ),
        )
        val postAction = assertIs<AgentHubFcmPayloadHandler.ParsedAction.Post>(post)
        assertEquals("AgentHub 等待你的回答", postAction.title)
        assertEquals("ah:pc-mac::hub-12", postAction.sessionKey)
        assertEquals(NotificationCompat.CATEGORY_MESSAGE, postAction.category)
        assertEquals(
            AgentHubFcmPayloadHandler.questionNotificationId("q-7", "ah:pc-mac::hub-12", "turn-7"),
            postAction.notifId,
        )

        val cancel = AgentHubFcmPayloadHandler.parsePayload(
            mapOf(
                "type" to "cancel_question",
                "runner_id" to "pc-mac",
                "hub_session_id" to "hub-12",
                "turn_id" to "turn-7",
                "question_id" to "q-7",
            ),
        )
        val cancelAction = assertIs<AgentHubFcmPayloadHandler.ParsedAction.Cancel>(cancel)
        assertEquals(postAction.notifId, cancelAction.notifId)
        assertEquals("question", cancelAction.kind)
    }

    @Test
    fun `deduplicates identical event_id within TTL while allowing distinct events`() {
        assertFalse(AgentHubFcmPayloadHandler.shouldDropDuplicate("evt-1", nowMs = 1_000L))
        assertTrue(AgentHubFcmPayloadHandler.shouldDropDuplicate("evt-1", nowMs = 2_000L))
        assertFalse(AgentHubFcmPayloadHandler.shouldDropDuplicate("evt-2", nowMs = 2_000L))
        assertFalse(AgentHubFcmPayloadHandler.shouldDropDuplicate("evt-1", nowMs = 400_000L))
        assertFalse(AgentHubFcmPayloadHandler.shouldDropDuplicate(null, nowMs = 400_000L))
    }

    @Test
    fun `preserves Osmat native FCM payload compatibility`() {
        val native = AgentHubFcmPayloadHandler.parsePayload(
            mapOf(
                "title" to "Osmat 推送测试",
                "body" to "Firebase 手机推送已就绪",
                "sessionId" to "sess_abc",
            ),
        )
        val action = assertIs<AgentHubFcmPayloadHandler.ParsedAction.Post>(native)
        assertEquals("Osmat 推送测试", action.title)
        assertEquals("Firebase 手机推送已就绪", action.body)
        assertEquals("sess_abc", action.sessionKey)
        assertEquals(NotificationCompat.CATEGORY_MESSAGE, action.category)

        val errAction = assertIs<AgentHubFcmPayloadHandler.ParsedAction.Post>(
            AgentHubFcmPayloadHandler.parsePayload(
                mapOf("type" to "error", "body" to "worker failed"),
            ),
        )
        assertEquals(NotificationCompat.CATEGORY_MESSAGE, errAction.category)
    }

    @Test
    fun `parses server-hub dual-field and legacy camelCase approval and cancel_approval payloads`() {
        val dualAppr1 = assertIs<AgentHubFcmPayloadHandler.ParsedAction.Post>(
            AgentHubFcmPayloadHandler.parsePayload(
                mapOf(
                    "type" to "approval",
                    "sessionId" to "sess_1",
                    "approval_id" to "appr-101",
                    "approvalId" to "appr-101",
                    "event_id" to "osmat:approval:appr-101",
                    "title" to "等待确认：exec_shell",
                    "body" to "POLICY: confirm 1",
                ),
            ),
        )
        val legacyAppr2 = assertIs<AgentHubFcmPayloadHandler.ParsedAction.Post>(
            AgentHubFcmPayloadHandler.parsePayload(
                mapOf(
                    "type" to "approval",
                    "sessionId" to "sess_1",
                    "approvalId" to "appr-102",
                    "title" to "等待确认：exec_shell",
                    "body" to "POLICY: confirm 2",
                ),
            ),
        )
        assertEquals("approval", dualAppr1.kind)
        assertEquals("appr-101", dualAppr1.targetId)
        assertEquals("approval", legacyAppr2.kind)
        assertEquals("appr-102", legacyAppr2.targetId)
        assertTrue(dualAppr1.notifId != legacyAppr2.notifId)

        val cancelDual = assertIs<AgentHubFcmPayloadHandler.ParsedAction.Cancel>(
            AgentHubFcmPayloadHandler.parsePayload(
                mapOf("type" to "cancel_approval", "approval_id" to "appr-101", "approvalId" to "appr-101", "sessionId" to "sess_1"),
            ),
        )
        val cancelLegacy = assertIs<AgentHubFcmPayloadHandler.ParsedAction.Cancel>(
            AgentHubFcmPayloadHandler.parsePayload(
                mapOf("type" to "cancel_approval", "approvalId" to "appr-102", "sessionId" to "sess_1"),
            ),
        )
        assertEquals(dualAppr1.notifId, cancelDual.notifId)
        assertEquals("approval", cancelDual.kind)
        assertEquals("appr-101", cancelDual.targetId)
        assertEquals(legacyAppr2.notifId, cancelLegacy.notifId)
        assertEquals("approval", cancelLegacy.kind)
        assertEquals("appr-102", cancelLegacy.targetId)
    }

    @Test
    fun `reads turn_id with fallback to runId and separates rapid replies by event_id`() {
        assertEquals("turn-1", AgentHubFcmPayloadHandler.readTurnId(mapOf("turn_id" to "turn-1", "runId" to "run-legacy")))
        assertEquals("run-legacy", AgentHubFcmPayloadHandler.readTurnId(mapOf("runId" to "run-legacy")))
        assertEquals("", AgentHubFcmPayloadHandler.readTurnId(emptyMap()))

        val reply1 = assertIs<AgentHubFcmPayloadHandler.ParsedAction.Post>(
            AgentHubFcmPayloadHandler.parsePayload(
                mapOf("type" to "reply", "sessionId" to "sess_1", "event_id" to "osmat:reply:sess_1:run-1", "turn_id" to "run-1", "body" to "第一轮"),
            ),
        )
        val reply2 = assertIs<AgentHubFcmPayloadHandler.ParsedAction.Post>(
            AgentHubFcmPayloadHandler.parsePayload(
                mapOf("type" to "reply", "sessionId" to "sess_1", "event_id" to "osmat:reply:sess_1:run-2", "turn_id" to "run-2", "body" to "第二轮"),
            ),
        )
        assertTrue(reply1.notifId != reply2.notifId)
    }

    @Test
    fun `duplicateApproval deduplicates within TTL and clears on cache reset`() {
        assertFalse(AgentHubFcmPayloadHandler.duplicateApproval("ap-1", nowMs = 1_000L))
        assertTrue(AgentHubFcmPayloadHandler.duplicateApproval("ap-1", nowMs = 2_000L))
        assertFalse(AgentHubFcmPayloadHandler.duplicateApproval("ap-2", nowMs = 2_000L))
        assertFalse(AgentHubFcmPayloadHandler.duplicateApproval("ap-1", nowMs = 400_000L))
        assertFalse(AgentHubFcmPayloadHandler.duplicateApproval("   ", nowMs = 400_000L))

        AgentHubFcmPayloadHandler.clearDedupCache()
        assertFalse(AgentHubFcmPayloadHandler.duplicateApproval("ap-1", nowMs = 400_500L))
    }

    @Test
    fun `matchesAgentHubSessionKey matches runnerless and runner-qualified symmetrically without cross-runner collisions`() {
        assertTrue(matchesAgentHubSessionKey("sess_1", "  sess_1  "))
        assertTrue(matchesAgentHubSessionKey("ah:pc-1::hub-1", "ah:pc-1::hub-1"))
        assertTrue(matchesAgentHubSessionKey("ah::hub-1", "ah:pc-1::hub-1"))
        assertTrue(matchesAgentHubSessionKey("ah:pc-1::hub-1", "ah::hub-1"))
        assertTrue(matchesAgentHubSessionKey("ah::hub-1", "ah::hub-1"))
        assertTrue(matchesAgentHubSessionKey("  ah::hub-1  ", "  ah:pc-1::hub-1  "))

        assertFalse(matchesAgentHubSessionKey("ah:pc-1::hub-1", "ah:pc-2::hub-1"))
        assertFalse(matchesAgentHubSessionKey("ah:pc-1::hub-1", "ah::hub-2"))
        assertFalse(matchesAgentHubSessionKey("ah::hub-1", "hub-1"))
        assertFalse(matchesAgentHubSessionKey("ah::", "ah::"))
        assertFalse(matchesAgentHubSessionKey("ah::", "ah:pc-1::hub-1"))
        assertFalse(matchesAgentHubSessionKey("ah:pc-1::", "ah:pc-1::"))
        assertFalse(matchesAgentHubSessionKey("ah:", "ah:"))
        assertFalse(matchesAgentHubSessionKey("", ""))
        assertFalse(matchesAgentHubSessionKey(null, "ah::hub-1"))
    }

    @Test
    fun `duplicateCompletion deduplicates across runnerless and runner-qualified keys while isolating distinct runners`() {
        // Runner-qualified named turn followed by runnerless named turn & blank turn
        assertFalse(AgentHubFcmPayloadHandler.duplicateCompletion("ah:pc-1::hub-1", "turn-1", nowMs = 10_000L))
        assertTrue(AgentHubFcmPayloadHandler.duplicateCompletion("ah::hub-1", "turn-1", nowMs = 10_200L))
        assertTrue(AgentHubFcmPayloadHandler.duplicateCompletion("ah::hub-1", "", sentAtMs = 10_100L, nowMs = 10_300L))
        // Distinct explicit runner with the same hubSessionId is isolated
        assertFalse(AgentHubFcmPayloadHandler.duplicateCompletion("ah:pc-2::hub-1", "turn-1", nowMs = 10_400L))
        assertFalse(AgentHubFcmPayloadHandler.duplicateCompletion("ah:pc-2::hub-1", "turn-2", nowMs = 10_500L))

        AgentHubFcmPayloadHandler.clearDedupCacheForTest()

        // Runnerless named turn followed by runner-qualified named turn
        assertFalse(AgentHubFcmPayloadHandler.duplicateCompletion("ah::hub-2", "turn-a", nowMs = 20_000L))
        assertTrue(AgentHubFcmPayloadHandler.duplicateCompletion("ah:pc-1::hub-2", "turn-a", nowMs = 20_500L))
        assertTrue(AgentHubFcmPayloadHandler.duplicateCompletion("ah:pc-1::hub-2", "", sentAtMs = 20_100L, nowMs = 20_600L))

        AgentHubFcmPayloadHandler.clearDedupCacheForTest()

        // Runnerless blank turn followed by runner-qualified named turn within skew window
        assertFalse(AgentHubFcmPayloadHandler.duplicateCompletion("ah::hub-3", "", sentAtMs = 31_000L, nowMs = 30_000L))
        assertTrue(AgentHubFcmPayloadHandler.duplicateCompletion("ah:pc-1::hub-3", "turn-x", sentAtMs = null, nowMs = 31_500L))
        // Next distinct turn is allowed
        assertFalse(AgentHubFcmPayloadHandler.duplicateCompletion("ah:pc-1::hub-3", "turn-y", sentAtMs = null, nowMs = 32_000L))
    }

    @Test
    fun `handleIncoming cleans up remote state before mute exit while keeping eventId and duplicateCompletion gates`() {
        val prefs = TestInMemoryPrefs()
        val ctx = TestPrefsContext(prefs)
        val evicted = mutableListOf<Triple<String, String, Long>>()
        var deliveredCount = 0
        var soundCount = 0
        val basePayload = mapOf(
            "type" to "reply",
            "event_id" to "evt-reply-1",
            "runner_id" to "pc-1",
            "hub_session_id" to "hub-1",
            "turn_id" to "turn-1",
            "body" to "Done",
        )

        // 1. Reply alerts muted (!allowed) -> still evicts active monitor entry once, suppresses delivery & sound, returns false
        OsmatNotificationHelper.setTaskAlerts(ctx, enabled = true, replies = false, approvals = true)
        assertFalse(
            AgentHubFcmPayloadHandler.handleIncoming(
                context = ctx,
                data = basePayload,
                sentAtMs = 10_000L,
                onRemotePushFinished = { k, t, s -> evicted.add(Triple(k, t, s)) },
                deliverNotification = { _, _, _, _, _, _, _ -> deliveredCount++; true },
                playAlertSound = { soundCount++; true },
            ),
        )
        assertEquals(listOf(Triple("ah:pc-1::hub-1", "turn-1", 10_000L)), evicted)
        assertEquals(0, deliveredCount)
        assertEquals(0, soundCount)

        // 2. Replayed event_id (even after re-enabling reply alerts) -> blocked by shouldDropDuplicate
        OsmatNotificationHelper.setTaskAlerts(ctx, enabled = true, replies = true, approvals = true)
        assertFalse(
            AgentHubFcmPayloadHandler.handleIncoming(
                context = ctx,
                data = basePayload,
                sentAtMs = 10_000L,
                onRemotePushFinished = { k, t, s -> evicted.add(Triple(k, t, s)) },
                deliverNotification = { _, _, _, _, _, _, _ -> deliveredCount++; true },
            ),
        )
        assertEquals(1, evicted.size)
        assertEquals(0, deliveredCount)

        // 3. Different event_id (and runnerless key) for the same completed turn -> blocked by duplicateCompletion
        assertFalse(
            AgentHubFcmPayloadHandler.handleIncoming(
                context = ctx,
                data = (basePayload - "runner_id") + ("event_id" to "evt-reply-1-dup"),
                sentAtMs = 10_500L,
                onRemotePushFinished = { k, t, s -> evicted.add(Triple(k, t, s)) },
                deliverNotification = { _, _, _, _, _, _, _ -> deliveredCount++; true },
            ),
        )
        assertEquals(1, evicted.size)
        assertEquals(0, deliveredCount)

        // 4. Subsequent distinct turn with alerts enabled -> evicts once and delivers notification
        assertTrue(
            AgentHubFcmPayloadHandler.handleIncoming(
                context = ctx,
                data = basePayload + mapOf("event_id" to "evt-reply-2", "turn_id" to "turn-2"),
                sentAtMs = 20_000L,
                onRemotePushFinished = { k, t, s -> evicted.add(Triple(k, t, s)) },
                deliverNotification = { _, _, _, _, _, _, _ -> deliveredCount++; true },
            ),
        )
        assertEquals(2, evicted.size)
        assertEquals(1, deliveredCount)
    }

    @Test
    fun `handleIncoming cleans up muted desktop_idle and error completions while keeping non-completions gated by allowed`() {
        val ctx = TestPrefsContext(TestInMemoryPrefs())
        val evicted = mutableListOf<Triple<String, String, Long>>()
        var deliveredCount = 0

        // Master alerts disabled -> desktop_idle and error still clear remote overlay state without delivering
        OsmatNotificationHelper.setTaskAlerts(ctx, enabled = false, replies = true, approvals = true)
        assertFalse(
            AgentHubFcmPayloadHandler.handleIncoming(
                context = ctx,
                data = mapOf(
                    "type" to "desktop_idle",
                    "event_id" to "evt-idle-1",
                    "hub_session_id" to "hub-idle",
                    "turn_id" to "turn-idle",
                    "body" to "Idle",
                ),
                sentAtMs = 30_000L,
                onRemotePushFinished = { k, t, s -> evicted.add(Triple(k, t, s)) },
                deliverNotification = { _, _, _, _, _, _, _ -> deliveredCount++; true },
            ),
        )
        assertFalse(
            AgentHubFcmPayloadHandler.handleIncoming(
                context = ctx,
                data = mapOf(
                    "type" to "error",
                    "event_id" to "evt-err-1",
                    "runner_id" to "pc-1",
                    "hub_session_id" to "hub-err",
                    "turn_id" to "turn-err",
                    "body" to "Failed",
                ),
                sentAtMs = 31_000L,
                onRemotePushFinished = { k, t, s -> evicted.add(Triple(k, t, s)) },
                deliverNotification = { _, _, _, _, _, _, _ -> deliveredCount++; true },
            ),
        )
        assertEquals(
            listOf(
                Triple("ah::hub-idle", "turn-idle", 30_000L),
                Triple("ah:pc-1::hub-err", "turn-err", 31_000L),
            ),
            evicted,
        )
        assertEquals(0, deliveredCount)

        // Non-completion pushes (approval / question / test) remain gated by allowed before dedup & delivery
        OsmatNotificationHelper.setTaskAlerts(ctx, enabled = true, replies = true, approvals = false)
        val approvalPayload = mapOf(
            "type" to "approval",
            "event_id" to "evt-ap-muted",
            "runner_id" to "pc-1",
            "hub_session_id" to "hub-1",
            "approval_id" to "ap-muted",
            "body" to "npm test",
        )
        assertFalse(
            AgentHubFcmPayloadHandler.handleIncoming(
                context = ctx,
                data = approvalPayload,
                deliverNotification = { _, _, _, _, _, _, _ -> deliveredCount++; true },
            ),
        )
        assertEquals(0, deliveredCount)

        // Re-enabling approvals still allows the previously muted approval to deliver (not consumed while muted)
        OsmatNotificationHelper.setTaskAlerts(ctx, enabled = true, replies = true, approvals = true)
        assertTrue(
            AgentHubFcmPayloadHandler.handleIncoming(
                context = ctx,
                data = approvalPayload,
                deliverNotification = { _, _, _, _, _, _, _ -> deliveredCount++; true },
            ),
        )
        assertEquals(1, deliveredCount)
    }

    @Test
    fun `handleIncoming suppresses heads-up banner for runnerless completion matching active foreground session`() {
        val ctx = TestPrefsContext(TestInMemoryPrefs())
        OsmatNotificationHelper.setTaskAlerts(ctx, enabled = true, replies = true, approvals = true)
        val prevVisible = OsmatNotificationHelper.isForegroundVisible
        val prevSession = OsmatNotificationHelper.activeSessionKey
        val prevScreen = OsmatNotificationHelper.screenInteractiveProvider
        var deliveredCount = 0
        var soundCount = 0
        val evicted = mutableListOf<String>()
        try {
            OsmatNotificationHelper.isForegroundVisible = true
            OsmatNotificationHelper.screenInteractiveProvider = { true }
            OsmatNotificationHelper.activeSessionKey = "ah:pc-1::hub-99"

            assertTrue(
                AgentHubFcmPayloadHandler.handleIncoming(
                    context = ctx,
                    data = mapOf(
                        "type" to "reply",
                        "event_id" to "evt-fg-runnerless",
                        "hub_session_id" to "hub-99",
                        "turn_id" to "turn-fg",
                        "body" to "Done",
                    ),
                    sentAtMs = 40_000L,
                    onRemotePushFinished = { k, _, _ -> evicted.add(k) },
                    deliverNotification = { _, _, _, _, _, _, _ -> deliveredCount++; true },
                    playAlertSound = { soundCount++; true },
                ),
            )
            assertEquals(listOf("ah::hub-99"), evicted)
            assertEquals(0, deliveredCount)
            assertEquals(1, soundCount)

            // Foreground + muted reply: clears remote state once without playing sound or delivering banner
            OsmatNotificationHelper.setTaskAlerts(ctx, enabled = true, replies = false, approvals = true)
            assertFalse(
                AgentHubFcmPayloadHandler.handleIncoming(
                    context = ctx,
                    data = mapOf(
                        "type" to "reply",
                        "event_id" to "evt-fg-runnerless-muted",
                        "hub_session_id" to "hub-99",
                        "turn_id" to "turn-fg-2",
                        "body" to "Done 2",
                    ),
                    sentAtMs = 45_000L,
                    onRemotePushFinished = { k, _, _ -> evicted.add(k) },
                    deliverNotification = { _, _, _, _, _, _, _ -> deliveredCount++; true },
                    playAlertSound = { soundCount++; true },
                ),
            )
            assertEquals(listOf("ah::hub-99", "ah::hub-99"), evicted)
            assertEquals(0, deliveredCount)
            assertEquals(1, soundCount)
        } finally {
            OsmatNotificationHelper.isForegroundVisible = prevVisible
            OsmatNotificationHelper.activeSessionKey = prevSession
            OsmatNotificationHelper.screenInteractiveProvider = prevScreen
        }
    }

    @Test
    fun `handleIncoming deduplicates FCM approval against prior polled approval id and rolls back on delivery failure`() {
        val ctx = TestPrefsContext(TestInMemoryPrefs())
        OsmatNotificationHelper.setTaskAlerts(ctx, enabled = true, replies = true, approvals = true)
        var deliveredCount = 0

        // Simulate polled approval already emitted for same session
        assertFalse(AgentHubFcmPayloadHandler.duplicateApproval("ap-shared", sessionKey = "ah:pc-1::hub-1"))

        // Subsequent FCM approval push with same approval_id is dropped without invoking deliverNotification
        assertFalse(
            AgentHubFcmPayloadHandler.handleIncoming(
                context = ctx,
                data = mapOf(
                    "type" to "approval",
                    "event_id" to "evt-ap-shared",
                    "runner_id" to "pc-1",
                    "hub_session_id" to "hub-1",
                    "approval_id" to "ap-shared",
                    "body" to "npm test",
                ),
                deliverNotification = { _, _, _, _, _, _, _ ->
                    deliveredCount++
                    true
                },
            ),
        )
        assertEquals(0, deliveredCount)

        // If FCM delivery fails, approval dedup key is rolled back so retry / polling can still deliver once
        assertFalse(
            AgentHubFcmPayloadHandler.handleIncoming(
                context = ctx,
                data = mapOf(
                    "type" to "approval",
                    "event_id" to "evt-ap-retry-1",
                    "runner_id" to "pc-1",
                    "hub_session_id" to "hub-1",
                    "approval_id" to "ap-retry",
                    "body" to "npm test",
                ),
                deliverNotification = { _, _, _, _, _, _, _ -> false },
            ),
        )
        assertTrue(
            AgentHubFcmPayloadHandler.handleIncoming(
                context = ctx,
                data = mapOf(
                    "type" to "approval",
                    "event_id" to "evt-ap-retry-2",
                    "runner_id" to "pc-1",
                    "hub_session_id" to "hub-1",
                    "approval_id" to "ap-retry",
                    "body" to "npm test",
                ),
                deliverNotification = { _, _, _, _, _, _, _ ->
                    deliveredCount++
                    true
                },
            ),
        )
        assertEquals(1, deliveredCount)
    }

    @Test
    fun `handleIncoming preserves approval dedup on silent foreground delivery while background failure rolls back`() {
        val ctx = TestPrefsContext(TestInMemoryPrefs())
        OsmatNotificationHelper.setTaskAlerts(ctx, enabled = true, replies = true, approvals = true)
        val prevForeground = OsmatNotificationHelper.isForegroundVisible
        val prevSession = OsmatNotificationHelper.activeSessionKey
        val prevScreenInteractive = OsmatNotificationHelper.screenInteractiveProvider
        var deliveredCount = 0
        var soundCalls = 0

        try {
            OsmatNotificationHelper.isForegroundVisible = true
            OsmatNotificationHelper.activeSessionKey = "ah:pc-1::hub-1"
            OsmatNotificationHelper.screenInteractiveProvider = { true }

            assertTrue(
                AgentHubFcmPayloadHandler.handleIncoming(
                    context = ctx,
                    data = mapOf(
                        "type" to "approval",
                        "event_id" to "evt-ap-fg-silent-1",
                        "runner_id" to "pc-1",
                        "hub_session_id" to "hub-1",
                        "approval_id" to "ap-fg-silent",
                        "body" to "npm test",
                    ),
                    deliverNotification = { _, _, _, _, _, _, _ ->
                        deliveredCount++
                        true
                    },
                    playAlertSound = {
                        soundCalls++
                        false
                    },
                ),
            )
            assertEquals(1, soundCalls)
            assertEquals(0, deliveredCount)
            assertTrue(AgentHubFcmPayloadHandler.duplicateApproval("ap-fg-silent", sessionKey = "ah:pc-1::hub-1"))

            // Switching to background must not emit a duplicate banner for the already handled approval
            OsmatNotificationHelper.isForegroundVisible = false
            assertFalse(
                AgentHubFcmPayloadHandler.handleIncoming(
                    context = ctx,
                    data = mapOf(
                        "type" to "approval",
                        "event_id" to "evt-ap-fg-silent-2",
                        "runner_id" to "pc-1",
                        "hub_session_id" to "hub-1",
                        "approval_id" to "ap-fg-silent",
                        "body" to "npm test",
                    ),
                    deliverNotification = { _, _, _, _, _, _, _ ->
                        deliveredCount++
                        true
                    },
                ),
            )
            assertEquals(0, deliveredCount)

            // Background delivery failure still rolls back dedup so retry can deliver once
            assertFalse(
                AgentHubFcmPayloadHandler.handleIncoming(
                    context = ctx,
                    data = mapOf(
                        "type" to "approval",
                        "event_id" to "evt-ap-bg-fail-1",
                        "runner_id" to "pc-1",
                        "hub_session_id" to "hub-1",
                        "approval_id" to "ap-bg-fail",
                        "body" to "npm test",
                    ),
                    deliverNotification = { _, _, _, _, _, _, _ -> false },
                ),
            )
            assertTrue(
                AgentHubFcmPayloadHandler.handleIncoming(
                    context = ctx,
                    data = mapOf(
                        "type" to "approval",
                        "event_id" to "evt-ap-bg-fail-2",
                        "runner_id" to "pc-1",
                        "hub_session_id" to "hub-1",
                        "approval_id" to "ap-bg-fail",
                        "body" to "npm test",
                    ),
                    deliverNotification = { _, _, _, _, _, _, _ ->
                        deliveredCount++
                        true
                    },
                ),
            )
            assertEquals(1, deliveredCount)
        } finally {
            OsmatNotificationHelper.isForegroundVisible = prevForeground
            OsmatNotificationHelper.activeSessionKey = prevSession
            OsmatNotificationHelper.screenInteractiveProvider = prevScreenInteractive
        }
    }

    @Test
    fun `server hub question event id can repeat across turns and sessions`() {
        val ctx = TestPrefsContext(TestInMemoryPrefs())
        OsmatNotificationHelper.setTaskAlerts(ctx, enabled = true, replies = true, approvals = true)
        val delivered = mutableListOf<Int>()
        fun post(turn: String, session: String = "ah:pc-1::hub-7") = AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = mapOf(
                "type" to "question", "event_id" to "osmat:question:q-42",
                "question_id" to "q-42", "sessionId" to session, "turn_id" to turn, "body" to "Continue?",
            ),
            deliverNotification = { _, id, _, _, _, _, _ -> delivered.add(id) },
        )
        assertTrue(post("one"))
        assertFalse(post("one"))
        AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = mapOf(
                "type" to "cancel_question", "question_id" to "q-42",
                "sessionId" to "ah:pc-1::hub-7", "turn_id" to "one",
            ),
            onRemoteQuestionCancelled = { _, _, _ -> },
            cancelNotification = { _, _ -> true },
        )
        assertFalse(post("one"))
        assertTrue(post("two"))
        assertFalse(post("two"))
        assertTrue(post("two", "ah:pc-1::hub-8"))
        assertEquals(3, delivered.toSet().size)
    }

    @Test
    fun `handleIncoming dispatches cancel_question with targetId, sessionKey, and turnId and records tombstone`() {
        val ctx = TestPrefsContext(TestInMemoryPrefs())
        val cancelled = mutableListOf<Triple<String, String?, String>>()

        AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = mapOf(
                "type" to "cancel_question",
                "question_id" to "q-42",
                "runner_id" to "pc-1",
                "hub_session_id" to "hub-7",
                "turn_id" to "turn-9",
            ),
            onRemoteQuestionCancelled = { id, key, turn -> cancelled.add(Triple(id, key, turn)) },
        )
        assertEquals(listOf(Triple<String, String?, String>("q-42", "ah:pc-1::hub-7", "turn-9")), cancelled)
        assertTrue(AgentHubFcmPayloadHandler.isCanceledTombstone("question", "q-42"))

        // Runnerless cancel_question preserves ah::<hubSessionId> sessionKey and blank turnId
        AgentHubFcmPayloadHandler.handleIncoming(
            context = ctx,
            data = mapOf(
                "type" to "cancel_question",
                "question_id" to "q-43",
                "hub_session_id" to "hub-8",
            ),
            onRemoteQuestionCancelled = { id, key, turn -> cancelled.add(Triple(id, key, turn)) },
        )
        assertEquals(
            listOf(
                Triple<String, String?, String>("q-42", "ah:pc-1::hub-7", "turn-9"),
                Triple<String, String?, String>("q-43", "ah::hub-8", ""),
            ),
            cancelled,
        )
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
