package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentMessage
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentWireRequest
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.WireProtocol
import dev.tanner.osmat.keepalive.PhoneWireGeminiAndPayloads
import dev.tanner.osmat.magpie.MagpieCloudGatewayClient
import dev.tanner.osmat.magpie.MagpieModelProbeSupport
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.URI
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Regression tests for Android wire cancellation propagation, abort-hook non-retry latch,
 * bounded errorStream reads, Bearer & CF-Access-Client-Secret redaction, OpenRouter model
 * probe normalization, Gemini thinking budgets, and Gemini `[DONE]` EOF enforcement.
 *
 * Author: Tanner
 */
class AndroidWireCancelRedactionGeminiParityTest {

    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun onDeviceAgentRunner_propagatesCoroutineJobCancellationToWireClient() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-cancel-job-").toFile()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            store.saveGatewayConfig(
                apiBaseUrl = "https://gateway.example.test/v1",
                apiKey = "sk-test-cancel",
                defaultModel = "gpt-4.1",
            )
            val enteredWire = CountDownLatch(1)
            val observedCancelled = AtomicBoolean(false)
            val stubWire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome {
                    enteredWire.countDown()
                    val deadline = System.currentTimeMillis() + 3_000L
                    while (System.currentTimeMillis() < deadline) {
                        if (request.isCancelled?.invoke() == true) {
                            observedCancelled.set(true)
                            return AgentWireOutcome(false, 0, request.protocol, stopReason = "cancelled", errorMessage = "Wire request cancelled.")
                        }
                        Thread.sleep(10L)
                    }
                    return AgentWireOutcome(true, 200, request.protocol, text = "should-not-finish")
                }
            }
            val runner = OnDeviceAgentRunner(null, stubWire, store, EmbeddedPosixShell(File(tempRoot, "ws")), null, null)
            val job = launch(Dispatchers.Default) {
                runner.runStreaming(
                    params = OnDeviceAgentRunner.AgentRunParams("r_cancel", "s_cancel", "hello"),
                    runControl = OnDeviceAgentRunner.AgentRunControl(isCancelled = { false }),
                ) { _, _ -> }
            }
            assertTrue("Wire client should be entered", enteredWire.await(3, TimeUnit.SECONDS))
            job.cancel()
            job.join()
            assertTrue("isCancelled lambda passed to wire client must observe coroutine Job cancellation", observedCancelled.get())
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun phoneDirectWireClient_abortHookPreventsPostRetryAndNormal503StillRetries() {
        val abortHits = AtomicInteger(0)
        val serverEntered = CountDownLatch(1)
        val releaseServer = CountDownLatch(1)
        val abortServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            abortServer.createContext("/") { ex ->
                abortHits.incrementAndGet()
                serverEntered.countDown()
                releaseServer.await(3, TimeUnit.SECONDS)
                runCatching { ex.close() }
            }
            abortServer.start()

            val abortHookRef = AtomicReference<(() -> Unit)?>(null)
            val hookRegistered = CountDownLatch(1)
            val wire = PhoneDirectWireClient(connectTimeoutMs = 3_000, readTimeoutMs = 5_000)
            val outcomeRef = AtomicReference<PhoneDirectWireClient.AgentWireOutcome?>(null)
            val worker = Thread {
                val res = wire.streamAgentTurn(
                    AgentWireRequest(
                        baseUrl = "http://127.0.0.1:${abortServer.address.port}/v1",
                        apiKey = "sk-abort-test",
                        modelId = "gpt-4.1",
                        messages = listOf(AgentMessage.User("abort me")),
                        protocol = WireProtocol.CHAT_COMPLETIONS,
                        isCancelled = { false },
                        onAbortableConnection = { hook ->
                            if (hook != null) {
                                abortHookRef.set(hook)
                                hookRegistered.countDown()
                            }
                        },
                    ),
                )
                outcomeRef.set(res)
            }
            worker.start()
            assertTrue(hookRegistered.await(3, TimeUnit.SECONDS))
            assertTrue(serverEntered.await(3, TimeUnit.SECONDS))
            abortHookRef.get()?.invoke()
            worker.join(4_000L)
            assertFalse("Worker thread should finish promptly after abortHook", worker.isAlive)
            val outcome = outcomeRef.get()
            assertNotNull(outcome)
            assertFalse(outcome!!.ok)
            assertEquals("cancelled", outcome.stopReason)
            assertEquals("Aborted POST must not be retried", 1, abortHits.get())
        } finally {
            releaseServer.countDown()
            abortServer.stop(0)
        }

        // Verify non-aborted retryable 503 still retries and succeeds on attempt 2
        val retryHits = AtomicInteger(0)
        val retryServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            retryServer.createContext("/") { ex ->
                val n = retryHits.incrementAndGet()
                if (n == 1) {
                    val body = "temporarily unavailable".toByteArray(StandardCharsets.UTF_8)
                    ex.responseHeaders.add("Retry-After", "0")
                    ex.sendResponseHeaders(503, body.size.toLong())
                    ex.responseBody.use { it.write(body) }
                } else {
                    val sse = "data: {\"choices\":[{\"delta\":{\"content\":\"recovered\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"
                    val bytes = sse.toByteArray(StandardCharsets.UTF_8)
                    ex.responseHeaders.add("Content-Type", "text/event-stream; charset=utf-8")
                    ex.sendResponseHeaders(200, bytes.size.toLong())
                    ex.responseBody.use { it.write(bytes) }
                }
            }
            retryServer.start()
            val wire = PhoneDirectWireClient(connectTimeoutMs = 3_000, readTimeoutMs = 5_000)
            val outcome = wire.streamAgentTurn(
                AgentWireRequest(
                    baseUrl = "http://127.0.0.1:${retryServer.address.port}/v1",
                    apiKey = "sk-retry-test",
                    modelId = "gpt-4.1",
                    messages = listOf(AgentMessage.User("retry me")),
                    protocol = WireProtocol.CHAT_COMPLETIONS,
                ),
            )
            assertTrue(outcome.ok)
            assertEquals("recovered", outcome.text)
            assertEquals(2, retryHits.get())
        } finally {
            retryServer.stop(0)
        }
    }

    @Test
    fun readBoundedErrorText_capsLargeErrorBodyAndGuardsIoExceptions() {
        val url = URI.create("http://127.0.0.1/test").toURL()
        val largeConn = object : HttpURLConnection(url) {
            override fun disconnect() {}
            override fun usingProxy(): Boolean = false
            override fun connect() {}
            override fun getErrorStream(): InputStream =
                ByteArrayInputStream("E".repeat(16_384).toByteArray(StandardCharsets.UTF_8))
        }
        val bounded = PhoneWireGeminiAndPayloads.readBoundedErrorText(largeConn)
        assertEquals(PhoneWireGeminiAndPayloads.ERROR_STREAM_MAX_CHARS, bounded.length)

        val throwingConn = object : HttpURLConnection(url) {
            override fun disconnect() {}
            override fun usingProxy(): Boolean = false
            override fun connect() {}
            override fun getErrorStream(): InputStream = object : InputStream() {
                override fun read(): Int = throw IOException("error stream reset")
            }
        }
        assertEquals("", PhoneWireGeminiAndPayloads.readBoundedErrorText(throwingConn))

        val nullConn = object : HttpURLConnection(url) {
            override fun disconnect() {}
            override fun usingProxy(): Boolean = false
            override fun connect() {}
            override fun getErrorStream(): InputStream? = null
        }
        assertEquals("", PhoneWireGeminiAndPayloads.readBoundedErrorText(nullConn))

        // End-to-end HTTP 500 with large body + Bearer token returns redacted bounded error without retry
        val hits = AtomicInteger(0)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            server.createContext("/") { ex ->
                hits.incrementAndGet()
                val body = ("Upstream failed Authorization: Bearer sk-leak-987654321 " + "X".repeat(12_000))
                    .toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(500, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            server.start()
            val wire = PhoneDirectWireClient()
            val out = wire.streamAgentTurn(
                AgentWireRequest(
                    baseUrl = "http://127.0.0.1:${server.address.port}/v1",
                    apiKey = "sk-other-key",
                    modelId = "gpt-4.1",
                    messages = listOf(AgentMessage.User("ping")),
                    protocol = WireProtocol.CHAT_COMPLETIONS,
                ),
            )
            assertFalse(out.ok)
            assertEquals(500, out.statusCode)
            assertEquals(1, hits.get())
            val msg = out.errorMessage.orEmpty()
            assertFalse("Bearer token must be redacted", msg.contains("sk-leak-987654321"))
            assertTrue("Expected Bearer *** in error message: $msg", msg.contains("Bearer ***"))
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun secretRedaction_masksBearerAndCloudflareAccessSecretAcrossWireAndProbe() {
        val wire = PhoneDirectWireClient()
        val wireRedacted = wire.redactErrorText(
            rawMessage = "Auth failed: Bearer sk-live-secret99 and bearer\tlower_tok_123 and CF-Access-Client-Secret: cf_hdr_secret_456",
            secretToRedact = null,
        )
        assertFalse(wireRedacted.contains("sk-live-secret99"))
        assertFalse(wireRedacted.contains("lower_tok_123"))
        assertFalse(wireRedacted.contains("cf_hdr_secret_456"))
        assertTrue(wireRedacted.contains("Bearer ***"))
        assertTrue(wireRedacted.contains("bearer\t***"))
        assertTrue(wireRedacted.contains("CF-Access-Client-Secret: ***"))

        val probeDetail = MagpieModelProbeSupport.extractSafeErrorDetail(
            json = json,
            raw = """{"error":{"message":"Rejected bearer tok_probe_777 with CF-Access-Client-Secret=cf_probe_888"}}""",
            secretToRedact = "",
        )
        assertFalse(probeDetail.contains("tok_probe_777"))
        assertFalse(probeDetail.contains("cf_probe_888"))
        assertTrue(probeDetail.contains("bearer ***"))
        assertTrue(probeDetail.contains("CF-Access-Client-Secret=***"))

        val probeFailure = MagpieModelProbeSupport.formatModelProbeFailure(
            json = json,
            endpointUrl = "https://gw.example.test/v1/models",
            res = MagpieCloudGatewayClient.GatewayCallResult(
                ok = false,
                status = 401,
                bodyJson = "",
                rawText = "Invalid Authorization: Bearer sk-header-leak-111; CF-Access-Client-Secret: cf-header-leak-222",
            ),
            secretToRedact = "",
        )
        assertFalse(probeFailure.contains("sk-header-leak-111"))
        assertFalse(probeFailure.contains("cf-header-leak-222"))
        assertTrue(probeFailure.contains("Bearer ***"))
        assertTrue(probeFailure.contains("CF-Access-Client-Secret: ***"))
    }

    @Test
    fun magpieModelProbeSupport_extractChatModelsArrayOpenRouterAndGeminiParity() {
        val rawPayload = """
            {
              "data": [
                {
                  "name": "Models/gemini-2.5-pro",
                  "displayName": "Gemini 2.5 Pro",
                  "provider": "google"
                },
                {
                  "id": "openrouter/image-only",
                  "architecture": { "output_modalities": ["image"] },
                  "displayName": "Image Only",
                  "provider": "stability"
                },
                {
                  "id": "openrouter/omni-chat",
                  "architecture": { "output_modalities": ["text", "image"] },
                  "displayName": "Omni Chat",
                  "provider": "openai"
                },
                {
                  "id": "custom/chat-no-modalities",
                  "display_name": "Existing Display",
                  "displayName": "Ignored Display",
                  "owned_by": "existing-owner",
                  "provider": "ignored-provider"
                },
                {
                  "id": "text-embedding-3-large"
                }
              ]
            }
        """.trimIndent()

        val models = MagpieModelProbeSupport.extractChatModelsArray(json, rawPayload)
        assertNotNull(models)
        val byId = models!!.associate { it.jsonObject["id"]!!.jsonPrimitive.content to it.jsonObject }
        assertEquals(
            setOf("gemini-2.5-pro", "openrouter/omni-chat", "custom/chat-no-modalities"),
            byId.keys,
        )
        assertEquals("Gemini 2.5 Pro", byId["gemini-2.5-pro"]!!["display_name"]?.jsonPrimitive?.content)
        assertEquals("google", byId["gemini-2.5-pro"]!!["owned_by"]?.jsonPrimitive?.content)
        assertEquals("Omni Chat", byId["openrouter/omni-chat"]!!["display_name"]?.jsonPrimitive?.content)
        assertEquals("openai", byId["openrouter/omni-chat"]!!["owned_by"]?.jsonPrimitive?.content)
        assertEquals("Existing Display", byId["custom/chat-no-modalities"]!!["display_name"]?.jsonPrimitive?.content)
        assertEquals("existing-owner", byId["custom/chat-no-modalities"]!!["owned_by"]?.jsonPrimitive?.content)
    }

    @Test
    fun resolveThinkingBudget_alignsGeminiMinimalAndLowWhileKeepingMessagesUnchanged() {
        assertEquals(512, OnDeviceAgentHelpers.resolveThinkingBudget("minimal", WireProtocol.GEMINI, "google/gemini-2.5-pro"))
        assertEquals(1024, OnDeviceAgentHelpers.resolveThinkingBudget("low", WireProtocol.GEMINI, "google/gemini-2.5-pro"))
        assertEquals(4096, OnDeviceAgentHelpers.resolveThinkingBudget("medium", WireProtocol.GEMINI, "google/gemini-2.5-pro"))
        assertEquals(8192, OnDeviceAgentHelpers.resolveThinkingBudget("high", WireProtocol.GEMINI, "google/gemini-2.5-pro"))
        assertEquals(16384, OnDeviceAgentHelpers.resolveThinkingBudget("xhigh", WireProtocol.GEMINI, "google/gemini-2.5-pro"))

        assertEquals(0, OnDeviceAgentHelpers.resolveThinkingBudget("minimal", WireProtocol.MESSAGES, "anthropic/claude-sonnet-4-5"))
        assertEquals(2048, OnDeviceAgentHelpers.resolveThinkingBudget("low", WireProtocol.MESSAGES, "anthropic/claude-sonnet-4-5"))
        assertEquals(4096, OnDeviceAgentHelpers.resolveThinkingBudget("medium", WireProtocol.MESSAGES, "anthropic/claude-sonnet-4-5"))
        assertEquals(8192, OnDeviceAgentHelpers.resolveThinkingBudget("high", WireProtocol.MESSAGES, "anthropic/claude-sonnet-4-5"))
        assertEquals(16384, OnDeviceAgentHelpers.resolveThinkingBudget("xhigh", WireProtocol.MESSAGES, "anthropic/claude-sonnet-4-5"))
    }

    @Test
    fun geminiSse_requiresRealFinishReasonEvenWhenDoneMarkerPresent() {
        val wire = PhoneDirectWireClient()

        // 1. Single-line [DONE] without finishReason must fail as Unexpected EOF
        val truncatedSingle = listOf(
            """data: {"candidates":[{"content":{"parts":[{"text":"partial answer"}]}}]}""",
            """data: [DONE]""",
        ).joinToString("\n\n") + "\n\n"
        val resSingle = wire.parseSsePayloadForTest(truncatedSingle, WireProtocol.GEMINI)
        assertFalse(resSingle.ok)
        assertEquals("error", resSingle.stopReason)
        assertTrue(resSingle.errorMessage.orEmpty().contains("finishReason"))

        // 2. Multi-line data frame with [DONE] without finishReason must also fail
        val truncatedMulti = """
            data: {"candidates":[{"content":{"parts":[{"text":"partial"}]}}]}
            data: [DONE]

        """.trimIndent()
        val resMulti = wire.parseSsePayloadForTest(truncatedMulti, WireProtocol.GEMINI)
        assertFalse(resMulti.ok)
        assertEquals("error", resMulti.stopReason)
        assertTrue(resMulti.errorMessage.orEmpty().contains("finishReason"))

        // 3. Valid finishReason followed by [DONE] remains ok = true
        val validWithDone = listOf(
            """data: {"candidates":[{"content":{"parts":[{"text":"hello"}]},"finishReason":"STOP"}]}""",
            """data: [DONE]""",
        ).joinToString("\n\n") + "\n\n"
        val resValid = wire.parseSsePayloadForTest(validWithDone, WireProtocol.GEMINI)
        assertTrue(resValid.ok)
        assertEquals("end_turn", resValid.stopReason)
        assertEquals("hello", resValid.text)
    }
}
