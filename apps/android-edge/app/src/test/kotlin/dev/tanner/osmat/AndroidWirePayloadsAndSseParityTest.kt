package dev.tanner.osmat

import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.OnDeviceContextTools
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.keepalive.PhoneWireGeminiAndPayloads
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicReference

/**
 * Parity regression tests for Android Edge wire payload builders, SSE framing/parsing,
 * Gemini routing & thought-signature replay, and nullable token/cache usage accounting.
 *
 * Author: Tanner
 */
class AndroidWirePayloadsAndSseParityTest {

    private val wire = PhoneDirectWireClient()

    @Test
    fun parseSseReader_joinsMultilineDataLinesAndFlushesTrailingEofWithoutBlankLine() {
        val multilineSse = listOf(
            ": keepalive comment",
            "data: {",
            "data:   \"choices\": [{\"delta\": {\"content\": \"你好\"}}],",
            "data:   \"error\": null",
            "data: }",
            "",
            // Trailing frame at EOF with no blank line afterwards
            "data: {",
            "data:   \"choices\": [{\"delta\": {\"content\": \"世界\"}, \"finish_reason\": \"stop\"}]",
            "data: }",
        ).joinToString("\n")

        val deltas = StringBuilder()
        val out = wire.parseSsePayloadForTest(
            rawSseText = multilineSse,
            protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
            onTextDelta = { deltas.append(it) },
        )
        assertTrue("Expected ok=true, got err=${out.errorMessage}", out.ok)
        assertEquals("你好世界", out.text)
        assertEquals("你好世界", deltas.toString())
        assertEquals("end_turn", out.stopReason)
    }

    @Test
    fun streamAgentTurn_handlesUtf8SplitAcrossTcpChunksAndSendsUnconditionalAnthropicVersion() {
        val capturedHeaders = AtomicReference<Map<String, String>>(emptyMap())
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val port = server.localPort
        val worker = Thread {
            try {
                server.accept().use { sock ->
                    val reader = BufferedReader(InputStreamReader(sock.getInputStream(), StandardCharsets.UTF_8))
                    val headers = LinkedHashMap<String, String>()
                    var contentLen = 0
                    reader.readLine() // request line
                    while (true) {
                        val line = reader.readLine() ?: break
                        if (line.isEmpty()) break
                        val idx = line.indexOf(':')
                        if (idx > 0) {
                            val k = line.substring(0, idx).trim().lowercase()
                            val v = line.substring(idx + 1).trim()
                            headers[k] = v
                            if (k == "content-length") contentLen = v.toIntOrNull() ?: 0
                        }
                    }
                    if (contentLen > 0) {
                        val buf = CharArray(contentLen)
                        var read = 0
                        while (read < contentLen) {
                            val n = reader.read(buf, read, contentLen - read)
                            if (n <= 0) break
                            read += n
                        }
                    }
                    capturedHeaders.set(headers)

                    val out = sock.getOutputStream()
                    out.write(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nConnection: close\r\n\r\n"
                            .toByteArray(StandardCharsets.UTF_8),
                    )
                    val sseBytes = listOf(
                        "event: message_start",
                        "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":40,\"cache_creation_input_tokens\":12}}}",
                        "",
                        "data: {",
                        "data: \"type\":\"content_block_delta\",",
                        "data: \"index\":0,",
                        "data: \"delta\":{\"type\":\"text_delta\",\"text\":\"中文流式\"}",
                        "data: }",
                        "",
                        "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":9}}",
                    ).joinToString("\n").toByteArray(StandardCharsets.UTF_8)
                    // Split in small 5-byte chunks to cut directly through multi-byte UTF-8 sequences
                    var offset = 0
                    while (offset < sseBytes.size) {
                        val len = minOf(5, sseBytes.size - offset)
                        out.write(sseBytes, offset, len)
                        out.flush()
                        offset += len
                    }
                }
            } finally {
                runCatching { server.close() }
            }
        }
        worker.start()

        val outcome = wire.streamAgentTurn(
            PhoneDirectWireClient.AgentWireRequest(
                baseUrl = "http://127.0.0.1:$port",
                apiKey = "", // blank key must still send anthropic-version
                modelId = "claude-sonnet-4-5",
                messages = listOf(PhoneDirectWireClient.AgentMessage.User("hi")),
                protocol = PhoneDirectWireClient.WireProtocol.MESSAGES,
            ),
        )
        worker.join(3_000)

        assertTrue("Expected ok=true, got err=${outcome.errorMessage}", outcome.ok)
        assertEquals("中文流式", outcome.text)
        assertEquals("2023-06-01", capturedHeaders.get()["anthropic-version"])
        assertNull(capturedHeaders.get()["x-api-key"])
        // cacheWriteTokens alone must set cacheReported = true -> cacheInputTokens = 40 + 0 + 12 = 52
        assertEquals(40, outcome.usage.inputTokens)
        assertEquals(9, outcome.usage.outputTokens)
        assertNull(outcome.usage.cacheReadTokens)
        assertEquals(12, outcome.usage.cacheWriteTokens)
        assertEquals(52, outcome.usage.cacheInputTokens)
    }

    @Test
    fun chatCompletions_sortsToolAccumulatorsNumericallyAndPreservesDuplicateIds() {
        val sse = listOf(
            """data: {"error":null,"choices":[{"delta":{"tool_calls":[{"index":10,"id":"shared","function":{"name":"tool_ten","arguments":"{\"n\":10}"}}]}}]}""",
            """data: {"choices":[{"delta":{"tool_calls":[{"index":2,"id":"shared","function":{"name":"tool_two","arguments":"{\"n\":2}"}}]}}]}""",
            """data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"shared","function":{"name":"tool_zero","arguments":"{\"n\":0}"}}]}}]}""",
            """data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}""",
            """data: [DONE]""",
        ).joinToString("\n\n") + "\n\n"

        val out = wire.parseSsePayloadForTest(sse, PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS)
        assertTrue(out.ok)
        assertEquals(listOf("tool_zero", "tool_two", "tool_ten"), out.toolCalls.map { it.name })
        assertEquals(listOf("shared", "shared", "shared"), out.toolCalls.map { it.id })
    }

    @Test
    fun responsesSse_prefersPendingCallIdDeduplicatesCompletedAndClearsPendingOnTerminal() {
        // Case 1: output_item.done omits call_id; pending?.id must win over item["id"] so completed deduplicates
        val sseDedup = listOf(
            """event: response.created""" + "\n" + """data: {"type":"response.created","response":{"id":"r1"}}""",
            """event: response.output_item.added""" + "\n" + """data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc_1","call_id":"call_real_1","name":"read_file","arguments":""}}""",
            """event: response.function_call_arguments.delta""" + "\n" + """data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","output_index":0,"delta":"{\"path\":\"README.md\"}"}""",
            """event: response.output_item.done""" + "\n" + """data: {"type":"response.output_item.done","output_index":0,"item":{"type":"function_call","id":"fc_1","name":"read_file","arguments":"{\"path\":\"README.md\"}"}}""",
            """event: response.completed""" + "\n" + """data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"function_call","id":"fc_1","call_id":"call_real_1","name":"read_file","arguments":"{\"path\":\"README.md\"}"}]}}""",
        ).joinToString("\n\n") + "\n\n"

        val out1 = wire.parseSsePayloadForTest(sseDedup, PhoneDirectWireClient.WireProtocol.RESPONSES)
        assertTrue(out1.ok)
        assertEquals(1, out1.toolCalls.size)
        assertEquals("call_real_1", out1.toolCalls[0].id)

        // Case 2: response.incomplete without output_item.done clears pendingResponses (no false Unexpected EOF)
        val sseIncomplete = listOf(
            """event: response.created""" + "\n" + """data: {"type":"response.created","response":{"id":"r2"}}""",
            """event: response.output_item.added""" + "\n" + """data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc_2","call_id":"call_inc_2","name":"exec_shell","arguments":""}}""",
            """event: response.function_call_arguments.delta""" + "\n" + """data: {"type":"response.function_call_arguments.delta","item_id":"fc_2","output_index":0,"delta":"{\"command\":\"ls\"}"}""",
            """event: response.incomplete""" + "\n" + """data: {"type":"response.incomplete","response":{"status":"incomplete","output":[{"type":"function_call","id":"fc_2","name":"exec_shell","arguments":""}]}}""",
        ).joinToString("\n\n") + "\n\n"

        val out2 = wire.parseSsePayloadForTest(sseIncomplete, PhoneDirectWireClient.WireProtocol.RESPONSES)
        assertTrue("Expected ok=true, got err=${out2.errorMessage}", out2.ok)
        assertEquals("length", out2.stopReason)
        assertEquals(1, out2.toolCalls.size)
        assertEquals("call_inc_2", out2.toolCalls[0].id)
        assertEquals("""{"command":"ls"}""", out2.toolCalls[0].argumentsJson)
    }

    @Test
    fun payloadBuilders_batchResponsesToolResultsAndOmitEmptyAnthropicTextBlock() {
        val img = PhoneDirectWireClient.WireImageAttachment("image/png", "iVBORw0KGgo=", "screen.png")
        val messages = listOf(
            PhoneDirectWireClient.AgentMessage.User("Inspect screen"),
            PhoneDirectWireClient.AgentMessage.Assistant(
                content = "",
                toolCalls = listOf(
                    PhoneDirectWireClient.AgentToolCall("c1", "phone_screen_observe", "{}", JsonObject(emptyMap())),
                    PhoneDirectWireClient.AgentToolCall("c2", "read_file", "{}", JsonObject(emptyMap())),
                ),
            ),
            PhoneDirectWireClient.AgentMessage.ToolResult("c1", "", toolName = "phone_screen_observe", images = listOf(img)),
            PhoneDirectWireClient.AgentMessage.ToolResult("c2", "ok", toolName = "read_file"),
        )

        // Responses: both function_call_output items must precede the deferred visual user message
        val respJson = Json.parseToJsonElement(
            PhoneWireGeminiAndPayloads.buildPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "https://api.openai.com",
                    apiKey = "k",
                    modelId = "gpt-5",
                    messages = messages,
                    protocol = PhoneDirectWireClient.WireProtocol.RESPONSES,
                ),
            ),
        ).jsonObject
        val input = respJson["input"]!!.jsonArray
        val toolStartIdx = input.indexOfFirst { it.jsonObject["type"]?.jsonPrimitive?.content == "function_call_output" }
        assertTrue(toolStartIdx >= 0)
        assertEquals("function_call_output", input[toolStartIdx].jsonObject["type"]!!.jsonPrimitive.content)
        assertEquals("c1", input[toolStartIdx].jsonObject["call_id"]!!.jsonPrimitive.content)
        assertEquals("function_call_output", input[toolStartIdx + 1].jsonObject["type"]!!.jsonPrimitive.content)
        assertEquals("c2", input[toolStartIdx + 1].jsonObject["call_id"]!!.jsonPrimitive.content)
        assertEquals("user", input[toolStartIdx + 2].jsonObject["role"]!!.jsonPrimitive.content)
        assertTrue(input[toolStartIdx + 2].jsonObject["content"]!!.jsonArray.any { it.jsonObject["type"]?.jsonPrimitive?.content == "input_image" })

        // Anthropic: image-only ToolResult (empty content) omits empty text block
        val anthJson = Json.parseToJsonElement(
            PhoneWireGeminiAndPayloads.buildPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "https://api.anthropic.com",
                    apiKey = "k",
                    modelId = "claude-sonnet-4-5",
                    messages = messages,
                    protocol = PhoneDirectWireClient.WireProtocol.MESSAGES,
                ),
            ),
        ).jsonObject
        val lastUserBlocks = anthJson["messages"]!!.jsonArray.last().jsonObject["content"]!!.jsonArray
        val c1Block = lastUserBlocks[0].jsonObject
        val c1Content = c1Block["content"]!!.jsonArray
        assertEquals(1, c1Content.size)
        assertEquals("image", c1Content[0].jsonObject["type"]!!.jsonPrimitive.content)
    }

    @Test
    fun geminiRoutingThoughtSignaturesThoughtsTokensAndJsonNullParity() {
        assertEquals(
            "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
            PhoneWireGeminiAndPayloads.resolveTargetUrl(
                "https://generativelanguage.googleapis.com/v1beta/openai",
                PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
                "gemini-2.5-pro",
            ),
        )

        val geminiSse = listOf(
            """data: {"error":null,"candidates":[{"content":{"parts":[{"text":"part1 ","thought":true},{"text":"part2","thought":true,"thought_signature":"sig_snake_1"}]}}]}""",
            """data: {"candidates":[{"content":{"parts":[{"text":"second thought","thought":true,"thoughtSignature":"sig_camel_2"},{"text":"answer"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":100,"candidatesTokenCount":25,"thoughtsTokenCount":40,"cachedContentTokenCount":0}}""",
        ).joinToString("\n\n") + "\n\n"

        val out = wire.parseSsePayloadForTest(geminiSse, PhoneDirectWireClient.WireProtocol.GEMINI)
        assertTrue("Expected ok=true, got err=${out.errorMessage}", out.ok)
        assertEquals("answer", out.text)
        assertEquals(2, out.thinkingBlocks.size)
        assertEquals("part1 part2", out.thinkingBlocks[0].thinking)
        assertEquals("sig_snake_1", out.thinkingBlocks[0].signature)
        assertEquals("second thought", out.thinkingBlocks[1].thinking)
        assertEquals("sig_camel_2", out.thinkingBlocks[1].signature)
        assertEquals(100, out.usage.inputTokens)
        assertEquals(65, out.usage.outputTokens)
        assertEquals(0, out.usage.cacheReadTokens)
        assertNull(out.usage.cacheWriteTokens)
        assertEquals(100, out.usage.cacheInputTokens)

        // Replay captured thinkingBlocks in buildGeminiPayload
        val replayPayload = Json.parseToJsonElement(
            PhoneWireGeminiAndPayloads.buildPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "https://generativelanguage.googleapis.com",
                    apiKey = "k",
                    modelId = "gemini-2.5-pro",
                    messages = listOf(
                        PhoneDirectWireClient.AgentMessage.User("q"),
                        PhoneDirectWireClient.AgentMessage.Assistant(
                            content = out.text,
                            thinkingBlocks = out.thinkingBlocks,
                        ),
                        PhoneDirectWireClient.AgentMessage.User("follow-up"),
                    ),
                    protocol = PhoneDirectWireClient.WireProtocol.GEMINI,
                ),
            ),
        ).jsonObject
        val modelParts = replayPayload["contents"]!!.jsonArray[1].jsonObject["parts"]!!.jsonArray
        assertEquals("sig_snake_1", modelParts[0].jsonObject["thoughtSignature"]!!.jsonPrimitive.content)
        assertEquals("part1 part2", modelParts[0].jsonObject["text"]!!.jsonPrimitive.content)
        assertEquals("sig_camel_2", modelParts[1].jsonObject["thoughtSignature"]!!.jsonPrimitive.content)
        assertEquals("answer", modelParts[2].jsonObject["text"]!!.jsonPrimitive.content)
    }

    @Test
    fun usageAccounting_distinguishesUnknownNullFromExplicitZeroInRunnerAndContextTools() = runBlocking {
        // 1. Unreported cache fields remain null; explicit 0 is preserved
        val noCacheOut = wire.parseSsePayloadForTest(
            """data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}],"usage":{"prompt_tokens":30,"completion_tokens":10}}

data: [DONE]

""",
            PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
        )
        assertEquals(30, noCacheOut.usage.inputTokens)
        assertEquals(10, noCacheOut.usage.outputTokens)
        assertNull(noCacheOut.usage.cacheReadTokens)
        assertNull(noCacheOut.usage.cacheWriteTokens)
        assertNull(noCacheOut.usage.cacheInputTokens)

        val zeroCacheOut = wire.parseSsePayloadForTest(
            """data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}],"usage":{"prompt_tokens":30,"completion_tokens":10,"prompt_tokens_details":{"cached_tokens":0}}}

data: [DONE]

""",
            PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
        )
        assertEquals(0, zeroCacheOut.usage.cacheReadTokens)
        assertEquals(30, zeroCacheOut.usage.cacheInputTokens)
        assertNull(zeroCacheOut.usage.cacheWriteTokens)

        // 2. OnDeviceContextTools safely handles null cacheInputTokens
        val ctxTools = OnDeviceContextTools(emptyList(), minimal = true, keepRecentTurns = 2)
        val inspectCall = PhoneDirectWireClient.AgentToolCall(
            "c_inspect", "context_checkpoint", """{"action":"inspect"}""", buildJsonObject { put("action", "inspect") },
        )
        val (_, okNull, rawNull) = ctxTools.execute(inspectCall, 100, 128_000, noCacheOut.usage) { emptyList() }
        assertTrue(okNull)
        val nullObj = Json.parseToJsonElement(rawNull).jsonObject
        assertFalse(nullObj.containsKey("cacheInputTokens"))
        assertFalse(nullObj.containsKey("cacheReadTokens"))

        val (_, okZero, rawZero) = ctxTools.execute(inspectCall, 100, 128_000, zeroCacheOut.usage) { emptyList() }
        assertTrue(okZero)
        val zeroObj = Json.parseToJsonElement(rawZero).jsonObject
        assertEquals(30, zeroObj["cacheInputTokens"]!!.jsonPrimitive.intOrNull)
        assertEquals(0, zeroObj["cacheReadTokens"]!!.jsonPrimitive.intOrNull)

        // 3. OnDeviceAgentRunner omits unreported cache keys in run_done JSON
        val tempRoot = Files.createTempDirectory("osmat-usage-parity-").toFile()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:3425", apiKey = "k", defaultModel = "gpt-5")
            val stubWire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome = AgentWireOutcome(
                    ok = true,
                    statusCode = 200,
                    protocol = request.protocol,
                    text = "done",
                    usage = AgentTokenUsage(inputTokens = 55, outputTokens = 12, cacheReadTokens = null, cacheWriteTokens = null, cacheInputTokens = null),
                )
            }
            val runner = OnDeviceAgentRunner(null, stubWire, store, EmbeddedPosixShell(tempRoot), null, null)
            var runDoneUsage: JsonObject? = null
            val summary = runner.runStreaming(OnDeviceAgentRunner.AgentRunParams("r1", "s1", "hello")) { ev, data ->
                if (ev == "run_done") {
                    runDoneUsage = Json.parseToJsonElement(data).jsonObject["usage"]!!.jsonObject
                }
            }
            assertTrue(summary.ok)
            assertEquals(55, summary.usage.inputTokens)
            assertEquals(12, summary.usage.outputTokens)
            assertNull(summary.usage.cacheReadTokens)
            assertNull(summary.usage.cacheWriteTokens)
            assertNull(summary.usage.cacheInputTokens)
            val doneUsage = runDoneUsage!!
            assertEquals(55, doneUsage["inputTokens"]!!.jsonPrimitive.intOrNull)
            assertEquals(12, doneUsage["outputTokens"]!!.jsonPrimitive.intOrNull)
            assertFalse(doneUsage.containsKey("cacheReadTokens"))
            assertFalse(doneUsage.containsKey("cacheWriteTokens"))
            assertFalse(doneUsage.containsKey("cacheInputTokens"))
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    private fun startOneShotHttpServer(responses: List<String>): Pair<Int, Thread> {
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val port = server.localPort
        val worker = Thread {
            try {
                for (rawResp in responses) {
                    server.accept().use { sock ->
                        val reader = BufferedReader(InputStreamReader(sock.getInputStream(), StandardCharsets.UTF_8))
                        var contentLen = 0
                        reader.readLine()
                        while (true) {
                            val line = reader.readLine() ?: break
                            if (line.isEmpty()) break
                            val idx = line.indexOf(':')
                            if (idx > 0 && line.substring(0, idx).trim().equals("content-length", ignoreCase = true)) {
                                contentLen = line.substring(idx + 1).trim().toIntOrNull() ?: 0
                            }
                        }
                        if (contentLen > 0) {
                            val buf = CharArray(contentLen)
                            var read = 0
                            while (read < contentLen) {
                                val n = reader.read(buf, read, contentLen - read)
                                if (n <= 0) break
                                read += n
                            }
                        }
                        val out = sock.getOutputStream()
                        out.write(rawResp.toByteArray(StandardCharsets.UTF_8))
                        out.flush()
                    }
                }
            } finally {
                runCatching { server.close() }
            }
        }
        worker.start()
        return port to worker
    }

    @Test
    fun http200ContentTypeValidation_rejectsNonSseAndAllowsMissingHeader() {
        val htmlBody = "<html><body>Cloudflare Access Login</body></html>"
        val (port1, t1) = startOneShotHttpServer(
            listOf("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nConnection: close\r\n\r\n$htmlBody"),
        )
        val outHtml = wire.streamAgentTurn(
            PhoneDirectWireClient.AgentWireRequest(
                baseUrl = "http://127.0.0.1:$port1",
                apiKey = "k",
                modelId = "gpt-5",
                messages = listOf(PhoneDirectWireClient.AgentMessage.User("hi")),
                protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
            ),
        )
        t1.join(3_000)
        assertFalse(outHtml.ok)
        assertTrue(outHtml.errorMessage.orEmpty().contains("text/html"))
        assertTrue(outHtml.errorMessage.orEmpty().contains("Cloudflare Access Login"))

        // Missing Content-Type must still stream normally
        val sseBody = """data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}""" + "\n\ndata: [DONE]\n\n"
        val (port2, t2) = startOneShotHttpServer(
            listOf("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n$sseBody"),
        )
        val outNoCt = wire.streamAgentTurn(
            PhoneDirectWireClient.AgentWireRequest(
                baseUrl = "http://127.0.0.1:$port2",
                apiKey = "k",
                modelId = "gpt-5",
                messages = listOf(PhoneDirectWireClient.AgentMessage.User("hi")),
                protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
            ),
        )
        t2.join(3_000)
        assertTrue("Expected ok=true, got err=${outNoCt.errorMessage}", outNoCt.ok)
        assertEquals("ok", outNoCt.text)
    }

    @Test
    fun sseEofGuard_failsOnEmptyOrCommentOnlyStreamsAcrossProtocols() {
        val commentOnly = ": keepalive\n\n: ping\n\n"
        for (proto in PhoneDirectWireClient.WireProtocol.values()) {
            val emptyOut = wire.parseSsePayloadForTest("", proto)
            assertFalse("Empty stream must fail for $proto", emptyOut.ok)
            assertTrue(emptyOut.errorMessage.orEmpty().contains("Unexpected EOF"))

            val commentOut = wire.parseSsePayloadForTest(commentOnly, proto)
            assertFalse("Comment-only stream must fail for $proto", commentOut.ok)
            assertTrue(commentOut.errorMessage.orEmpty().contains("Unexpected EOF"))
        }

        // [DONE] alone counts as sawAnyFrame for CHAT_COMPLETIONS, but not for GEMINI
        val chatDoneOnly = wire.parseSsePayloadForTest("data: [DONE]\n\n", PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS)
        assertTrue("Expected [DONE]-only chat stream to succeed", chatDoneOnly.ok)
        val geminiDoneOnly = wire.parseSsePayloadForTest("data: [DONE]\n\n", PhoneDirectWireClient.WireProtocol.GEMINI)
        assertFalse("Expected [DONE]-only gemini stream to fail", geminiDoneOnly.ok)
    }

    @Test
    fun retryParity_supportsCloudflare520_522_524RetryAfterMsAnd60sCap() {
        assertTrue(520 in PhoneWireGeminiAndPayloads.RETRYABLE_STATUS_CODES)
        assertTrue(522 in PhoneWireGeminiAndPayloads.RETRYABLE_STATUS_CODES)
        assertTrue(524 in PhoneWireGeminiAndPayloads.RETRYABLE_STATUS_CODES)

        // retry-after-ms takes precedence over Retry-After and clamps to 100..60_000
        assertEquals(250L, PhoneWireGeminiAndPayloads.parseRetryAfterMs("10", 600L, "250"))
        assertEquals(100L, PhoneWireGeminiAndPayloads.parseRetryAfterMs("10", 600L, "20"))
        assertEquals(60_000L, PhoneWireGeminiAndPayloads.parseRetryAfterMs("10", 600L, "120000"))
        assertEquals(15_000L, PhoneWireGeminiAndPayloads.parseRetryAfterMs("15", 600L, null))
        assertEquals(60_000L, PhoneWireGeminiAndPayloads.parseRetryAfterMs("90", 600L, "invalid"))

        // End-to-end HTTP 522 with retry-after-ms: 100 retries and succeeds on second attempt
        val okSse = """data: {"choices":[{"delta":{"content":"recovered"},"finish_reason":"stop"}]}""" + "\n\ndata: [DONE]\n\n"
        val (port, worker) = startOneShotHttpServer(
            listOf(
                "HTTP/1.1 522 Origin Timed Out\r\nretry-after-ms: 100\r\nRetry-After: 30\r\nConnection: close\r\n\r\ntimeout",
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n$okSse",
            ),
        )
        val outcome = wire.streamAgentTurn(
            PhoneDirectWireClient.AgentWireRequest(
                baseUrl = "http://127.0.0.1:$port",
                apiKey = "k",
                modelId = "gpt-5",
                messages = listOf(PhoneDirectWireClient.AgentMessage.User("retry me")),
                protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
            ),
        )
        worker.join(3_000)
        assertTrue("Expected ok=true after 522 retry, got err=${outcome.errorMessage}", outcome.ok)
        assertEquals("recovered", outcome.text)
    }

    @Test
    fun responsesParity_handlesDoneArgsPlaceholderGuardCallIdByItemIdAndCancelled() {
        // 1. function_call_arguments.done + placeholder "{}" protection in response.completed
        val sseDoneArgs = listOf(
            """event: response.created""" + "\n" + """data: {"type":"response.created","response":{"id":"r1"}}""",
            """event: response.output_item.added""" + "\n" + """data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"read_file","arguments":""}}""",
            """event: response.function_call_arguments.done""" + "\n" + """data: {"type":"response.function_call_arguments.done","item_id":"fc_1","output_index":0,"arguments":"{\"path\":\"a.txt\"}"}""",
            """event: response.completed""" + "\n" + """data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"function_call","id":"fc_1","call_id":"call_1","name":"read_file","arguments":"{}"}]}}""",
        ).joinToString("\n\n") + "\n\n"
        val outDone = wire.parseSsePayloadForTest(sseDoneArgs, PhoneDirectWireClient.WireProtocol.RESPONSES)
        assertTrue("Expected ok=true, got err=${outDone.errorMessage}", outDone.ok)
        assertEquals(1, outDone.toolCalls.size)
        assertEquals("""{"path":"a.txt"}""", outDone.toolCalls[0].argumentsJson)

        // 2. callIdByItemId deduplicates when response.completed omits call_id at a shifted output index
        val sseShifted = listOf(
            """event: response.created""" + "\n" + """data: {"type":"response.created","response":{"id":"r2"}}""",
            """event: response.output_item.added""" + "\n" + """data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc_shift","call_id":"call_orig","name":"run_cmd","arguments":""}}""",
            """event: response.function_call_arguments.delta""" + "\n" + """data: {"type":"response.function_call_arguments.delta","item_id":"fc_shift","output_index":0,"delta":"{\"cmd\":\"pwd\"}"}""",
            """event: response.output_item.done""" + "\n" + """data: {"type":"response.output_item.done","output_index":0,"item":{"type":"function_call","id":"fc_shift","call_id":"call_orig","name":"run_cmd","arguments":"{}"}}""",
            """event: response.completed""" + "\n" + """data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":""}]},{"type":"function_call","id":"fc_shift","name":"run_cmd","arguments":"{\"cmd\":\"pwd\"}"}]}}""",
        ).joinToString("\n\n") + "\n\n"
        val outShift = wire.parseSsePayloadForTest(sseShifted, PhoneDirectWireClient.WireProtocol.RESPONSES)
        assertTrue(outShift.ok)
        assertEquals(1, outShift.toolCalls.size)
        assertEquals("call_orig", outShift.toolCalls[0].id)
        assertEquals("""{"cmd":"pwd"}""", outShift.toolCalls[0].argumentsJson)

        // 3. response.cancelled records usage and sets streamError
        val sseCancelled = listOf(
            """event: response.created""" + "\n" + """data: {"type":"response.created","response":{"id":"r3"}}""",
            """event: response.cancelled""" + "\n" + """data: {"type":"response.cancelled","response":{"status":"cancelled","usage":{"input_tokens":12,"output_tokens":3}}}""",
        ).joinToString("\n\n") + "\n\n"
        val outCancelled = wire.parseSsePayloadForTest(sseCancelled, PhoneDirectWireClient.WireProtocol.RESPONSES)
        assertFalse(outCancelled.ok)
        assertEquals("OpenAI Responses stream cancelled", outCancelled.errorMessage)
        assertEquals(12, outCancelled.usage.inputTokens)
        assertEquals(3, outCancelled.usage.outputTokens)
    }

    @Test
    fun geminiParity_handlesBlockReasonAbnormalFinishNonThoughtSignatureAndSplitUsage() {
        // 1. promptFeedback.blockReason fails explicitly
        val blockedSse = """data: {"promptFeedback":{"blockReason":"SAFETY","blockReasonMessage":"Policy hit"}}""" + "\n\n"
        val outBlocked = wire.parseSsePayloadForTest(blockedSse, PhoneDirectWireClient.WireProtocol.GEMINI)
        assertFalse(outBlocked.ok)
        assertEquals("Gemini prompt blocked (SAFETY): Policy hit", outBlocked.errorMessage)

        // 2. Abnormal finishReason fails while FINISH_REASON_UNSPECIFIED and BLOCK_REASON_UNSPECIFIED are ignored
        val abnormalSse = listOf(
            """data: {"promptFeedback":{"blockReason":"BLOCK_REASON_UNSPECIFIED"},"candidates":[{"content":{"parts":[{"text":"partial"}]},"finishReason":"FINISH_REASON_UNSPECIFIED"}]}""",
            """data: {"candidates":[{"content":{"parts":[]},"finishReason":"SAFETY"}]}""",
        ).joinToString("\n\n") + "\n\n"
        val outAbnormal = wire.parseSsePayloadForTest(abnormalSse, PhoneDirectWireClient.WireProtocol.GEMINI)
        assertFalse(outAbnormal.ok)
        assertEquals("Gemini stream terminated abnormally (SAFETY)", outAbnormal.errorMessage)

        // 3. Non-thought thoughtSignature capture, split usageMetadata accumulation, and replay
        val nonThoughtSigSse = listOf(
            """data: {"candidates":[{"content":{"parts":[{"text":"final answer","thoughtSignature":"sig_text_only"}]}}],"usageMetadata":{"promptTokenCount":80,"thoughtsTokenCount":35}}""",
            """data: {"candidates":[{"content":{"parts":[{"text":"","thoughtSignature":"sig_trailing"}]},"finishReason":"STOP"}],"usageMetadata":{"candidatesTokenCount":15}}""",
        ).joinToString("\n\n") + "\n\n"
        val outSig = wire.parseSsePayloadForTest(nonThoughtSigSse, PhoneDirectWireClient.WireProtocol.GEMINI)
        assertTrue("Expected ok=true, got err=${outSig.errorMessage}", outSig.ok)
        assertEquals("final answer", outSig.text)
        assertEquals(2, outSig.thinkingBlocks.size)
        assertEquals("", outSig.thinkingBlocks[0].thinking)
        assertEquals("sig_text_only", outSig.thinkingBlocks[0].signature)
        assertEquals("sig_trailing", outSig.thinkingBlocks[1].signature)
        assertEquals(80, outSig.usage.inputTokens)
        assertEquals(50, outSig.usage.outputTokens) // 35 thoughts + 15 candidates preserved across split frames

        val replay = Json.parseToJsonElement(
            PhoneWireGeminiAndPayloads.buildPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "https://generativelanguage.googleapis.com",
                    apiKey = "k",
                    modelId = "gemini-2.5-pro",
                    messages = listOf(
                        PhoneDirectWireClient.AgentMessage.User("q"),
                        PhoneDirectWireClient.AgentMessage.Assistant(content = outSig.text, thinkingBlocks = outSig.thinkingBlocks),
                        PhoneDirectWireClient.AgentMessage.User("next"),
                    ),
                    protocol = PhoneDirectWireClient.WireProtocol.GEMINI,
                ),
            ),
        ).jsonObject
        val modelParts = replay["contents"]!!.jsonArray[1].jsonObject["parts"]!!.jsonArray
        assertEquals(2, modelParts.size)
        assertFalse(modelParts[0].jsonObject.containsKey("thought"))
        assertEquals("final answer", modelParts[0].jsonObject["text"]!!.jsonPrimitive.content)
        assertEquals("sig_text_only", modelParts[0].jsonObject["thoughtSignature"]!!.jsonPrimitive.content)
        assertEquals("", modelParts[1].jsonObject["text"]!!.jsonPrimitive.content)
        assertEquals("sig_trailing", modelParts[1].jsonObject["thoughtSignature"]!!.jsonPrimitive.content)
    }
}
