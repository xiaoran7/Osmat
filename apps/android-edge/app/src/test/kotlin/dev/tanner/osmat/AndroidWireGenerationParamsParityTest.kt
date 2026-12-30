package dev.tanner.osmat

import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentMessage
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentWireOutcome
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentWireRequest
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.WireProtocol
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.WireTurnOutcome
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.WireTurnRequest
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.double
import kotlinx.serialization.json.int
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.HttpURLConnection
import java.net.URI
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Unit tests verifying Android phone-direct wire generationParams parity with
 * `packages/plugins/src/wire-generation-params.ts`:
 * - Nullable `maxOutputTokens` omission on OpenAI Responses, Chat Completions, and non-thinking Gemini
 * - Anthropic & Gemini `modelMaxOut` and thinking-budget clamping
 * - `/v1/sessions` PATCH, `/v1/runs/stream`, and `/v1/runs` forwarding and validation
 *
 * Author: Tanner
 */
class AndroidWireGenerationParamsParityTest {

    private val wire = PhoneDirectWireClient()
    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun omits4096CapWhenMaxOutputTokensIsNullOnOpenAiAndNonThinkingGemini() {
        val responses = json.parseToJsonElement(
            wire.buildAgentPayload(
                AgentWireRequest(
                    baseUrl = "https://api.openai.com",
                    apiKey = "sk-test",
                    modelId = "o3-mini",
                    messages = listOf(AgentMessage.User("reason deeply")),
                    protocol = WireProtocol.RESPONSES,
                ),
            ),
        ).jsonObject
        assertFalse("OpenAI Responses must omit max_output_tokens when unset", responses.containsKey("max_output_tokens"))
        assertFalse(responses.containsKey("temperature"))
        assertFalse(responses.containsKey("top_p"))

        val chatReasoning = json.parseToJsonElement(
            wire.buildAgentPayload(
                AgentWireRequest(
                    baseUrl = "https://api.openai.com",
                    apiKey = "sk-test",
                    modelId = "gpt-5",
                    messages = listOf(AgentMessage.User("reason")),
                    protocol = WireProtocol.CHAT_COMPLETIONS,
                ),
            ),
        ).jsonObject
        assertFalse("OpenAI Chat Completions must omit max_completion_tokens when unset", chatReasoning.containsKey("max_completion_tokens"))
        assertFalse(chatReasoning.containsKey("max_tokens"))

        val chatStandard = json.parseToJsonElement(
            wire.buildRequestPayload(
                WireTurnRequest(
                    baseUrl = "https://api.openai.com",
                    apiKey = "sk-test",
                    modelId = "gpt-4o",
                    prompt = "hello",
                    protocol = WireProtocol.CHAT_COMPLETIONS,
                ),
            ),
        ).jsonObject
        assertFalse("WireTurnRequest with null maxOutputTokens must omit max_tokens", chatStandard.containsKey("max_tokens"))

        val geminiNonThinking = json.parseToJsonElement(
            wire.buildAgentPayload(
                AgentWireRequest(
                    baseUrl = "https://generativelanguage.googleapis.com",
                    apiKey = "gm-test",
                    modelId = "gemini-2.5-pro",
                    messages = listOf(AgentMessage.User("hi")),
                    protocol = WireProtocol.GEMINI,
                ),
            ),
        ).jsonObject
        assertFalse("Non-thinking Gemini with all unset params must omit generationConfig", geminiNonThinking.containsKey("generationConfig"))

        val geminiTempOnly = json.parseToJsonElement(
            wire.buildAgentPayload(
                AgentWireRequest(
                    baseUrl = "https://generativelanguage.googleapis.com",
                    apiKey = "gm-test",
                    modelId = "gemini-2.5-pro",
                    messages = listOf(AgentMessage.User("hi")),
                    protocol = WireProtocol.GEMINI,
                    temperature = 0.3,
                ),
            ),
        ).jsonObject
        val genCfg = geminiTempOnly["generationConfig"]!!.jsonObject
        assertEquals(0.3, genCfg["temperature"]!!.jsonPrimitive.double, 1e-6)
        assertFalse("Non-thinking Gemini must omit maxOutputTokens when unset", genCfg.containsKey("maxOutputTokens"))
    }

    @Test
    fun clampsAnthropicAndGeminiModelMaxOutAndThinkingBudgets() {
        // Anthropic: unset maxOutputTokens defaults to min(modelMaxOut, 8192).
        val anthropicDefault = json.parseToJsonElement(
            wire.buildAgentPayload(
                AgentWireRequest(
                    baseUrl = "https://api.anthropic.com",
                    apiKey = "sk-test",
                    modelId = "claude-sonnet-4-5",
                    messages = listOf(AgentMessage.User("hi")),
                    protocol = WireProtocol.MESSAGES,
                ),
            ),
        ).jsonObject
        assertEquals(8192, anthropicDefault["max_tokens"]!!.jsonPrimitive.int)

        // Anthropic: safeMaxTokens <= 1024 disables thinking and restores sampling params.
        val anthropicDisabledThinking = json.parseToJsonElement(
            wire.buildAgentPayload(
                AgentWireRequest(
                    baseUrl = "https://api.anthropic.com",
                    apiKey = "sk-test",
                    modelId = "claude-sonnet-4-5",
                    messages = listOf(AgentMessage.User("hi")),
                    protocol = WireProtocol.MESSAGES,
                    reasoningEffort = "high",
                    modelMaxOutputTokens = 1024,
                    temperature = 0.5,
                    topP = 0.9,
                ),
            ),
        ).jsonObject
        assertEquals(1024, anthropicDisabledThinking["max_tokens"]!!.jsonPrimitive.int)
        assertFalse("safeMaxTokens <= 1024 must disable thinking", anthropicDisabledThinking.containsKey("thinking"))
        assertEquals(0.5, anthropicDisabledThinking["temperature"]!!.jsonPrimitive.double, 1e-6)
        assertEquals(0.9, anthropicDisabledThinking["top_p"]!!.jsonPrimitive.double, 1e-6)

        // Anthropic: budgetTokens >= safeMaxTokens clamps to max(1024, safeMaxTokens - 1024).
        val anthropicClampedBudget = json.parseToJsonElement(
            wire.buildAgentPayload(
                AgentWireRequest(
                    baseUrl = "https://api.anthropic.com",
                    apiKey = "sk-test",
                    modelId = "claude-sonnet-4-5",
                    messages = listOf(AgentMessage.User("hi")),
                    protocol = WireProtocol.MESSAGES,
                    reasoningEffort = "high", // 8192
                    modelMaxOutputTokens = 4096,
                ),
            ),
        ).jsonObject
        assertEquals(4096, anthropicClampedBudget["max_tokens"]!!.jsonPrimitive.int)
        assertEquals(
            3072,
            anthropicClampedBudget["thinking"]!!.jsonObject["budget_tokens"]!!.jsonPrimitive.int,
        )

        // Gemini: maxOutputTokens <= 1024 disables thinkingConfig.
        val geminiDisabledThinking = json.parseToJsonElement(
            wire.buildAgentPayload(
                AgentWireRequest(
                    baseUrl = "https://generativelanguage.googleapis.com",
                    apiKey = "gm-test",
                    modelId = "gemini-2.5-pro",
                    messages = listOf(AgentMessage.User("hi")),
                    protocol = WireProtocol.GEMINI,
                    reasoningEffort = "high",
                    modelMaxOutputTokens = 1024,
                ),
            ),
        ).jsonObject
        val gemDisabledCfg = geminiDisabledThinking["generationConfig"]!!.jsonObject
        assertEquals(1024, gemDisabledCfg["maxOutputTokens"]!!.jsonPrimitive.int)
        assertFalse("Gemini maxOutputTokens <= 1024 must omit thinkingConfig", gemDisabledCfg.containsKey("thinkingConfig"))

        // Gemini: thinkingBudget >= maxOutputTokens clamps to max(512, maxOutputTokens - 1024).
        val geminiClampedBudget = json.parseToJsonElement(
            wire.buildAgentPayload(
                AgentWireRequest(
                    baseUrl = "https://generativelanguage.googleapis.com",
                    apiKey = "gm-test",
                    modelId = "gemini-2.5-pro",
                    messages = listOf(AgentMessage.User("hi")),
                    protocol = WireProtocol.GEMINI,
                    reasoningEffort = "high", // 8192
                    modelMaxOutputTokens = 1280,
                ),
            ),
        ).jsonObject
        val gemClampedCfg = geminiClampedBudget["generationConfig"]!!.jsonObject
        assertEquals(1280, gemClampedCfg["maxOutputTokens"]!!.jsonPrimitive.int)
        assertEquals(
            512,
            gemClampedCfg["thinkingConfig"]!!.jsonObject["thinkingBudget"]!!.jsonPrimitive.int,
        )

        // OpenAI Responses & Chat Completions clamp requested maxOutputTokens to modelMaxOutputTokens.
        val responsesClamped = json.parseToJsonElement(
            wire.buildAgentPayload(
                AgentWireRequest(
                    baseUrl = "https://api.openai.com",
                    apiKey = "sk-test",
                    modelId = "gpt-4o",
                    messages = listOf(AgentMessage.User("hi")),
                    protocol = WireProtocol.RESPONSES,
                    maxOutputTokens = 32768,
                    modelMaxOutputTokens = 16384,
                ),
            ),
        ).jsonObject
        assertEquals(16384, responsesClamped["max_output_tokens"]!!.jsonPrimitive.int)
    }

    @Test
    fun loopbackRoutesPersistPatchAndForwardGenerationParams() {
        val tempRoot = Files.createTempDirectory("osmat-genparams-routes-").toFile()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:3425", apiKey = "k", defaultModel = "gpt-4o")
            val capturedAgent = CopyOnWriteArrayList<AgentWireRequest>()
            val capturedSingle = CopyOnWriteArrayList<WireTurnRequest>()
            val stubWire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome {
                    capturedAgent.add(request)
                    onTextDelta("ok")
                    return AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "ok")
                }

                override fun streamTurn(request: WireTurnRequest, onDelta: (String) -> Unit): WireTurnOutcome {
                    capturedSingle.add(request)
                    onDelta("single-ok")
                    return WireTurnOutcome(ok = true, statusCode = 200, protocol = request.protocol, fullText = "single-ok")
                }
            }

            LoopbackControlServer(
                requestedPort = 0,
                configStore = store,
                wireClient = stubWire,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
            ).use { server ->
                server.start()
                val base = "http://127.0.0.1:${server.boundPort}"

                // 1. Create session + PATCH generationParams + reject invalid generationParams.
                val createRes = httpRequest("POST", "$base/v1/sessions", """{"id":"sess-gen","title":"Gen"}""")
                assertEquals(200, createRes.first)

                val invalidPatch = httpRequest("PATCH", "$base/v1/sessions/sess-gen", """{"generationParams":{"temperature":3.5}}""")
                assertEquals(400, invalidPatch.first)
                assertTrue(invalidPatch.second.contains("invalid_generation_params"))

                val patchRes = httpRequest(
                    "PATCH",
                    "$base/v1/sessions/sess-gen",
                    """{"generationParams":{"temperature":0.4,"topP":0.8,"maxOutputTokens":2048}}""",
                )
                assertEquals(200, patchRes.first)
                val patchedSession = json.parseToJsonElement(patchRes.second).jsonObject["session"]!!.jsonObject
                val gp = patchedSession["generationParams"]!!.jsonObject
                assertEquals(0.4, gp["temperature"]!!.jsonPrimitive.double, 1e-6)
                assertEquals(0.8, gp["topP"]!!.jsonPrimitive.double, 1e-6)
                assertEquals(2048, gp["maxOutputTokens"]!!.jsonPrimitive.int)

                // 2. /v1/runs/stream inherits session generationParams when omitted.
                val stream1 = httpRequest(
                    "POST",
                    "$base/v1/runs/stream",
                    """{"sessionId":"sess-gen","prompt":"use session params","modelId":"gpt-4o","modelMaxOutputTokens":16384}""",
                )
                assertEquals(200, stream1.first)
                assertEquals(1, capturedAgent.size)
                assertEquals(0.4, capturedAgent[0].temperature!!, 1e-6)
                assertEquals(0.8, capturedAgent[0].topP!!, 1e-6)
                assertEquals(2048, capturedAgent[0].maxOutputTokens)
                assertEquals(16384, capturedAgent[0].modelMaxOutputTokens)

                // 3. /v1/runs/stream with explicit per-run generationParams overrides session.
                val stream2 = httpRequest(
                    "POST",
                    "$base/v1/runs/stream",
                    """{"sessionId":"sess-gen","prompt":"override","modelId":"o3-mini","generationParams":{"temperature":0.2}}""",
                )
                assertEquals(200, stream2.first)
                assertEquals(2, capturedAgent.size)
                assertEquals(0.2, capturedAgent[1].temperature!!, 1e-6)
                assertNull(capturedAgent[1].topP)
                assertNull(capturedAgent[1].maxOutputTokens)

                // 4. Single-turn /v1/runs forwards generationParams and modelMaxOutputTokens.
                val singleRes = httpRequest(
                    "POST",
                    "$base/v1/runs",
                    """{"prompt":"single","modelId":"gpt-4o","generationParams":{"temperature":0.6,"topP":0.9,"maxOutputTokens":1500},"modelMaxOutputTokens":8192}""",
                )
                assertEquals(200, singleRes.first)
                assertEquals(1, capturedSingle.size)
                assertEquals(0.6, capturedSingle[0].temperature!!, 1e-6)
                assertEquals(0.9, capturedSingle[0].topP!!, 1e-6)
                assertEquals(1500, capturedSingle[0].maxOutputTokens)
                assertEquals(8192, capturedSingle[0].modelMaxOutputTokens)

                // 5. Clearing generationParams via PATCH null removes it cleanly.
                val clearRes = httpRequest("PATCH", "$base/v1/sessions/sess-gen", """{"generationParams":null}""")
                assertEquals(200, clearRes.first)
                val clearedSession = json.parseToJsonElement(clearRes.second).jsonObject["session"]!!.jsonObject
                assertFalse(clearedSession.containsKey("generationParams"))
                assertNull(store.getSession("sess-gen")?.generationParams)
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    private fun httpRequest(method: String, url: String, body: String): Pair<Int, String> {
        val conn = URI.create(url).toURL().openConnection() as HttpURLConnection
        conn.requestMethod = if (method == "PATCH") "POST" else method
        if (method == "PATCH") {
            conn.setRequestProperty("X-HTTP-Method-Override", "PATCH")
            // Use raw socket for true HTTP PATCH since HttpURLConnection rejects PATCH on JDK.
            conn.disconnect()
            return rawHttpRequest(method, url, body)
        }
        conn.connectTimeout = 5_000
        conn.readTimeout = 10_000
        conn.doOutput = true
        conn.setRequestProperty("Content-Type", "application/json")
        conn.outputStream.use { it.write(body.toByteArray(StandardCharsets.UTF_8)) }
        val status = conn.responseCode
        val stream = if (status in 200..299) conn.inputStream else conn.errorStream
        val text = stream?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
        conn.disconnect()
        return status to text
    }

    private fun rawHttpRequest(method: String, url: String, body: String): Pair<Int, String> {
        val uri = URI.create(url)
        val payloadBytes = body.toByteArray(StandardCharsets.UTF_8)
        java.net.Socket(uri.host, uri.port).use { sock ->
            sock.soTimeout = 10_000
            val out = sock.getOutputStream()
            val reqHead = buildString {
                append("$method ${uri.rawPath} HTTP/1.1\r\n")
                append("Host: ${uri.host}:${uri.port}\r\n")
                append("Content-Type: application/json\r\n")
                append("Content-Length: ${payloadBytes.size}\r\n")
                append("Connection: close\r\n\r\n")
            }
            out.write(reqHead.toByteArray(StandardCharsets.UTF_8))
            out.write(payloadBytes)
            out.flush()
            val raw = sock.getInputStream().bufferedReader(StandardCharsets.UTF_8).readText()
            val splitIdx = raw.indexOf("\r\n\r\n")
            val head = if (splitIdx >= 0) raw.substring(0, splitIdx) else raw
            val respBody = if (splitIdx >= 0) raw.substring(splitIdx + 4) else ""
            val status = head.lineSequence().firstOrNull()?.split(" ")?.getOrNull(1)?.toIntOrNull() ?: 0
            return status to respBody
        }
    }
}
