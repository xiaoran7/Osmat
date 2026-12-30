package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.keepalive.LoopbackHttpSupport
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
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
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
    fun cancelledResponseReadDoesNotReopenDisconnectedConnection() {
        var reads = 0
        val connection = object : HttpURLConnection(URI.create("http://127.0.0.1/test").toURL()) {
            override fun disconnect() {}
            override fun usingProxy(): Boolean = false
            override fun connect() {}
            override fun getResponseCode(): Int {
                reads++
                throw IOException("disconnected")
            }
        }
        val failure = runCatching { LoopbackHttpSupport.readResponseCodeSafely(connection) { true } }.exceptionOrNull()
        assertTrue(failure is IOException)
        assertEquals(1, reads)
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
    fun explicitQuotaExhaustionDoesNotRetry() {
        val hits = AtomicInteger()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            server.createContext("/") { exchange ->
                hits.incrementAndGet()
                val body = """{"error":{"code":"insufficient_quota"}}""".toByteArray()
                exchange.responseHeaders.add("retry-after-ms", "1")
                exchange.sendResponseHeaders(429, body.size.toLong())
                exchange.responseBody.use { it.write(body) }
            }
            server.start()
            val result = PhoneDirectWireClient().streamAgentTurn(
                AgentWireRequest(
                    baseUrl = "http://127.0.0.1:${server.address.port}/v1",
                    apiKey = "test",
                    modelId = "gpt-4.1",
                    messages = listOf(AgentMessage.User("continue")),
                    protocol = WireProtocol.CHAT_COMPLETIONS,
                ),
            )
            assertFalse(result.ok)
            assertEquals(1, hits.get())
        } finally {
            server.stop(0)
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
        assertEquals(32768, OnDeviceAgentHelpers.resolveThinkingBudget("max", WireProtocol.GEMINI, "google/gemini-2.5-pro"))
        assertEquals(32768, OnDeviceAgentHelpers.resolveThinkingBudget("ultra", WireProtocol.GEMINI, "google/gemini-2.5-pro"))
        assertEquals(32768, OnDeviceAgentHelpers.resolveThinkingBudget("persistent", WireProtocol.GEMINI, "google/gemini-2.5-pro"))
        assertEquals(0, OnDeviceAgentHelpers.resolveThinkingBudget("none", WireProtocol.GEMINI, "google/gemini-2.5-pro"))
        assertEquals(0, OnDeviceAgentHelpers.resolveThinkingBudget("turbo", WireProtocol.GEMINI, "google/gemini-2.5-pro"))

        assertEquals(1024, OnDeviceAgentHelpers.resolveThinkingBudget("minimal", WireProtocol.MESSAGES, "anthropic/claude-sonnet-4-5"))
        assertEquals(2048, OnDeviceAgentHelpers.resolveThinkingBudget("low", WireProtocol.MESSAGES, "anthropic/claude-sonnet-4-5"))
        assertEquals(4096, OnDeviceAgentHelpers.resolveThinkingBudget("medium", WireProtocol.MESSAGES, "anthropic/claude-sonnet-4-5"))
        assertEquals(8192, OnDeviceAgentHelpers.resolveThinkingBudget("high", WireProtocol.MESSAGES, "anthropic/claude-sonnet-4-5"))
        assertEquals(16384, OnDeviceAgentHelpers.resolveThinkingBudget("xhigh", WireProtocol.MESSAGES, "anthropic/claude-sonnet-4-5"))
        assertEquals(32768, OnDeviceAgentHelpers.resolveThinkingBudget("max", WireProtocol.MESSAGES, "anthropic/claude-sonnet-4-5"))
        assertEquals(32768, OnDeviceAgentHelpers.resolveThinkingBudget("ultra", WireProtocol.MESSAGES, "anthropic/claude-sonnet-4-5"))
        assertEquals(32768, OnDeviceAgentHelpers.resolveThinkingBudget("persistent", WireProtocol.MESSAGES, "anthropic/claude-sonnet-4-5"))
        assertEquals(0, OnDeviceAgentHelpers.resolveThinkingBudget("none", WireProtocol.MESSAGES, "anthropic/claude-sonnet-4-5"))
        assertEquals(0, OnDeviceAgentHelpers.resolveThinkingBudget("turbo", WireProtocol.MESSAGES, "anthropic/claude-sonnet-4-5"))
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

    @Test
    fun sanitizeSchemaForGemini_preservesPropertyNamesNamedDefaultAdditionalPropertiesAndSchema() {
        val rawSchema = buildJsonObject {
            put("\$schema", "https://json-schema.org/draft/2020-12/schema")
            put("type", "object")
            put("additionalProperties", false)
            put(
                "properties",
                buildJsonObject {
                    put(
                        "default",
                        buildJsonObject {
                            put("type", "string")
                            put("default", "fallback_val")
                            put("additionalProperties", false)
                        },
                    )
                    put(
                        "additionalProperties",
                        buildJsonObject {
                            put("type", "boolean")
                            put("\$schema", "http://example.test/sub")
                        },
                    )
                    put(
                        "\$schema",
                        buildJsonObject {
                            put("type", "string")
                        },
                    )
                    put(
                        "nested",
                        buildJsonObject {
                            put("type", "object")
                            put("additionalProperties", false)
                            put(
                                "properties",
                                buildJsonObject {
                                    put("default", buildJsonObject { put("type", "integer"); put("default", 1) })
                                },
                            )
                        },
                    )
                },
            )
            put("required", buildJsonArray { add(kotlinx.serialization.json.JsonPrimitive("default")); add(kotlinx.serialization.json.JsonPrimitive("additionalProperties")) })
        }

        val sanitized = PhoneWireGeminiAndPayloads.sanitizeSchemaForGemini(rawSchema).jsonObject
        assertNull(sanitized["\$schema"])
        assertNull(sanitized["additionalProperties"])
        val props = sanitized["properties"]!!.jsonObject
        assertNotNull("Parameter named 'default' must be preserved", props["default"])
        assertNotNull("Parameter named 'additionalProperties' must be preserved", props["additionalProperties"])
        assertNotNull("Parameter named '\$schema' must be preserved", props["\$schema"])
        assertEquals("string", props["default"]!!.jsonObject["type"]!!.jsonPrimitive.content)
        assertNull("Schema-level 'default' keyword inside property must be stripped", props["default"]!!.jsonObject["default"])
        assertNull("Schema-level 'additionalProperties' inside property must be stripped", props["default"]!!.jsonObject["additionalProperties"])
        assertNull("Schema-level '\$schema' inside property must be stripped", props["additionalProperties"]!!.jsonObject["\$schema"])

        val nestedProps = props["nested"]!!.jsonObject["properties"]!!.jsonObject
        assertNull(props["nested"]!!.jsonObject["additionalProperties"])
        assertNotNull(nestedProps["default"])
        assertNull(nestedProps["default"]!!.jsonObject["default"])
    }

    @Test
    fun redactErrorText_masksExpandedSensitiveExtraHeadersEchoedPairsAndAuthSchemeTokens() {
        val wire = PhoneDirectWireClient()
        val extraHeaders = mapOf(
            "Authorization" to "Bearer raw_bearer_secret_1234",
            "Proxy-Authorization" to "Basic cHJveHk6c2VjcmV0OTk=",
            "Cookie" to "session_id=cookie_val_98765",
            "Set-Cookie" to "refresh=set_cookie_val_54321",
            "x-api-key" to "anth_key_abcdef",
            "x-goog-api-key" to "AIzaSyGeminiKey999",
            "api-key" to "azure_key_112233",
            "X-Custom-Token" to "custom_tok_778899",
            "X-Gateway-Password" to "gw_pass_445566",
            "X-Short-Key" to "12345",
            "X-Request-Id" to "req-visible-123456",
        )
        val raw = listOf(
            "leaked raw_bearer_secret_1234",
            "and cHJveHk6c2VjcmV0OTk=",
            "and session_id=cookie_val_98765",
            "and refresh=set_cookie_val_54321",
            "and anth_key_abcdef",
            "and AIzaSyGeminiKey999",
            "and azure_key_112233",
            "and custom_tok_778899",
            "and gw_pass_445566",
            "echo x-api-key: echoed_inline_key",
            "echo Proxy-Authorization: Basic ZWNob2VkX2Jhc2lj",
            "echo Cookie: echoed_cookie_val",
            "port=12345",
            "req=req-visible-123456",
        ).joinToString(" | ")

        val redacted = wire.redactErrorText(raw, secretToRedact = null, extraHeaders = extraHeaders)
        for (secret in listOf(
            "raw_bearer_secret_1234",
            "cHJveHk6c2VjcmV0OTk=",
            "cookie_val_98765",
            "set_cookie_val_54321",
            "anth_key_abcdef",
            "AIzaSyGeminiKey999",
            "azure_key_112233",
            "custom_tok_778899",
            "gw_pass_445566",
            "echoed_inline_key",
            "ZWNob2VkX2Jhc2lj",
            "echoed_cookie_val",
        )) {
            assertFalse("Expected '$secret' to be redacted in: $redacted", redacted.contains(secret))
        }
        assertTrue("Echoed Basic scheme prefix should remain visible with masked token", redacted.contains("Basic ***"))
        assertTrue("Short sensitive header (< 6 chars) must not corrupt ordinary error text", redacted.contains("port=12345"))
        assertTrue("Non-sensitive header value must remain intact", redacted.contains("req-visible-123456"))
    }

    @Test
    fun redactErrorText_masksSingleMultiAndQuotedCookiesWhilePreservingDiagnostics() {
        val wire = PhoneDirectWireClient()

        // 1, 2, and 3 semicolon-separated items configured in extraHeaders and echoed in error text
        val singleCookie = "sid=syn_cookie_one_111"
        val twoCookies = "sid=syn_cookie_one_111; csrf=syn_cookie_two_222"
        val threeCookies = "sid=syn_cookie_one_111; csrf=syn_cookie_two_222; pref=syn_cookie_three_333"
        val allSyntheticTokens = listOf("syn_cookie_one_111", "syn_cookie_two_222", "syn_cookie_three_333")

        for ((idx, cookieValue) in listOf(singleCookie, twoCookies, threeCookies).withIndex()) {
            val raw = "HTTP 401 Unauthorized | Cookie: $cookieValue | upstream rejected request #${idx + 1}"
            val redacted = wire.redactErrorText(
                rawMessage = raw,
                secretToRedact = null,
                extraHeaders = mapOf("Cookie" to cookieValue),
            )
            for (token in allSyntheticTokens) {
                assertFalse("Cookie token '$token' leaked for count=${idx + 1}: $redacted", redacted.contains(token))
            }
            assertTrue("Diagnostic prefix must remain intact: $redacted", redacted.contains("HTTP 401 Unauthorized"))
            assertTrue("Diagnostic suffix must remain intact: $redacted", redacted.contains("upstream rejected request #${idx + 1}"))
        }

        // Quoted cookie items (including spaces and semicolons inside quotes) both with and without extraHeaders
        val quotedCookie = """sid="syn_quoted_alpha_1"; csrf="syn quoted beta;2"; theme='syn_quoted_gamma_3'"""
        val quotedRaw = "SSE failed (status=403): Cookie: $quotedCookie | request_id=diag-9988"
        for (headers in listOf(mapOf("Cookie" to quotedCookie), emptyMap())) {
            val redacted = wire.redactErrorText(quotedRaw, secretToRedact = null, extraHeaders = headers)
            for (token in listOf("syn_quoted_alpha_1", "syn quoted beta;2", "syn_quoted_gamma_3")) {
                assertFalse("Quoted cookie token '$token' leaked (headers=${headers.isNotEmpty()}): $redacted", redacted.contains(token))
            }
            assertTrue("Diagnostic prefix must remain intact: $redacted", redacted.contains("SSE failed (status=403):"))
            assertTrue("Diagnostic suffix must remain intact: $redacted", redacted.contains("request_id=diag-9988"))
        }

        // Multi-item echoed Cookie header without extraHeaders, JSON-quoted Cookie header, and partial cookie echo
        val echoedMulti = wire.redactErrorText(
            rawMessage = """{"error":"session expired","Cookie":"a=syn_json_111; b=\"syn_json_222\"; c=syn_json_333","code":"AUTH_401"}""",
            secretToRedact = null,
        )
        for (token in listOf("syn_json_111", "syn_json_222", "syn_json_333")) {
            assertFalse("JSON Cookie token '$token' leaked: $echoedMulti", echoedMulti.contains(token))
        }
        assertTrue(echoedMulti.contains("\"error\":\"session expired\""))
        assertTrue(echoedMulti.contains("\"code\":\"AUTH_401\""))

        val partialEcho = wire.redactErrorText(
            rawMessage = "Upstream rejected csrf=syn_cookie_two_222 and syn_cookie_three_333; retry later",
            secretToRedact = null,
            extraHeaders = mapOf("Cookie" to threeCookies),
        )
        assertFalse(partialEcho.contains("syn_cookie_two_222"))
        assertFalse(partialEcho.contains("syn_cookie_three_333"))
        assertTrue(partialEcho.contains("retry later"))
    }

    @Test
    fun redactErrorText_masksAccessTokenApikeyGoogleKeyQueryParamsAndTokenAuthScheme() {
        val wire = PhoneDirectWireClient()
        val extraHeaders = mapOf(
            "Authorization" to "Token raw_token_secret_98765",
            "X-Short-Auth" to "Token abcd",
        )
        val raw = listOf(
            "GET https://api.example.test/v1?access_token=ya29_secret_access_1&apikey=ak_secret_2&x-goog-api-key=AIzaSySecret3&mode=sse",
            "Authorization: Token echoed_inline_token_444",
            "standalone Token standalone_tok_555",
            "leaked raw_token_secret_98765",
            "short word abcd stays intact",
        ).joinToString(" | ")

        val redacted = wire.redactErrorText(raw, secretToRedact = null, extraHeaders = extraHeaders)
        for (secret in listOf(
            "ya29_secret_access_1",
            "ak_secret_2",
            "AIzaSySecret3",
            "echoed_inline_token_444",
            "standalone_tok_555",
            "raw_token_secret_98765",
        )) {
            assertFalse("Expected '$secret' to be redacted in: $redacted", redacted.contains(secret))
        }
        assertTrue("Query parameter names and non-secret params must stay intact: $redacted", redacted.contains("access_token=***&apikey=***&x-goog-api-key=***&mode=sse"))
        assertTrue("Authorization Token prefix must stay visible: $redacted", redacted.contains("Authorization: Token ***"))
        assertTrue("Standalone Token prefix must stay visible: $redacted", redacted.contains("standalone Token ***"))
        assertTrue("Short (< 6 chars) extracted Token secret must not corrupt unrelated text: $redacted", redacted.contains("short word abcd stays intact"))
    }
}
