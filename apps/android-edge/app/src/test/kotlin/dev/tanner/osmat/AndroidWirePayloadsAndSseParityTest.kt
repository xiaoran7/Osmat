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

    @Test
    fun sseErrorGuards_suppressUnfinishedToolsRejectPingOnlyEofAndSurfaceAbnormalStops() {
        // 1. Anthropic: completed tool retained before mid-stream error, unfinished tool suppressed
        val anthErrSse = listOf(
            """event: message_start""" + "\n" + """data: {"type":"message_start","message":{"id":"m1"}}""",
            """event: content_block_start""" + "\n" + """data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tool_ok","name":"read_file"}}""",
            """event: content_block_delta""" + "\n" + """data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"a.txt\"}"}}""",
            """event: content_block_stop""" + "\n" + """data: {"type":"content_block_stop","index":0}""",
            """event: content_block_start""" + "\n" + """data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tool_cut","name":"write_file"}}""",
            """event: content_block_delta""" + "\n" + """data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"cut"}}""",
            """event: error""" + "\n" + """data: {"type":"error","error":{"message":"overloaded"}}""",
        ).joinToString("\n\n") + "\n\n"
        val anthErr = wire.parseSsePayloadForTest(anthErrSse, PhoneDirectWireClient.WireProtocol.MESSAGES)
        assertFalse(anthErr.ok)
        assertEquals("error", anthErr.stopReason)
        assertEquals("overloaded", anthErr.errorMessage)
        assertEquals(listOf("tool_ok"), anthErr.toolCalls.map { it.id })

        // 2. Anthropic: empty and ping-only streams report Unexpected EOF; ping + normal stream succeeds
        val anthPingOnly = wire.parseSsePayloadForTest(
            "event: ping\ndata: {\"type\":\"ping\"}\n\n",
            PhoneDirectWireClient.WireProtocol.MESSAGES,
        )
        assertFalse(anthPingOnly.ok)
        assertTrue(anthPingOnly.errorMessage.orEmpty().contains("no events"))

        val anthCtxExceeded = wire.parseSsePayloadForTest(
            listOf(
                """event: ping""" + "\n" + """data: {"type":"ping"}""",
                """event: message_start""" + "\n" + """data: {"type":"message_start","message":{"id":"m2"}}""",
                """event: content_block_delta""" + "\n" + """data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"partial"}}""",
                """event: message_delta""" + "\n" + """data: {"type":"message_delta","delta":{"stop_reason":"model_context_window_exceeded"}}""",
                """event: message_stop""" + "\n" + """data: {"type":"message_stop"}""",
            ).joinToString("\n\n") + "\n\n",
            PhoneDirectWireClient.WireProtocol.MESSAGES,
        )
        assertTrue(anthCtxExceeded.ok)
        assertEquals("length", anthCtxExceeded.stopReason)
        assertEquals("partial", anthCtxExceeded.text)

        val anthRefusal = wire.parseSsePayloadForTest(
            listOf(
                """event: message_start""" + "\n" + """data: {"type":"message_start","message":{"id":"m3"}}""",
                """event: message_delta""" + "\n" + """data: {"type":"message_delta","delta":{"stop_reason":"refusal"}}""",
                """event: message_stop""" + "\n" + """data: {"type":"message_stop"}""",
            ).joinToString("\n\n") + "\n\n",
            PhoneDirectWireClient.WireProtocol.MESSAGES,
        )
        assertFalse(anthRefusal.ok)
        assertEquals("error", anthRefusal.stopReason)
        assertTrue(anthRefusal.errorMessage.orEmpty().contains("refusal"))

        // 3. OpenAI Responses: unfinished tool suppressed on response.failed; refusal delta/part & content_filter handled
        val respFailed = wire.parseSsePayloadForTest(
            listOf(
                """event: response.created""" + "\n" + """data: {"type":"response.created","response":{"id":"r_err"}}""",
                """event: response.output_item.added""" + "\n" + """data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc_cut","call_id":"call_cut","name":"exec","arguments":""}}""",
                """event: response.function_call_arguments.delta""" + "\n" + """data: {"type":"response.function_call_arguments.delta","item_id":"fc_cut","delta":"{\"cmd\":"}""",
                """event: response.failed""" + "\n" + """data: {"type":"response.failed","response":{"error":{"message":"upstream_failed"}}}""",
            ).joinToString("\n\n") + "\n\n",
            PhoneDirectWireClient.WireProtocol.RESPONSES,
        )
        assertFalse(respFailed.ok)
        assertEquals("upstream_failed", respFailed.errorMessage)
        assertTrue(respFailed.toolCalls.isEmpty())

        val respFilter = wire.parseSsePayloadForTest(
            listOf(
                """event: response.created""" + "\n" + """data: {"type":"response.created","response":{"id":"r_cf"}}""",
                """event: response.refusal.delta""" + "\n" + """data: {"type":"response.refusal.delta","delta":"blocked_text"}""",
                """event: response.incomplete""" + "\n" + """data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"content_filter"}}}""",
            ).joinToString("\n\n") + "\n\n",
            PhoneDirectWireClient.WireProtocol.RESPONSES,
        )
        assertFalse(respFilter.ok)
        assertEquals("error", respFilter.stopReason)
        assertEquals("blocked_text", respFilter.text)
        assertTrue(respFilter.errorMessage.orEmpty().contains("content_filter"))

        val respRefusalPart = wire.parseSsePayloadForTest(
            """event: response.completed""" + "\n" + """data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","content":[{"type":"refusal","refusal":"policy_refusal"}]}]}}""" + "\n\n",
            PhoneDirectWireClient.WireProtocol.RESPONSES,
        )
        assertTrue(respRefusalPart.ok)
        assertEquals("policy_refusal", respRefusalPart.text)

        // 4. Chat Completions: unfinished tool suppressed on string error + [DONE]; delta.refusal & content_filter handled
        val chatErr = wire.parseSsePayloadForTest(
            listOf(
                """data: {"error":null,"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c_cut","function":{"name":"read_file","arguments":"{\"p\":"}}]}}]}""",
                """data: {"error":"upstream_timeout"}""",
                """data: [DONE]""",
            ).joinToString("\n\n") + "\n\n",
            PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
        )
        assertFalse(chatErr.ok)
        assertEquals("upstream_timeout", chatErr.errorMessage)
        assertTrue(chatErr.toolCalls.isEmpty())

        val chatFilter = wire.parseSsePayloadForTest(
            listOf(
                """data: {"choices":[{"delta":{"refusal":"filtered_out"}}]}""",
                """data: {"choices":[{"delta":{},"finish_reason":"content_filter"}]}""",
                """data: [DONE]""",
            ).joinToString("\n\n") + "\n\n",
            PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
        )
        assertFalse(chatFilter.ok)
        assertEquals("error", chatFilter.stopReason)
        assertEquals("filtered_out", chatFilter.text)
        assertTrue(chatFilter.errorMessage.orEmpty().contains("content_filter"))
    }
}
