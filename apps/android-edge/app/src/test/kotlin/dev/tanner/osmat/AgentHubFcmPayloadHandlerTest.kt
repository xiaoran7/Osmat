package dev.tanner.osmat

import androidx.core.app.NotificationCompat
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

        // AgentHub cancel_approval carries no body — must emit Cancel with matching notifId
        val cancel = AgentHubFcmPayloadHandler.parsePayload(
            mapOf(
                "type" to "cancel_approval",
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
                "question_id" to "q-7",
                "body" to "Choose target environment?",
            ),
        )
        val postAction = assertIs<AgentHubFcmPayloadHandler.ParsedAction.Post>(post)
        assertEquals("AgentHub 等待你的回答", postAction.title)
        assertEquals("ah:pc-mac::hub-12", postAction.sessionKey)
        assertEquals(NotificationCompat.CATEGORY_MESSAGE, postAction.category)

        val cancel = AgentHubFcmPayloadHandler.parsePayload(
            mapOf(
                "type" to "cancel_question",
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
}
