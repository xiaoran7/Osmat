package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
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
import java.net.InetSocketAddress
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
        assertEquals("", out.thinkingBlocks[0].signature)
        assertEquals("sig_snake_1", out.thinkingBlocks[0].thoughtSignature)
        assertEquals("second thought", out.thinkingBlocks[1].thinking)
        assertEquals("", out.thinkingBlocks[1].signature)
        assertEquals("sig_camel_2", out.thinkingBlocks[1].thoughtSignature)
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
            assertFalse(doneUsage.containsKey("totalInputTokens"))
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun chatCompletions_resolvesDeepSeekMissOnlyHitPlusMissAndHitOnlyUsage() {
        val missOnly = wire.parseSsePayloadForTest(
            """data: {"choices":[{"delta":{"content":"a"},"finish_reason":"stop"}],"usage":{"completion_tokens":7,"prompt_cache_miss_tokens":45}}

data: [DONE]

""",
            PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
        )
        assertEquals(45, missOnly.usage.inputTokens)
        assertEquals(45, missOnly.usage.totalInputTokens)
        assertEquals(7, missOnly.usage.outputTokens)
        assertNull(missOnly.usage.cacheReadTokens)
        assertNull(missOnly.usage.cacheInputTokens)

        val hitPlusMiss = wire.parseSsePayloadForTest(
            """data: {"choices":[{"delta":{"content":"b"},"finish_reason":"stop"}],"usage":{"completion_tokens":8,"prompt_cache_hit_tokens":30,"prompt_cache_miss_tokens":15}}

data: [DONE]

""",
            PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
        )
        assertEquals(45, hitPlusMiss.usage.inputTokens)
        assertEquals(45, hitPlusMiss.usage.totalInputTokens)
        assertEquals(30, hitPlusMiss.usage.cacheReadTokens)
        assertEquals(45, hitPlusMiss.usage.cacheInputTokens)

        val hitOnly = wire.parseSsePayloadForTest(
            """data: {"choices":[{"delta":{"content":"c"},"finish_reason":"stop"}],"usage":{"completion_tokens":9,"prompt_cache_hit_tokens":25}}

data: [DONE]

""",
            PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
        )
        assertEquals(25, hitOnly.usage.inputTokens)
        assertEquals(25, hitOnly.usage.totalInputTokens)
        assertEquals(25, hitOnly.usage.cacheReadTokens)
        assertEquals(25, hitOnly.usage.cacheInputTokens)
    }

    @Test
    fun geminiSse_preservesThoughtsTokenCountAcrossLaterFrames() {
        val sse = listOf(
            """data: {"candidates":[{"content":{"parts":[{"text":"thinking","thought":true}]}}],"usageMetadata":{"promptTokenCount":120,"candidatesTokenCount":10,"thoughtsTokenCount":40}}""",
            """data: {"candidates":[{"content":{"parts":[{"text":"final answer"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":120,"candidatesTokenCount":25}}""",
        ).joinToString("\n\n") + "\n\n"

        val out = wire.parseSsePayloadForTest(sse, PhoneDirectWireClient.WireProtocol.GEMINI)
        assertTrue("Expected ok=true, got err=${out.errorMessage}", out.ok)
        assertEquals(120, out.usage.inputTokens)
        assertEquals(120, out.usage.totalInputTokens)
        assertEquals(65, out.usage.outputTokens)
    }

    @Test
    fun buildChatCompletionsPayload_emitsMaxCompletionTokensForReasoningAndMaxTokensOtherwise() {
        val reasoningPayload = Json.parseToJsonElement(
            PhoneWireGeminiAndPayloads.buildPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "https://api.openai.com",
                    apiKey = "k",
                    modelId = "openai/gpt-5",
                    messages = listOf(PhoneDirectWireClient.AgentMessage.User("hi")),
                    protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
                    maxOutputTokens = 2048,
                ),
            ),
        ).jsonObject
        assertEquals(2048, reasoningPayload["max_completion_tokens"]!!.jsonPrimitive.intOrNull)
        assertFalse(reasoningPayload.containsKey("max_tokens"))

        val standardPayload = Json.parseToJsonElement(
            PhoneWireGeminiAndPayloads.buildPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "https://api.openai.com",
                    apiKey = "k",
                    modelId = "openai/gpt-4o",
                    messages = listOf(PhoneDirectWireClient.AgentMessage.User("hi")),
                    protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
                    maxOutputTokens = 1024,
                ),
            ),
        ).jsonObject
        assertEquals(1024, standardPayload["max_tokens"]!!.jsonPrimitive.intOrNull)
        assertFalse(standardPayload.containsKey("max_completion_tokens"))

        val omittedPayload = Json.parseToJsonElement(
            PhoneWireGeminiAndPayloads.buildPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "https://api.openai.com",
                    apiKey = "k",
                    modelId = "gpt-5",
                    messages = listOf(PhoneDirectWireClient.AgentMessage.User("hi")),
                    protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
                    maxOutputTokens = 0,
                ),
            ),
        ).jsonObject
        assertFalse(omittedPayload.containsKey("max_tokens"))
        assertFalse(omittedPayload.containsKey("max_completion_tokens"))
    }

    @Test
    fun onDeviceAgentRunner_emitsLastTurnUsageAndTotalInputTokensAcrossMultiTurnRuns() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-multiturn-usage-").toFile()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:3425", apiKey = "k", defaultModel = "claude-sonnet-4-5")
            var turnCount = 0
            val stubWire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome {
                    turnCount += 1
                    return if (turnCount == 1) {
                        AgentWireOutcome(
                            ok = true,
                            statusCode = 200,
                            protocol = WireProtocol.MESSAGES,
                            text = "",
                            toolCalls = listOf(
                                AgentToolCall(
                                    id = "tc_1",
                                    name = "context_checkpoint",
                                    argumentsJson = """{"action":"inspect"}""",
                                    arguments = buildJsonObject { put("action", "inspect") },
                                ),
                            ),
                            stopReason = "tool_use",
                            usage = AgentTokenUsage(
                                inputTokens = 100,
                                outputTokens = 20,
                                cacheReadTokens = 40,
                                cacheWriteTokens = 10,
                                cacheInputTokens = 150,
                                totalInputTokens = 150,
                            ),
                        )
                    } else {
                        AgentWireOutcome(
                            ok = true,
                            statusCode = 200,
                            protocol = WireProtocol.MESSAGES,
                            text = "all done",
                            stopReason = "end_turn",
                            usage = AgentTokenUsage(
                                inputTokens = 200,
                                outputTokens = 35,
                                cacheReadTokens = 80,
                                cacheWriteTokens = null,
                                cacheInputTokens = 280,
                                totalInputTokens = 280,
                            ),
                        )
                    }
                }
            }
            val runner = OnDeviceAgentRunner(null, stubWire, store, EmbeddedPosixShell(tempRoot), null, null)
            var runDonePayload: JsonObject? = null
            val summary = runner.runStreaming(OnDeviceAgentRunner.AgentRunParams("r2", "s2", "inspect")) { ev, data ->
                if (ev == "run_done") runDonePayload = Json.parseToJsonElement(data).jsonObject
            }

            assertTrue(summary.ok)
            assertEquals(2, summary.turns)
            assertEquals(430, summary.usage.totalInputTokens)
            val done = runDonePayload!!
            val cumulative = done["usage"]!!.jsonObject
            assertEquals(300, cumulative["inputTokens"]!!.jsonPrimitive.intOrNull)
            assertEquals(55, cumulative["outputTokens"]!!.jsonPrimitive.intOrNull)
            assertEquals(430, cumulative["totalInputTokens"]!!.jsonPrimitive.intOrNull)
            assertEquals(430, cumulative["cacheInputTokens"]!!.jsonPrimitive.intOrNull)
            assertEquals(120, cumulative["cacheReadTokens"]!!.jsonPrimitive.intOrNull)
            assertEquals(10, cumulative["cacheWriteTokens"]!!.jsonPrimitive.intOrNull)

            val lastTurn = done["lastTurnUsage"]!!.jsonObject
            assertEquals(200, lastTurn["inputTokens"]!!.jsonPrimitive.intOrNull)
            assertEquals(35, lastTurn["outputTokens"]!!.jsonPrimitive.intOrNull)
            assertEquals(280, lastTurn["totalInputTokens"]!!.jsonPrimitive.intOrNull)
            assertEquals(280, lastTurn["cacheInputTokens"]!!.jsonPrimitive.intOrNull)
            assertEquals(80, lastTurn["cacheReadTokens"]!!.jsonPrimitive.intOrNull)
            assertFalse(lastTurn.containsKey("cacheWriteTokens"))
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun streamAgentTurn_redactsApiKeyAndUrlSecretsAcrossHttpSseAndExceptionPaths() {
        val fixtureKey = "sk-test-fixture-redaction-0001"
        val mode = AtomicReference("http403")
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            server.createContext("/") { ex ->
                ex.requestBody.use { it.readBytes() }
                when (mode.get()) {
                    "http403" -> {
                        val b = """{"error":{"message":"Invalid key $fixtureKey at https://u:p@gw.example/v1?api_key=q999"}}"""
                            .toByteArray(StandardCharsets.UTF_8)
                        ex.responseHeaders.add("Content-Type", "application/json")
                        ex.sendResponseHeaders(403, b.size.toLong())
                        ex.responseBody.use { it.write(b) }
                    }
                    "sseError" -> {
                        val b = "event: error\ndata: {\"type\":\"error\",\"error\":{\"message\":\"Denied $fixtureKey (?token=t777)\"}}\n\n"
                            .toByteArray(StandardCharsets.UTF_8)
                        ex.responseHeaders.add("Content-Type", "text/event-stream")
                        ex.sendResponseHeaders(200, b.size.toLong())
                        ex.responseBody.use { it.write(b) }
                    }
                    else -> {
                        val b = "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\ndata: [DONE]\n\n"
                            .toByteArray(StandardCharsets.UTF_8)
                        ex.responseHeaders.add("Content-Type", "text/event-stream")
                        ex.sendResponseHeaders(200, b.size.toLong())
                        ex.responseBody.use { it.write(b) }
                    }
                }
            }
            server.start()
            val base = "http://127.0.0.1:${server.address.port}"

            // 1. Non-2xx HTTP error redaction
            val httpRes = wire.streamAgentTurn(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = base,
                    apiKey = fixtureKey,
                    modelId = "gpt-5",
                    messages = listOf(PhoneDirectWireClient.AgentMessage.User("hi")),
                    protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
                ),
            )
            assertFalse(httpRes.ok)
            assertEquals(403, httpRes.statusCode)
            val httpErr = httpRes.errorMessage!!
            assertFalse(httpErr.contains(fixtureKey))
            assertFalse(httpErr.contains("u:p"))
            assertFalse(httpErr.contains("q999"))
            assertTrue("Expected redacted marker in: $httpErr", httpErr.contains("***"))

            // 2. SSE error frame redaction
            mode.set("sseError")
            val sseRes = wire.streamAgentTurn(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = base,
                    apiKey = fixtureKey,
                    modelId = "claude-sonnet-4-6",
                    messages = listOf(PhoneDirectWireClient.AgentMessage.User("hi")),
                    protocol = PhoneDirectWireClient.WireProtocol.MESSAGES,
                ),
            )
            assertFalse(sseRes.ok)
            val sseErr = sseRes.errorMessage!!
            assertFalse(sseErr.contains(fixtureKey))
            assertFalse(sseErr.contains("t777"))
            assertTrue("Expected redacted marker in: $sseErr", sseErr.contains("***"))

            // 3. Caught exception message redaction
            mode.set("throw")
            val exRes = wire.streamAgentTurn(
                request = PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = base,
                    apiKey = fixtureKey,
                    modelId = "gpt-5",
                    messages = listOf(PhoneDirectWireClient.AgentMessage.User("hi")),
                    protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
                ),
                onTextDelta = {
                    throw IllegalStateException("Crash $fixtureKey https://bob:pw@host/v1?secret=s42")
                },
            )
            assertFalse(exRes.ok)
            val exErr = exRes.errorMessage!!
            assertFalse(exErr.contains(fixtureKey))
            assertFalse(exErr.contains("bob:pw"))
            assertFalse(exErr.contains("s42"))
            assertTrue("Expected redacted marker in: $exErr", exErr.contains("***"))

            // 4. Short keys (< 6 chars) do not corrupt normal error words
            assertEquals("Upstream error occurred", wire.redactErrorText("Upstream error occurred", "error"))
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun parseSse_handlesUtf8BomCrOnlyCoalescedFramesAndMultilineJson() {
        val bomAnthropic = "\uFEFFevent: message_start\rdata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":7}}}\r\r" +
            "event: content_block_delta\rdata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"bom-cr\"}}\r\r" +
            "event: message_stop\rdata: {\"type\":\"message_stop\"}\r\r"
        val bomRes = wire.parseSsePayloadForTest(bomAnthropic, PhoneDirectWireClient.WireProtocol.MESSAGES)
        assertTrue(bomRes.ok)
        assertEquals("bom-cr", bomRes.text)
        assertEquals(7, bomRes.usage.inputTokens)

        val coalescedChat = "data: {\"choices\":[{\"delta\":{\"content\":\"hi \"}}]}\n" +
            "data: {\"choices\":[{\"delta\":{\"content\":\"there\"}}]}\n" +
            "data: [DONE]\n\n"
        val coalRes = wire.parseSsePayloadForTest(coalescedChat, PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS)
        assertTrue(coalRes.ok)
        assertEquals("hi there", coalRes.text)

        val prettyChat = "data: {\ndata:   \"choices\": [{\"delta\": {\"content\": \"pretty\"}, \"finish_reason\": \"stop\"}]\ndata: }\n\n"
        val prettyRes = wire.parseSsePayloadForTest(prettyChat, PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS)
        assertTrue(prettyRes.ok)
        assertEquals("pretty", prettyRes.text)
    }

    @Test
    fun parseAnthropicSse_ordersThinkingBlocksByIndexWhenStopOmitted() {
        val sse = listOf(
            "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":5}}}\n\n",
            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"\"}}\n\n",
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"first\"}}\n\n",
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"sig0\"}}\n\n",
            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"redacted_thinking\",\"data\":\"red1\"}}\n\n",
            "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
        ).joinToString("")
        val res = wire.parseSsePayloadForTest(sse, PhoneDirectWireClient.WireProtocol.MESSAGES)
        assertTrue(res.ok)
        assertEquals(2, res.thinkingBlocks.size)
        assertEquals("first", res.thinkingBlocks[0].thinking)
        assertEquals("sig0", res.thinkingBlocks[0].signature)
        assertEquals("red1", res.thinkingBlocks[1].redactedData)
    }

    @Test
    fun buildAnthropicPayload_normalizesToolIdsAndSkipsEmptyUserCacheControl() {
        val validRegex = Regex("^[a-zA-Z0-9_-]+$")
        val raw = wire.buildAgentPayload(
            PhoneDirectWireClient.AgentWireRequest(
                baseUrl = "https://api.anthropic.com",
                apiKey = "k",
                modelId = "claude-sonnet-4-6",
                protocol = PhoneDirectWireClient.WireProtocol.MESSAGES,
                messages = listOf(
                    PhoneDirectWireClient.AgentMessage.User("run"),
                    PhoneDirectWireClient.AgentMessage.Assistant(
                        content = "",
                        toolCalls = listOf(
                            PhoneDirectWireClient.AgentToolCall("toolu_valid-1", "t0", "{}", buildJsonObject {}),
                            PhoneDirectWireClient.AgentToolCall("a_b", "t1", "{}", buildJsonObject {}),
                            PhoneDirectWireClient.AgentToolCall("functions.read_file:0", "read_file", "{}", buildJsonObject {}),
                            PhoneDirectWireClient.AgentToolCall("a.b", "t2", "{}", buildJsonObject {}),
                            PhoneDirectWireClient.AgentToolCall("a:b", "t3", "{}", buildJsonObject {}),
                        ),
                    ),
                    PhoneDirectWireClient.AgentMessage.ToolResult("toolu_valid-1", "r0"),
                    PhoneDirectWireClient.AgentMessage.ToolResult("a_b", "r1"),
                    PhoneDirectWireClient.AgentMessage.ToolResult("functions.read_file:0", "r2"),
                    PhoneDirectWireClient.AgentMessage.ToolResult("a.b", "r3"),
                    PhoneDirectWireClient.AgentMessage.ToolResult("a:b", "r4"),
                ),
            ),
        )
        val msgs = Json.parseToJsonElement(raw).jsonObject["messages"]!!.jsonArray
        val toolUseIds = msgs[1].jsonObject["content"]!!.jsonArray.map { it.jsonObject["id"]!!.jsonPrimitive.content }
        val toolResultIds = msgs[2].jsonObject["content"]!!.jsonArray.map { it.jsonObject["tool_use_id"]!!.jsonPrimitive.content }
        assertEquals("toolu_valid-1", toolUseIds[0])
        assertEquals("a_b", toolUseIds[1])
        assertEquals(toolUseIds, toolResultIds)
        assertEquals(toolUseIds.size, toolUseIds.toSet().size)
        assertTrue(toolUseIds.all { validRegex.matches(it) })

        val emptyUserRaw = wire.buildAgentPayload(
            PhoneDirectWireClient.AgentWireRequest(
                baseUrl = "https://api.anthropic.com",
                apiKey = "k",
                modelId = "claude-sonnet-4-6",
                protocol = PhoneDirectWireClient.WireProtocol.MESSAGES,
                messages = listOf(PhoneDirectWireClient.AgentMessage.User("")),
            ),
        )
        val emptyMsg = Json.parseToJsonElement(emptyUserRaw).jsonObject["messages"]!!.jsonArray[0].jsonObject
        assertEquals("", emptyMsg["content"]!!.jsonPrimitive.content)
        assertFalse(emptyUserRaw.contains("\"cache_control\""))
    }
}
