package dev.tanner.osmat

import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.keepalive.PhoneWireGeminiAndPayloads
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.charset.StandardCharsets

/**
 * Wave-3.2 parity regression tests for Android direct-wire HTTP 200 Content-Type validation
 * (including secret redaction), empty/comment-only SSE EOF guards, Cloudflare 520/522/524 &
 * retry-after-ms backoff, OpenAI Responses argument/cancellation/dedup, and Gemini error/signature/usage.
 *
 * Author: Tanner
 */
class AndroidWireWave32ParityTest {

    private val wire = PhoneDirectWireClient()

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
    fun http200ContentTypeValidation_rejectsNonSseRedactsSecretsAndAllowsMissingHeader() {
        val fixtureKey = "sk-test-fixture-nonsse-0001"
        val htmlBody = "<html><body>Cloudflare Access Login for $fixtureKey at https://u:p@gw.example/v1?token=tok99</body></html>"
        val (port1, t1) = startOneShotHttpServer(
            listOf("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nConnection: close\r\n\r\n$htmlBody"),
        )
        val outHtml = wire.streamAgentTurn(
            PhoneDirectWireClient.AgentWireRequest(
                baseUrl = "http://127.0.0.1:$port1",
                apiKey = fixtureKey,
                modelId = "gpt-5",
                messages = listOf(PhoneDirectWireClient.AgentMessage.User("hi")),
                protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
            ),
        )
        t1.join(3_000)
        assertFalse(outHtml.ok)
        val err = outHtml.errorMessage.orEmpty()
        assertTrue(err.contains("text/html"))
        assertTrue(err.contains("Cloudflare Access Login"))
        assertFalse("Non-SSE error must redact API key: $err", err.contains(fixtureKey))
        assertFalse("Non-SSE error must redact URL userinfo: $err", err.contains("u:p"))
        assertFalse("Non-SSE error must redact URL query token: $err", err.contains("tok99"))
        assertTrue("Expected redacted marker in: $err", err.contains("***"))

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
        assertEquals("", outSig.thinkingBlocks[0].signature)
        assertEquals("sig_text_only", outSig.thinkingBlocks[0].thoughtSignature)
        assertEquals("", outSig.thinkingBlocks[1].signature)
        assertEquals("sig_trailing", outSig.thinkingBlocks[1].thoughtSignature)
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
