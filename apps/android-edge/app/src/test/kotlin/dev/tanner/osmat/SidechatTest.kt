package dev.tanner.osmat

import dev.tanner.osmat.keepalive.LoopbackSidechat
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class SidechatTest {
    @get:Rule val root = TemporaryFolder()

    @Test fun textOnlyWithoutSessionWrites() {
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = root.newFolder())
        store.saveGatewayConfig(apiBaseUrl = "https://example.com/v1", defaultModel = "test")
        val requests = mutableListOf<PhoneDirectWireClient.AgentWireRequest>()
        val wire = object : PhoneDirectWireClient() {
            override fun streamAgentTurn(
                request: AgentWireRequest,
                onThinkingDelta: (String) -> Unit,
                onTextDelta: (String) -> Unit,
            ): AgentWireOutcome {
                requests.add(request)
                return AgentWireOutcome(true, 200, request.protocol, text = "answer")
            }
        }
        val chat = LoopbackSidechat(Json, store, wire)
        val question = """{"requestId":"test-side-turn-1234","sessionId":"main","messages":[{"role":"user","content":"help"}]}"""
        assertEquals(400, chat.handle(question.replace("user", "system")).first)
        assertEquals(200, chat.handle(question).first)
        assertTrue(requests.single().tools.isEmpty())
        assertTrue(requests.single().sessionId!!.startsWith("sidechat-"))
        assertTrue(store.listSessions().isEmpty())
    }
}
