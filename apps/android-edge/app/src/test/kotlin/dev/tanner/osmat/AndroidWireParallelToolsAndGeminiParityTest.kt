package dev.tanner.osmat

import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.keepalive.PhoneWireGeminiAndPayloads
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SSLException
import javax.net.ssl.SSLHandshakeException

/**
 * Parity regression tests for Android native wire client parallel tool calls,
 * Gemini thought-signature replay and URL normalization, OpenAI effort gating,
 * minimal thinking budgets, TLS fail-fast, SSE cancellation, Cloudflare secret
 * redaction, and Anthropic multimodal whitespace-only text filtering.
 *
 * Author: Tanner
 */
class AndroidWireParallelToolsAndGeminiParityTest {

    private val wire = PhoneDirectWireClient()

    @Test
    fun responsesParallelTools_completedDoesNotOverwritePendingSiblingTool() {
        val sse = listOf(
            """event: response.created""" + "\n" + """data: {"type":"response.created","response":{"id":"resp_p1"}}""",
            """event: response.output_item.added""" + "\n" + """data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"item_0","call_id":"call_0","name":"read_file","arguments":""}}""",
            """event: response.output_item.added""" + "\n" + """data: {"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"item_1","call_id":"call_1","name":"list_dir","arguments":""}}""",
            """event: response.function_call_arguments.delta""" + "\n" + """data: {"type":"response.function_call_arguments.delta","item_id":"item_0","output_index":0,"delta":"{\"path\":\"a.kt\"}"}""",
            """event: response.function_call_arguments.delta""" + "\n" + """data: {"type":"response.function_call_arguments.delta","item_id":"item_1","output_index":1,"delta":"{\"dir\":\"src\"}"}""",
            """event: response.output_item.done""" + "\n" + """data: {"type":"response.output_item.done","output_index":0,"item":{"type":"function_call","id":"item_0","call_id":"call_0","name":"read_file","arguments":"{}"}}""",
            """event: response.completed""" + "\n" + """data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"function_call","id":"item_0","call_id":"call_0","name":"read_file","arguments":"{}"},{"type":"function_call","id":"item_1","call_id":"call_1","name":"list_dir","arguments":"{}"}]}}""",
        ).joinToString("\n\n") + "\n\n"

        val out = wire.parseSsePayloadForTest(sse, PhoneDirectWireClient.WireProtocol.RESPONSES)
        assertTrue("Expected ok=true, got err=${out.errorMessage}", out.ok)
        assertEquals("tool_use", out.stopReason)
        assertEquals(2, out.toolCalls.size)
        assertEquals("call_0", out.toolCalls[0].id)
        assertEquals("read_file", out.toolCalls[0].name)
        assertEquals("""{"path":"a.kt"}""", out.toolCalls[0].argumentsJson)
        assertEquals("call_1", out.toolCalls[1].id)
        assertEquals("list_dir", out.toolCalls[1].name)
        assertEquals("""{"dir":"src"}""", out.toolCalls[1].argumentsJson)
    }

    @Test
    fun responsesSingleFallback_stillWorksWhenItemIdAndOutputIndexOmitted() {
        val sse = listOf(
            """event: response.created""" + "\n" + """data: {"type":"response.created","response":{"id":"resp_s1"}}""",
            """event: response.output_item.added""" + "\n" + """data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"item_solo","call_id":"call_solo","name":"echo","arguments":""}}""",
            """event: response.function_call_arguments.delta""" + "\n" + """data: {"type":"response.function_call_arguments.delta","delta":"{\"msg\":\"hi\"}"}""",
            """event: response.output_item.done""" + "\n" + """data: {"type":"response.output_item.done","item":{"type":"function_call","name":"echo","arguments":"{}"}}""",
            """event: response.completed""" + "\n" + """data: {"type":"response.completed","response":{"status":"completed","output":[]}}""",
        ).joinToString("\n\n") + "\n\n"

        val out = wire.parseSsePayloadForTest(sse, PhoneDirectWireClient.WireProtocol.RESPONSES)
        assertTrue("Expected ok=true, got err=${out.errorMessage}", out.ok)
        assertEquals(1, out.toolCalls.size)
        assertEquals("call_solo", out.toolCalls[0].id)
        assertEquals("""{"msg":"hi"}""", out.toolCalls[0].argumentsJson)
    }

    @Test
    fun chatCompletionsParallelTools_prefersExistingByIdWhenProviderReusesIndexZero() {
        val sse = listOf(
            """data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_alpha","function":{"name":"read_file","arguments":"{\"path\":"}}]}}]}""",
            """data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_beta","function":{"name":"list_dir","arguments":"{\"dir\":"}}]}}]}""",
            """data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_alpha","function":{"arguments":"\"a.txt\"}"}}]}}]}""",
            """data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_beta","function":{"arguments":"\"/tmp\"}"}}]}}]}""",
            """data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}""",
            """data: [DONE]""",
        ).joinToString("\n\n") + "\n\n"

        val out = wire.parseSsePayloadForTest(sse, PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS)
        assertTrue("Expected ok=true, got err=${out.errorMessage}", out.ok)
        assertEquals("tool_use", out.stopReason)
        assertEquals(2, out.toolCalls.size)
        assertEquals("call_alpha", out.toolCalls[0].id)
        assertEquals("read_file", out.toolCalls[0].name)
        assertEquals("""{"path":"a.txt"}""", out.toolCalls[0].argumentsJson)
        assertEquals("call_beta", out.toolCalls[1].id)
        assertEquals("list_dir", out.toolCalls[1].name)
        assertEquals("""{"dir":"/tmp"}""", out.toolCalls[1].argumentsJson)
    }

    @Test
    fun geminiThoughtState_clearsPendingThoughtOnNonThoughtPartsAndReplaysWithoutStaleThoughtBlock() {
        val sse = listOf(
            """data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"scratchpad reasoning without sig"}]}}]}""",
            """data: {"candidates":[{"content":{"parts":[{"text":"Final answer","thoughtSignature":"sig_answer_1"}]}}]}""",
            """data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"tool reasoning without sig"}]}}]}""",
            """data: {"candidates":[{"content":{"parts":[{"functionCall":{"id":"g_call_1","name":"ping","args":{"host":"127.0.0.1"}},"thoughtSignature":"sig_fn_1"}]},"finishReason":"STOP"}]}""",
        ).joinToString("\n\n") + "\n\n"

        val out = wire.parseSsePayloadForTest(sse, PhoneDirectWireClient.WireProtocol.GEMINI)
        assertTrue("Expected ok=true, got err=${out.errorMessage}", out.ok)
        assertEquals("Final answer", out.text)
        assertEquals(1, out.thinkingBlocks.size)
        assertEquals("", out.thinkingBlocks[0].thinking)
        assertEquals("", out.thinkingBlocks[0].signature)
        assertEquals("sig_answer_1", out.thinkingBlocks[0].thoughtSignature)
        assertEquals(1, out.toolCalls.size)
        assertEquals("sig_fn_1", out.toolCalls[0].thoughtSignature)

        val replayPayload = Json.parseToJsonElement(
            PhoneWireGeminiAndPayloads.buildPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "https://generativelanguage.googleapis.com",
                    apiKey = "synthetic-key",
                    modelId = "gemini-2.5-pro",
                    protocol = PhoneDirectWireClient.WireProtocol.GEMINI,
                    messages = listOf(
                        PhoneDirectWireClient.AgentMessage.User("ping local"),
                        PhoneDirectWireClient.AgentMessage.Assistant(
                            content = out.text,
                            toolCalls = out.toolCalls,
                            thinkingBlocks = out.thinkingBlocks,
                        ),
                    ),
                ),
            ),
        ).jsonObject

        val modelParts = replayPayload["contents"]!!.jsonArray[1].jsonObject["parts"]!!.jsonArray
        assertTrue(
            "Non-thought signature must not replay as a stale thought:true part",
            modelParts.none { it.jsonObject["thought"]?.jsonPrimitive?.content == "true" },
        )
        assertEquals("Final answer", modelParts[0].jsonObject["text"]?.jsonPrimitive?.content)
        assertEquals("sig_answer_1", modelParts[0].jsonObject["thoughtSignature"]?.jsonPrimitive?.content)
        assertEquals("sig_fn_1", modelParts[1].jsonObject["thoughtSignature"]?.jsonPrimitive?.content)
    }

    @Test
    fun geminiUrlNormalization_stripsTrailingV1BetaModelsWithoutDoublingAndPreservesGatewayPrefix() {
        val directClean = PhoneWireGeminiAndPayloads.resolveCleanBase("https://generativelanguage.googleapis.com/v1beta/models")
        assertEquals("https://generativelanguage.googleapis.com", directClean)
        val directTarget = PhoneWireGeminiAndPayloads.resolveTargetUrl(
            directClean,
            PhoneDirectWireClient.WireProtocol.GEMINI,
            "google/gemini-2.5-pro",
        )
        assertEquals(
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
            directTarget,
        )

        val gatewayClean = PhoneWireGeminiAndPayloads.resolveCleanBase("https://gateway.example.com/proxy/gemini/v1beta/models/")
        assertEquals("https://gateway.example.com/proxy/gemini", gatewayClean)
        val gatewayTarget = PhoneWireGeminiAndPayloads.resolveTargetUrl(
            gatewayClean,
            PhoneDirectWireClient.WireProtocol.GEMINI,
            "gemini-2.5-flash",
        )
        assertEquals(
            "https://gateway.example.com/proxy/gemini/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
            gatewayTarget,
        )
    }

    @Test
    fun openAiEffort_omitsEffortForNonReasoningModelsEvenForExtendedEffortNames() {
        for (effort in listOf("minimal", "max", "ultra", "persistent", "high")) {
            val chatPayload = Json.parseToJsonElement(
                PhoneWireGeminiAndPayloads.buildPayload(
                    PhoneDirectWireClient.AgentWireRequest(
                        baseUrl = "https://api.openai.com",
                        apiKey = "synthetic-key",
                        modelId = "gpt-4o",
                        protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
                        reasoningEffort = effort,
                        messages = listOf(PhoneDirectWireClient.AgentMessage.User("hello")),
                    ),
                ),
            ).jsonObject
            assertNull("gpt-4o must omit reasoning_effort for $effort", chatPayload["reasoning_effort"])

            val respPayload = Json.parseToJsonElement(
                PhoneWireGeminiAndPayloads.buildPayload(
                    PhoneDirectWireClient.AgentWireRequest(
                        baseUrl = "https://api.openai.com",
                        apiKey = "synthetic-key",
                        modelId = "gpt-4.1",
                        protocol = PhoneDirectWireClient.WireProtocol.RESPONSES,
                        reasoningEffort = effort,
                        messages = listOf(PhoneDirectWireClient.AgentMessage.User("hello")),
                    ),
                ),
            ).jsonObject
            assertNull("gpt-4.1 must omit reasoning for $effort", respPayload["reasoning"])
        }

        val reasoningPayload = Json.parseToJsonElement(
            PhoneWireGeminiAndPayloads.buildPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "https://api.openai.com",
                    apiKey = "synthetic-key",
                    modelId = "gpt-5",
                    protocol = PhoneDirectWireClient.WireProtocol.RESPONSES,
                    reasoningEffort = "minimal",
                    messages = listOf(PhoneDirectWireClient.AgentMessage.User("hello")),
                ),
            ),
        ).jsonObject
        assertEquals("minimal", reasoningPayload["reasoning"]!!.jsonObject["effort"]!!.jsonPrimitive.content)
    }

    @Test
    fun minimalEffortBudgets_mapTo1024ForAnthropicAnd512ForGemini() {
        val anthropicPayload = Json.parseToJsonElement(
            PhoneWireGeminiAndPayloads.buildPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "https://api.anthropic.com",
                    apiKey = "synthetic-key",
                    modelId = "claude-sonnet-4-5",
                    protocol = PhoneDirectWireClient.WireProtocol.MESSAGES,
                    reasoningEffort = "minimal",
                    messages = listOf(PhoneDirectWireClient.AgentMessage.User("hello")),
                ),
            ),
        ).jsonObject
        assertEquals(1024, anthropicPayload["thinking"]!!.jsonObject["budget_tokens"]!!.jsonPrimitive.intOrNull)

        val geminiPayload = Json.parseToJsonElement(
            PhoneWireGeminiAndPayloads.buildPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "https://generativelanguage.googleapis.com",
                    apiKey = "synthetic-key",
                    modelId = "gemini-2.5-pro",
                    protocol = PhoneDirectWireClient.WireProtocol.GEMINI,
                    reasoningEffort = "minimal",
                    messages = listOf(PhoneDirectWireClient.AgentMessage.User("hello")),
                ),
            ),
        ).jsonObject
        val thinkingCfg = geminiPayload["generationConfig"]!!.jsonObject["thinkingConfig"]!!.jsonObject
        assertEquals(512, thinkingCfg["thinkingBudget"]!!.jsonPrimitive.intOrNull)
    }

    @Test
    fun transportRetry_failsFastOnSslExceptionsWhileRetryingTransientIo() {
        assertFalse(PhoneWireGeminiAndPayloads.isRetryableTransportError(SSLHandshakeException("cert expired")))
        assertFalse(PhoneWireGeminiAndPayloads.isRetryableTransportError(SSLException("tls alert")))
        assertTrue(PhoneWireGeminiAndPayloads.isRetryableTransportError(SocketTimeoutException("timed out")))
        assertTrue(PhoneWireGeminiAndPayloads.isRetryableTransportError(ConnectException("refused")))
    }

    @Test
    fun sseReader_returnsCancelledOutcomeMidStreamWhenCancelledCallbackFlips() {
        val cancelled = AtomicBoolean(false)
        val received = StringBuilder()
        val sse = listOf(
            """data: {"choices":[{"delta":{"content":"first"}}]}""",
            """data: {"choices":[{"delta":{"content":"second"}}]}""",
            """data: {"choices":[{"delta":{},"finish_reason":"stop"}]}""",
        ).joinToString("\n\n") + "\n\n"

        val out = wire.parseSsePayloadForTest(
            rawSseText = sse,
            protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
            onTextDelta = { delta ->
                received.append(delta)
                cancelled.set(true)
            },
            isCancelled = { cancelled.get() },
        )

        assertFalse(out.ok)
        assertEquals("cancelled", out.stopReason)
        assertEquals("Wire request cancelled.", out.errorMessage)
        assertEquals("first", received.toString())
    }

    @Test
    fun redactErrorText_redactsCloudflareAccessClientSecretFromPatternsAndExtraHeaders() {
        val raw = "Access denied: CF-Access-Client-Secret: cf_secret_inline_999; payload={\"cf-access-client-secret\":\"cf_secret_json_888\"} raw=cf_header_secret_777"
        val redacted = wire.redactErrorText(
            rawMessage = raw,
            secretToRedact = "api_key_666666",
            extraHeaders = mapOf("CF-Access-Client-Secret" to "cf_header_secret_777"),
        )
        assertFalse("Inline CF secret must be redacted: $redacted", redacted.contains("cf_secret_inline_999"))
        assertFalse("JSON CF secret must be redacted: $redacted", redacted.contains("cf_secret_json_888"))
        assertFalse("Header CF secret must be redacted: $redacted", redacted.contains("cf_header_secret_777"))
    }

    @Test
    fun anthropicMultimodal_omitsWhitespaceOnlyTextBlocksInUserAndToolResult() {
        val img = PhoneDirectWireClient.WireImageAttachment(mediaType = "image/png", dataBase64 = "iVBORw0KGgo=")
        val payload = Json.parseToJsonElement(
            PhoneWireGeminiAndPayloads.buildPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "https://api.anthropic.com",
                    apiKey = "synthetic-key",
                    modelId = "claude-sonnet-4-5",
                    protocol = PhoneDirectWireClient.WireProtocol.MESSAGES,
                    messages = listOf(
                        PhoneDirectWireClient.AgentMessage.User(content = "   \t\n  ", images = listOf(img)),
                        PhoneDirectWireClient.AgentMessage.Assistant(
                            content = "",
                            toolCalls = listOf(
                                PhoneDirectWireClient.AgentToolCall(
                                    id = "toolu_1",
                                    name = "snap",
                                    argumentsJson = "{}",
                                    arguments = Json.parseToJsonElement("{}").jsonObject,
                                ),
                            ),
                        ),
                        PhoneDirectWireClient.AgentMessage.ToolResult(
                            toolCallId = "toolu_1",
                            content = "  \n\t ",
                            toolName = "snap",
                            images = listOf(img),
                        ),
                    ),
                ),
            ),
        ).jsonObject

        val messages = payload["messages"]!!.jsonArray
        val userBlocks = messages[0].jsonObject["content"]!!.jsonArray
        assertEquals(1, userBlocks.size)
        assertEquals("image", userBlocks[0].jsonObject["type"]!!.jsonPrimitive.content)

        val toolResultContent = messages[2].jsonObject["content"]!!.jsonArray[0].jsonObject["content"]!!.jsonArray
        assertEquals(1, toolResultContent.size)
        assertEquals("image", toolResultContent[0].jsonObject["type"]!!.jsonPrimitive.content)
    }
}
