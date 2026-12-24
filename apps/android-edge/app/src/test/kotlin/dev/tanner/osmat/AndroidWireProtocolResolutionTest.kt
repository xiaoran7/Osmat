package dev.tanner.osmat

import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.WireProtocol
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.InetAddress
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicReference

/**
 * Focused regression tests for Android wire protocol resolution by model family,
 * origin-change protocol reset in SecureConfigStore, and cross-origin isolation in
 * OnDeviceAgentRunner and LoopbackControlServer `/v1/runs`.
 *
 * Author: Tanner
 */
class AndroidWireProtocolResolutionTest {

    @Test
    fun resolveEffectiveProtocol_infersModelFamilyAndRespectsOverridesAndHosts() {
        val gateway = "https://gateway.example.test/v1"
        val openaiCompat = "https://proxy.example.test/openai"
        val openaiCompatV1 = "https://proxy.example.test/openai/v1"

        // Model-family inference on multi-protocol gateways under blank / auto / default chat_completions
        for (raw in listOf("", "auto", "chat_completions")) {
            assertEquals(WireProtocol.MESSAGES, WireProtocol.resolveEffectiveProtocol(raw, gateway, "claude-sonnet-4-5"))
            assertEquals(WireProtocol.MESSAGES, WireProtocol.resolveEffectiveProtocol(raw, gateway, "anthropic/claude-opus-4-6"))
            assertEquals(WireProtocol.GEMINI, WireProtocol.resolveEffectiveProtocol(raw, gateway, "gemini-2.5-pro"))
            assertEquals(WireProtocol.GEMINI, WireProtocol.resolveEffectiveProtocol(raw, gateway, "google/gemini-2.5-flash"))
            assertEquals(WireProtocol.RESPONSES, WireProtocol.resolveEffectiveProtocol(raw, gateway, "gpt-5"))
            assertEquals(WireProtocol.RESPONSES, WireProtocol.resolveEffectiveProtocol(raw, gateway, "openai/gpt-5.4"))
            assertEquals(WireProtocol.RESPONSES, WireProtocol.resolveEffectiveProtocol(raw, gateway, "o1"))
            assertEquals(WireProtocol.RESPONSES, WireProtocol.resolveEffectiveProtocol(raw, gateway, "o3-mini"))
            assertEquals(WireProtocol.RESPONSES, WireProtocol.resolveEffectiveProtocol(raw, gateway, "openai/o4-mini"))
            assertEquals(WireProtocol.RESPONSES, WireProtocol.resolveEffectiveProtocol(raw, gateway, "codex-mini-latest"))
            assertEquals(WireProtocol.CHAT_COMPLETIONS, WireProtocol.resolveEffectiveProtocol(raw, gateway, "gpt-4.1"))
            assertEquals(WireProtocol.CHAT_COMPLETIONS, WireProtocol.resolveEffectiveProtocol(raw, gateway, "deepseek-r1"))
            assertEquals(WireProtocol.CHAT_COMPLETIONS, WireProtocol.resolveEffectiveProtocol(raw, gateway, "foo1-custom"))
            assertEquals(WireProtocol.CHAT_COMPLETIONS, WireProtocol.resolveEffectiveProtocol(raw, gateway, ""))
            assertEquals(WireProtocol.CHAT_COMPLETIONS, WireProtocol.resolveEffectiveProtocol(raw, gateway, null))
        }

        // OpenAI-compatible /openai suffix takes precedence over host and model family
        assertEquals(WireProtocol.CHAT_COMPLETIONS, WireProtocol.resolveEffectiveProtocol("chat_completions", openaiCompat, "claude-sonnet-4-5"))
        assertEquals(WireProtocol.CHAT_COMPLETIONS, WireProtocol.resolveEffectiveProtocol("auto", openaiCompatV1, "gpt-5"))
        assertEquals(WireProtocol.CHAT_COMPLETIONS, WireProtocol.resolveEffectiveProtocol("", "https://generativelanguage.googleapis.com/v1beta/openai", "gemini-2.5-pro"))

        // Direct provider hosts and /v1beta suffix
        assertEquals(WireProtocol.MESSAGES, WireProtocol.resolveEffectiveProtocol("chat_completions", "https://api.anthropic.com", "custom-model"))
        assertEquals(WireProtocol.GEMINI, WireProtocol.resolveEffectiveProtocol("chat_completions", "https://generativelanguage.googleapis.com", "custom-model"))
        assertEquals(WireProtocol.GEMINI, WireProtocol.resolveEffectiveProtocol("", "https://custom.example.test/v1beta", "custom-model"))

        // Explicit non-default protocol overrides remain authoritative
        assertEquals(WireProtocol.MESSAGES, WireProtocol.resolveEffectiveProtocol("messages", openaiCompat, "gpt-5"))
        assertEquals(WireProtocol.RESPONSES, WireProtocol.resolveEffectiveProtocol("responses", "https://api.anthropic.com", "claude-sonnet-4-5"))
        assertEquals(WireProtocol.GEMINI, WireProtocol.resolveEffectiveProtocol("gemini", gateway, "gpt-4.1"))
    }

    @Test
    fun saveGatewayConfig_resetsWireProtocolOnOriginChangeUnlessExplicitlyProvided() {
        val tempRoot = Files.createTempDirectory("osmat-wire-reset-").toFile()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))

            store.saveGatewayConfig(
                apiBaseUrl = "https://api.anthropic.com",
                apiKey = "sk-test-anthropic-1",
                wireProtocol = "messages",
                defaultModel = "claude-sonnet-4-5",
            )
            assertEquals("messages", store.getGatewayConfig().wireProtocol)

            // Same-origin update without wireProtocol preserves stored override
            store.saveGatewayConfig(
                apiBaseUrl = "https://api.anthropic.com/v1",
                defaultModel = "claude-opus-4-6",
            )
            assertEquals("messages", store.getGatewayConfig().wireProtocol)

            // Switching to a new origin without wireProtocol resets to DEFAULT_WIRE_PROTOCOL
            store.saveGatewayConfig(
                apiBaseUrl = "https://gateway.example.test/v1",
                apiKey = "sk-test-gateway-2",
            )
            assertEquals(SecureConfigStore.DEFAULT_WIRE_PROTOCOL, store.getGatewayConfig().wireProtocol)

            // Switching to another origin with an explicit wireProtocol honors the new protocol
            store.saveGatewayConfig(
                apiBaseUrl = "https://generativelanguage.googleapis.com",
                wireProtocol = "gemini",
            )
            assertEquals("gemini", store.getGatewayConfig().wireProtocol)

            // Switching origin with blank wireProtocol also resets to DEFAULT_WIRE_PROTOCOL
            store.saveGatewayConfig(
                apiBaseUrl = "https://other.example.test/v1",
                wireProtocol = "   ",
            )
            assertEquals(SecureConfigStore.DEFAULT_WIRE_PROTOCOL, store.getGatewayConfig().wireProtocol)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun onDeviceAgentRunner_resolvesProtocolByModelAndIsolatesCrossOriginOverride() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-runner-proto-").toFile()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            val captured = AtomicReference<PhoneDirectWireClient.AgentWireRequest?>()
            val stubWire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome {
                    captured.set(request)
                    return AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "ok")
                }
            }
            val runner = OnDeviceAgentRunner(null, stubWire, store, EmbeddedPosixShell(File(tempRoot, "ws")), null, null)

            // 1. Multi-protocol gateway with default stored protocol infers MESSAGES for Claude
            store.saveGatewayConfig(
                apiBaseUrl = "https://gateway.example.test/v1",
                apiKey = "sk-test-gw",
                defaultModel = "anthropic/claude-sonnet-4-5",
            )
            val claudeSummary = runner.runStreaming(OnDeviceAgentRunner.AgentRunParams("r1", "s1", "hello")) { _, _ -> }
            assertTrue(claudeSummary.ok)
            assertEquals(WireProtocol.MESSAGES, captured.get()?.protocol)

            // 2. Stored non-default protocol ("messages") is ignored when per-request apiBaseUrl changes origin
            store.saveGatewayConfig(
                apiBaseUrl = "https://api.anthropic.com",
                apiKey = "sk-test-anthropic",
                wireProtocol = "messages",
                defaultModel = "claude-sonnet-4-5",
            )
            val geminiSummary = runner.runStreaming(
                OnDeviceAgentRunner.AgentRunParams(
                    runId = "r2",
                    sessionId = "s2",
                    prompt = "hello",
                    apiBaseUrl = "https://generativelanguage.googleapis.com",
                    apiKey = "sk-test-gemini",
                    modelId = "google/gemini-2.5-pro",
                ),
            ) { _, _ -> }
            assertTrue(geminiSummary.ok)
            assertEquals(WireProtocol.GEMINI, captured.get()?.protocol)
            assertEquals("sk-test-gemini", captured.get()?.apiKey)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun loopbackV1Runs_resolvesDirectHostsModelFamiliesAndCrossOriginOverrides() {
        val tempRoot = Files.createTempDirectory("osmat-loopback-proto-").toFile()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            val captured = AtomicReference<PhoneDirectWireClient.WireTurnRequest?>()
            val stubWire = object : PhoneDirectWireClient() {
                override fun streamTurn(request: WireTurnRequest, onDelta: (String) -> Unit): WireTurnOutcome {
                    captured.set(request)
                    return WireTurnOutcome(ok = true, statusCode = 200, protocol = request.protocol, fullText = "ok")
                }
            }

            LoopbackControlServer(
                requestedPort = 0,
                wireClient = stubWire,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws").apply { mkdirs() }),
                authToken = "loopback-test-token",
            ).use { server ->
                val port = server.start()

                // 1. Direct Anthropic URL under default chat_completions resolves to MESSAGES
                store.saveGatewayConfig(
                    apiBaseUrl = "https://api.anthropic.com",
                    apiKey = "sk-test-anthropic",
                    defaultModel = "claude-sonnet-4-5",
                )
                val anthropicResp = postV1Runs(port, """{"prompt":"hi"}""")
                assertTrue(anthropicResp.startsWith("HTTP/1.1 200 "))
                assertEquals(WireProtocol.MESSAGES, captured.get()?.protocol)

                // 2. Direct Gemini URL under default chat_completions resolves to GEMINI
                store.saveGatewayConfig(
                    apiBaseUrl = "https://generativelanguage.googleapis.com",
                    apiKey = "sk-test-gemini",
                    defaultModel = "gemini-2.5-pro",
                )
                val geminiResp = postV1Runs(port, """{"prompt":"hi"}""")
                assertTrue(geminiResp.startsWith("HTTP/1.1 200 "))
                assertEquals(WireProtocol.GEMINI, captured.get()?.protocol)

                // 3. Cross-origin per-request apiBaseUrl ignores stored non-default wireProtocol and infers RESPONSES for gpt-5
                store.saveGatewayConfig(
                    apiBaseUrl = "https://api.anthropic.com",
                    apiKey = "sk-test-anthropic",
                    wireProtocol = "messages",
                    defaultModel = "claude-sonnet-4-5",
                )
                val gpt5Resp = postV1Runs(
                    port,
                    """{"prompt":"hi","apiBaseUrl":"https://gateway.example.test/v1","apiKey":"sk-test-gw","modelId":"gpt-5"}""",
                )
                assertTrue(gpt5Resp.startsWith("HTTP/1.1 200 "))
                assertEquals(WireProtocol.RESPONSES, captured.get()?.protocol)
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    private fun postV1Runs(port: Int, jsonBody: String): String {
        val bodyBytes = jsonBody.toByteArray(StandardCharsets.UTF_8)
        Socket(InetAddress.getByName("127.0.0.1"), port).use { sock ->
            sock.soTimeout = 5_000
            val req = "POST /v1/runs HTTP/1.1\r\n" +
                "Host: 127.0.0.1:$port\r\n" +
                "X-Osmat-Token: loopback-test-token\r\n" +
                "Content-Type: application/json\r\n" +
                "Content-Length: ${bodyBytes.size}\r\n" +
                "Connection: close\r\n\r\n"
            sock.getOutputStream().write(req.toByteArray(StandardCharsets.UTF_8))
            sock.getOutputStream().write(bodyBytes)
            sock.getOutputStream().flush()
            return sock.getInputStream().readBytes().toString(StandardCharsets.UTF_8)
        }
    }
}
