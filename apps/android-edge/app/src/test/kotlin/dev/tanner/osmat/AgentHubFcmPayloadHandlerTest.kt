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
        assertFalse(AgentHubFcmPayloadHandler.duplicateCompletion(key, "one", nowMs = 500))
        assertTrue(AgentHubFcmPayloadHandler.duplicateCompletion(key, "", sentAtMs = 450, nowMs = 600))
        assertFalse(AgentHubFcmPayloadHandler.duplicateCompletion(key, "", sentAtMs = 550, nowMs = 600))
        assertFalse(AgentHubFcmPayloadHandler.duplicateCompletion(key, "two", sentAtMs = 490, nowMs = 600))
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
}
