package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentMessage
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentWireRequest
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.WireProtocol
import dev.tanner.osmat.keepalive.PhoneWireUrlAndRedaction
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetSocketAddress
import java.nio.charset.StandardCharsets

/**
 * Regression tests for versioned `/v2+` API base URLs and pasted `/models` endpoint suffix
 * normalization in [PhoneWireUrlAndRedaction] and live loopback [PhoneDirectWireClient.streamAgentTurn].
 *
 * Author: Tanner
 */
class AndroidWireVersionedBaseUrlTest {

    private fun resolveFor(rawBaseUrl: String, protocol: WireProtocol, modelId: String = "glm-4.5"): String {
        val clean = PhoneWireUrlAndRedaction.resolveCleanBase(rawBaseUrl)
        val bareOpenAi = PhoneWireUrlAndRedaction.isBareOpenAiBase(rawBaseUrl)
        return PhoneWireUrlAndRedaction.resolveTargetUrl(clean, protocol, modelId, bareOpenAi)
    }

    @Test
    fun versionedBasesAndModelsSuffix_preserveVersionWithoutDuplicateV1() {
        // /api/paas/v4 and pasted /api/paas/v4/chat/completions
        assertFalse(PhoneWireUrlAndRedaction.isBareOpenAiBase("https://open.bigmodel.cn/api/paas/v4"))
        assertEquals(
            "https://open.bigmodel.cn/api/paas/v4",
            PhoneWireUrlAndRedaction.resolveCleanBase("https://open.bigmodel.cn/api/paas/v4"),
        )
        assertEquals(
            "https://open.bigmodel.cn/api/paas/v4/chat/completions",
            resolveFor("https://open.bigmodel.cn/api/paas/v4", WireProtocol.CHAT_COMPLETIONS),
        )
        assertEquals(
            "https://open.bigmodel.cn/api/paas/v4",
            PhoneWireUrlAndRedaction.resolveCleanBase("https://open.bigmodel.cn/api/paas/v4/chat/completions?stream=true#top"),
        )
        assertEquals(
            "https://open.bigmodel.cn/api/paas/v4/chat/completions",
            resolveFor("https://open.bigmodel.cn/api/paas/v4/chat/completions?stream=true#top", WireProtocol.CHAT_COMPLETIONS),
        )

        // /api/v3 (Chat & Responses) and pasted /api/v3/models
        assertFalse(PhoneWireUrlAndRedaction.isBareOpenAiBase("https://ark.example.test/api/v3"))
        assertFalse(PhoneWireUrlAndRedaction.isBareOpenAiBase("https://ark.example.test/api/v3/models"))
        assertEquals(
            "https://ark.example.test/api/v3",
            PhoneWireUrlAndRedaction.resolveCleanBase("https://ark.example.test/api/v3"),
        )
        assertEquals(
            "https://ark.example.test/api/v3",
            PhoneWireUrlAndRedaction.resolveCleanBase("https://ark.example.test/api/v3/models?limit=50#sec"),
        )
        assertEquals(
            "https://ark.example.test/api/v3/chat/completions",
            resolveFor("https://ark.example.test/api/v3", WireProtocol.CHAT_COMPLETIONS),
        )
        assertEquals(
            "https://ark.example.test/api/v3/responses",
            resolveFor("https://ark.example.test/api/v3", WireProtocol.RESPONSES),
        )
        assertEquals(
            "https://ark.example.test/api/v3/chat/completions",
            resolveFor("https://ark.example.test/api/v3/models", WireProtocol.CHAT_COMPLETIONS),
        )
        assertEquals(
            "https://ark.example.test/api/v3/responses",
            resolveFor("https://ark.example.test/api/v3/models", WireProtocol.RESPONSES),
        )

        // /api/v2 (Messages) and pasted /api/v2/messages
        assertFalse(PhoneWireUrlAndRedaction.isBareOpenAiBase("https://anthropic-proxy.example.test/api/v2"))
        assertEquals(
            "https://anthropic-proxy.example.test/api/v2",
            PhoneWireUrlAndRedaction.resolveCleanBase("https://anthropic-proxy.example.test/api/v2/messages"),
        )
        assertEquals(
            "https://anthropic-proxy.example.test/api/v2/messages",
            resolveFor("https://anthropic-proxy.example.test/api/v2", WireProtocol.MESSAGES),
        )
        assertEquals(
            "https://anthropic-proxy.example.test/api/v2/messages",
            resolveFor("https://anthropic-proxy.example.test/api/v2/messages", WireProtocol.MESSAGES),
        )

        // Pasted /openai/models preserves bare /openai routing
        val openAiModels = "https://proxy.example.test/openai/models?foo=1#bar"
        assertTrue(PhoneWireUrlAndRedaction.isBareOpenAiBase(openAiModels))
        assertEquals("https://proxy.example.test/openai", PhoneWireUrlAndRedaction.resolveCleanBase(openAiModels))
        assertEquals(
            "https://proxy.example.test/openai/chat/completions",
            resolveFor(openAiModels, WireProtocol.CHAT_COMPLETIONS),
        )

        // Multi-digit and case-insensitive /v10, /V3
        assertEquals(
            "https://api.example.test/v10/chat/completions",
            resolveFor("https://api.example.test/v10/models", WireProtocol.CHAT_COMPLETIONS),
        )
        assertEquals(
            "https://api.example.test/V3/responses",
            resolveFor("https://api.example.test/V3", WireProtocol.RESPONSES),
        )
    }

    @Test
    fun negativeCases_standardV1OpenAiVersionedHostnamesAndGeminiUnchanged() {
        // Standard unversioned & /v1
        assertFalse(PhoneWireUrlAndRedaction.isBareOpenAiBase("https://api.openai.com/v1"))
        assertEquals("https://api.openai.com", PhoneWireUrlAndRedaction.resolveCleanBase("https://api.openai.com/v1"))
        assertEquals(
            "https://api.openai.com/v1/chat/completions",
            resolveFor("https://api.openai.com", WireProtocol.CHAT_COMPLETIONS),
        )
        assertEquals(
            "https://api.openai.com/v1/chat/completions",
            resolveFor("https://api.openai.com/v1", WireProtocol.CHAT_COMPLETIONS),
        )
        assertEquals(
            "https://api.openai.com/v1/responses",
            resolveFor("https://api.openai.com/v1/models", WireProtocol.RESPONSES),
        )

        // /openai/v1 and /openai/v1/models stay on /openai/v1/...
        assertFalse(PhoneWireUrlAndRedaction.isBareOpenAiBase("https://proxy.example.test/openai/v1"))
        assertFalse(PhoneWireUrlAndRedaction.isBareOpenAiBase("https://proxy.example.test/openai/v1/models"))
        assertEquals(
            "https://proxy.example.test/openai/v1/chat/completions",
            resolveFor("https://proxy.example.test/openai/v1", WireProtocol.CHAT_COMPLETIONS),
        )
        assertEquals(
            "https://proxy.example.test/openai/v1/chat/completions",
            resolveFor("https://proxy.example.test/openai/v1/models", WireProtocol.CHAT_COMPLETIONS),
        )

        // Bare /openai stays on /openai/chat/completions
        assertTrue(PhoneWireUrlAndRedaction.isBareOpenAiBase("https://proxy.example.test/openai"))
        assertEquals(
            "https://proxy.example.test/openai/chat/completions",
            resolveFor("https://proxy.example.test/openai", WireProtocol.CHAT_COMPLETIONS),
        )

        // Hostname containing v2/v3 without versioned path segment must still append /v1/...
        assertEquals("https://v3.example.test", PhoneWireUrlAndRedaction.resolveCleanBase("https://v3.example.test"))
        assertEquals(
            "https://v3.example.test/v1/chat/completions",
            resolveFor("https://v3.example.test", WireProtocol.CHAT_COMPLETIONS),
        )
        assertEquals(
            "https://v3.example.test/v1/responses",
            resolveFor("https://v3.example.test", WireProtocol.RESPONSES),
        )
        assertEquals(
            "https://v3.example.test/v1/messages",
            resolveFor("https://v3.example.test", WireProtocol.MESSAGES),
        )
        assertEquals(
            "https://v3/v1/chat/completions",
            resolveFor("https://v3", WireProtocol.CHAT_COMPLETIONS),
        )

        // Gemini /v1beta unchanged
        assertEquals(
            "https://generativelanguage.googleapis.com",
            PhoneWireUrlAndRedaction.resolveCleanBase("https://generativelanguage.googleapis.com/v1beta/models"),
        )
        assertEquals(
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
            resolveFor("https://generativelanguage.googleapis.com/v1beta", WireProtocol.GEMINI, "gemini-2.5-pro"),
        )
        assertEquals(
            "https://proxy.example.test/gw/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
            resolveFor("https://proxy.example.test/gw/v1beta/models", WireProtocol.GEMINI, "google/gemini-2.5-flash"),
        )
    }

    @Test
    fun streamAgentTurnLoopback_routesVersionedModelsAndBaselinePathsToExpectedHttp200Endpoints() {
        val allowedPaths = setOf(
            "/api/paas/v4/chat/completions",
            "/api/v3/chat/completions",
            "/api/v3/responses",
            "/api/v2/messages",
            "/openai/chat/completions",
            "/openai/v1/chat/completions",
            "/v1/chat/completions",
            "/v1beta/models/gemini-2.5-pro:streamGenerateContent",
        )
        val seenPaths = mutableListOf<String>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            server.createContext("/") { ex ->
                val path = ex.requestURI.rawPath
                seenPaths.add(path)
                if (path !in allowedPaths) {
                    val err = """{"error":{"message":"not found: $path"}}""".toByteArray(StandardCharsets.UTF_8)
                    ex.responseHeaders.add("Content-Type", "application/json")
                    ex.sendResponseHeaders(404, err.size.toLong())
                    ex.responseBody.use { it.write(err) }
                    return@createContext
                }
                val sse = when {
                    path.endsWith("/responses") ->
                        "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"ok\"}\n\n" +
                            "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n"
                    path.endsWith("/messages") ->
                        "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"ok\"}}\n\n" +
                            "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
                    path.contains(":streamGenerateContent") ->
                        "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"ok\"}]},\"finishReason\":\"STOP\"}]}\n\n"
                    else ->
                        "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"
                }
                val bytes = sse.toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "text/event-stream; charset=utf-8")
                ex.sendResponseHeaders(200, bytes.size.toLong())
                ex.responseBody.use { it.write(bytes) }
            }
            server.start()
            val port = server.address.port
            val wire = PhoneDirectWireClient()

            val cases = listOf(
                Triple("/api/paas/v4", WireProtocol.CHAT_COMPLETIONS, "/api/paas/v4/chat/completions"),
                Triple("/api/paas/v4/chat/completions", WireProtocol.CHAT_COMPLETIONS, "/api/paas/v4/chat/completions"),
                Triple("/api/v3", WireProtocol.CHAT_COMPLETIONS, "/api/v3/chat/completions"),
                Triple("/api/v3", WireProtocol.RESPONSES, "/api/v3/responses"),
                Triple("/api/v3/models", WireProtocol.CHAT_COMPLETIONS, "/api/v3/chat/completions"),
                Triple("/api/v3/models", WireProtocol.RESPONSES, "/api/v3/responses"),
                Triple("/api/v2", WireProtocol.MESSAGES, "/api/v2/messages"),
                Triple("/api/v2/messages", WireProtocol.MESSAGES, "/api/v2/messages"),
                Triple("/openai/models", WireProtocol.CHAT_COMPLETIONS, "/openai/chat/completions"),
                Triple("/openai", WireProtocol.CHAT_COMPLETIONS, "/openai/chat/completions"),
                Triple("/openai/v1", WireProtocol.CHAT_COMPLETIONS, "/openai/v1/chat/completions"),
                Triple("/v1", WireProtocol.CHAT_COMPLETIONS, "/v1/chat/completions"),
                Triple("/v1beta", WireProtocol.GEMINI, "/v1beta/models/gemini-2.5-pro:streamGenerateContent"),
            )

            for ((suffix, protocol, expectedPath) in cases) {
                val modelId = if (protocol == WireProtocol.GEMINI) "gemini-2.5-pro" else "test-model"
                val out = wire.streamAgentTurn(
                    AgentWireRequest(
                        baseUrl = "http://127.0.0.1:$port$suffix",
                        apiKey = "test-wire-key-1234",
                        modelId = modelId,
                        messages = listOf(AgentMessage.User("ping")),
                        protocol = protocol,
                    ),
                )
                assertTrue("Expected ok=true for $suffix ($protocol), status=${out.statusCode}, err=${out.errorMessage}", out.ok)
                assertEquals(200, out.statusCode)
                assertEquals(expectedPath, seenPaths.last())
            }
        } finally {
            server.stop(0)
        }
    }
}
