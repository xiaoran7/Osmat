package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentMessage
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentWireRequest
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.WireProtocol
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.ByteArrayInputStream
import java.io.IOException
import java.io.InputStream
import java.io.InputStreamReader
import java.io.Reader
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.nio.charset.StandardCharsets
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Android SSE parity tests for ping-only EOF, refusal/content_filter stop reasons,
 * and guarding unfinished tool flushes on stream errors via [PhoneDirectWireClient]
 * and [dev.tanner.osmat.keepalive.PhoneWireSseProcessors].
 *
 * Author: Tanner
 */
class AndroidWireSseErrorAndRefusalParityTest {
    private val wire = PhoneDirectWireClient()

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

        // 2. Anthropic: event:ping and data-only ping streams report Unexpected EOF; ping + normal stream succeeds
        for (rawPing in listOf(
            "event: ping\ndata: {\"type\":\"ping\"}\n\n",
            "data: {\"type\":\"ping\"}\n\n",
        )) {
            val anthPingOnly = wire.parseSsePayloadForTest(rawPing, PhoneDirectWireClient.WireProtocol.MESSAGES)
            assertFalse(anthPingOnly.ok)
            assertTrue(anthPingOnly.errorMessage.orEmpty().contains("no events"))
        }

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

    @Test
    fun responsesFailedAndError_preserveUsageAndClearPendingTools() {
        val failedSse = listOf(
            """event: response.created""" + "\n" + """data: {"type":"response.created","response":{"id":"r_fail_u"}}""",
            """event: response.output_text.delta""" + "\n" + """data: {"type":"response.output_text.delta","delta":"partial text"}""",
            """event: response.output_item.added""" + "\n" + """data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"fc_u","call_id":"call_u","name":"exec","arguments":""}}""",
            """event: response.failed""" + "\n" + """data: {"type":"response.failed","response":{"error":{"message":"rate_limit_exceeded"},"usage":{"input_tokens":120,"output_tokens":45,"input_tokens_details":{"cached_tokens":30,"cache_write_tokens":10}}}}""",
        ).joinToString("\n\n") + "\n\n"

        val out = wire.parseSsePayloadForTest(failedSse, WireProtocol.RESPONSES)
        assertFalse(out.ok)
        assertEquals("error", out.stopReason)
        assertEquals("rate_limit_exceeded", out.errorMessage)
        assertEquals("partial text", out.text)
        assertTrue(out.toolCalls.isEmpty())
        assertEquals(120, out.usage.inputTokens)
        assertEquals(45, out.usage.outputTokens)
        assertEquals(30, out.usage.cacheReadTokens)
        assertEquals(10, out.usage.cacheWriteTokens)
        assertEquals(120, out.usage.totalInputTokens)
    }

    @Test
    fun midStreamIoExceptionAndCancel_preservePartialOutputThinkingCompletedToolsAndUsage() {
        val frames = listOf(
            "event: message_start",
            """data: {"type":"message_start","message":{"id":"m_drop","usage":{"input_tokens":200,"output_tokens":12,"cache_read_input_tokens":50}}}""",
            "",
            "event: content_block_start",
            """data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"plan step"}}""",
            "",
            "event: content_block_delta",
            """data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_1"}}""",
            "",
            "event: content_block_start",
            """data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":"Hello "}}""",
            "",
            "event: content_block_delta",
            """data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"world"}}""",
            "",
            "event: content_block_start",
            """data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"tool_done","name":"read_file"}}""",
            "",
            "event: content_block_delta",
            """data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"a.txt\"}"}}""",
            "",
            "event: content_block_stop",
            """data: {"type":"content_block_stop","index":2}""",
            "",
            "event: content_block_start",
            """data: {"type":"content_block_start","index":3,"content_block":{"type":"tool_use","id":"tool_half","name":"write_file"}}""",
            "",
            "event: content_block_delta",
            """data: {"type":"content_block_delta","index":3,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"cut"}}""",
            "",
        )

        // 1. Mid-stream IOException after frames preserves partial state & usage, suppresses unfinished tool
        val failingReader = object : BufferedReader(Reader.nullReader()) {
            private var idx = 0
            override fun readLine(): String? {
                if (idx < frames.size) return frames[idx++]
                throw IOException("Connection reset by peer")
            }
        }
        val ioOutcome = wire.parseSseReaderForTest(failingReader, WireProtocol.MESSAGES)
        assertFalse(ioOutcome.ok)
        assertEquals("error", ioOutcome.stopReason)
        assertEquals("Connection reset by peer", ioOutcome.errorMessage)
        assertEquals("Hello world", ioOutcome.text)
        assertEquals("plan step", ioOutcome.thinking)
        assertEquals(1, ioOutcome.thinkingBlocks.size)
        assertEquals("sig_1", ioOutcome.thinkingBlocks[0].signature)
        assertEquals(listOf("tool_done"), ioOutcome.toolCalls.map { it.id })
        assertEquals(200, ioOutcome.usage.inputTokens)
        assertEquals(12, ioOutcome.usage.outputTokens)
        assertEquals(50, ioOutcome.usage.cacheReadTokens)
        assertEquals(250, ioOutcome.usage.totalInputTokens)

        // 2. Mid-stream cancellation after frames preserves partial state & usage with stopReason = cancelled
        val cancelled = AtomicBoolean(false)
        val cancelReader = object : BufferedReader(Reader.nullReader()) {
            private var idx = 0
            override fun readLine(): String? {
                if (idx < frames.size) return frames[idx++]
                cancelled.set(true)
                throw IOException("Socket closed")
            }
        }
        val cancelOutcome = wire.parseSseReaderForTest(
            cancelReader,
            WireProtocol.MESSAGES,
            isCancelled = { cancelled.get() },
        )
        assertFalse(cancelOutcome.ok)
        assertEquals("cancelled", cancelOutcome.stopReason)
        assertEquals("Wire request cancelled.", cancelOutcome.errorMessage)
        assertEquals("Hello world", cancelOutcome.text)
        assertEquals("plan step", cancelOutcome.thinking)
        assertEquals(listOf("tool_done"), cancelOutcome.toolCalls.map { it.id })
        assertEquals(200, cancelOutcome.usage.inputTokens)
        assertEquals(12, cancelOutcome.usage.outputTokens)
        assertEquals(50, cancelOutcome.usage.cacheReadTokens)

        // 3. Pre-first-frame IOException still rethrows so streamAgentTurn retries initial transport failure
        val hits = AtomicInteger(0)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            server.createContext("/") { ex ->
                val attempt = hits.incrementAndGet()
                if (attempt == 1) {
                    ex.close()
                } else {
                    val sse = "data: {\"choices\":[{\"delta\":{\"content\":\"retry_ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"
                    val bytes = sse.toByteArray(StandardCharsets.UTF_8)
                    ex.responseHeaders.add("Content-Type", "text/event-stream; charset=utf-8")
                    ex.sendResponseHeaders(200, bytes.size.toLong())
                    ex.responseBody.use { it.write(bytes) }
                }
            }
            server.start()
            val retryOut = wire.streamAgentTurn(
                AgentWireRequest(
                    baseUrl = "http://127.0.0.1:${server.address.port}/v1",
                    apiKey = "sk-test-retry-io",
                    modelId = "gpt-4.1",
                    messages = listOf(AgentMessage.User("ping")),
                    protocol = WireProtocol.CHAT_COMPLETIONS,
                ),
            )
            assertTrue("Expected retry recovery, err=${retryOut.errorMessage}", retryOut.ok)
            assertEquals("retry_ok", retryOut.text)
            assertEquals(2, hits.get())
        } finally {
            server.stop(0)
        }
    }

    private fun runWithChunkedSseServer(
        handler: (attempt: Int) -> Pair<String, Boolean>,
        block: (port: Int, hits: AtomicInteger) -> Unit,
    ) {
        val hits = AtomicInteger(0)
        val closed = AtomicBoolean(false)
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val worker = Thread {
            while (!closed.get()) {
                val sock = try {
                    server.accept()
                } catch (_: IOException) {
                    break
                }
                sock.use { s ->
                    val input = s.getInputStream()
                    val headerBuf = StringBuilder()
                    while (!headerBuf.endsWith("\r\n\r\n")) {
                        val b = input.read()
                        if (b < 0) break
                        headerBuf.append(b.toChar())
                    }
                    val contentLen = Regex("""(?im)^content-length:\s*(\d+)""")
                        .find(headerBuf)?.groupValues?.get(1)?.toIntOrNull() ?: 0
                    var remaining = contentLen
                    val drain = ByteArray(1024)
                    while (remaining > 0) {
                        val n = input.read(drain, 0, minOf(drain.size, remaining))
                        if (n < 0) break
                        remaining -= n
                    }
                    val (payload, finishChunked) = handler(hits.incrementAndGet())
                    val bytes = payload.toByteArray(StandardCharsets.UTF_8)
                    val out = s.getOutputStream()
                    out.write(
                        ("HTTP/1.1 200 OK\r\n" +
                            "Content-Type: text/event-stream; charset=utf-8\r\n" +
                            "Transfer-Encoding: chunked\r\n" +
                            "Connection: close\r\n\r\n" +
                            "${bytes.size.toString(16)}\r\n").toByteArray(StandardCharsets.US_ASCII),
                    )
                    out.write(bytes)
                    out.write(if (finishChunked) "\r\n0\r\n\r\n".toByteArray(StandardCharsets.US_ASCII) else "\r\n".toByteArray(StandardCharsets.US_ASCII))
                    out.flush()
                }
            }
        }
        worker.isDaemon = true
        worker.start()
        try {
            block(server.localPort, hits)
        } finally {
            closed.set(true)
            runCatching { server.close() }
            worker.join(2_000L)
        }
    }

    @Test
    fun preDeltaIoExceptionAfterMetadataFrames_retriesForAnthropicAndResponsesButNotAfterToolDelta() {
        // 1. Anthropic: IOException after message_start (pre-delta) retries and recovers on attempt 2
        val anthOkSse = listOf(
            "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"m_ok\"}}",
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"anth_recovered\"}}",
            "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"}}",
            "event: message_stop\ndata: {\"type\":\"message_stop\"}",
        ).joinToString("\n\n") + "\n\n"
        runWithChunkedSseServer(
            handler = { attempt ->
                if (attempt == 1) {
                    "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"m_pre\"}}\n\n" to false
                } else {
                    anthOkSse to true
                }
            },
        ) { port, hits ->
            val out = wire.streamAgentTurn(
                AgentWireRequest(
                    baseUrl = "http://127.0.0.1:$port/v1",
                    apiKey = "sk-anth-retry",
                    modelId = "claude-sonnet-4-5",
                    messages = listOf(AgentMessage.User("hi")),
                    protocol = WireProtocol.MESSAGES,
                ),
            )
            assertTrue("Expected Anthropic pre-delta retry recovery, err=${out.errorMessage}", out.ok)
            assertEquals("anth_recovered", out.text)
            assertEquals(2, hits.get())
        }

        // 2. OpenAI Responses: IOException after response.created (pre-delta) retries and recovers on attempt 2
        val respOkSse = listOf(
            "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"r_ok\"}}",
            "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"resp_recovered\"}",
            "event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}",
        ).joinToString("\n\n") + "\n\n"
        runWithChunkedSseServer(
            handler = { attempt ->
                if (attempt == 1) {
                    "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"r_pre\"}}\n\n" to false
                } else {
                    respOkSse to true
                }
            },
        ) { port, hits ->
            val out = wire.streamAgentTurn(
                AgentWireRequest(
                    baseUrl = "http://127.0.0.1:$port/v1",
                    apiKey = "sk-resp-retry",
                    modelId = "gpt-5",
                    messages = listOf(AgentMessage.User("hi")),
                    protocol = WireProtocol.RESPONSES,
                ),
            )
            assertTrue("Expected Responses pre-delta retry recovery, err=${out.errorMessage}", out.ok)
            assertEquals("resp_recovered", out.text)
            assertEquals(2, hits.get())
        }

        // 3. Post-tool-delta IOException must NOT retry (firstDeltaEmitted == true)
        val toolDropSse = listOf(
            "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"m_tool\"}}",
            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"tool_1\",\"name\":\"read_file\"}}",
        ).joinToString("\n\n") + "\n\n"
        runWithChunkedSseServer(handler = { toolDropSse to false }) { port, hits ->
            val out = wire.streamAgentTurn(
                AgentWireRequest(
                    baseUrl = "http://127.0.0.1:$port/v1",
                    apiKey = "sk-tool-noretry",
                    modelId = "claude-sonnet-4-5",
                    messages = listOf(AgentMessage.User("run tool")),
                    protocol = WireProtocol.MESSAGES,
                ),
            )
            assertFalse(out.ok)
            assertEquals("error", out.stopReason)
            assertEquals("Must not retry after tool_use delta", 1, hits.get())
            assertTrue("Unfinished tool must be suppressed on IOException", out.toolCalls.isEmpty())
        }
    }

    @Test
    fun chatCompletionsFinishReasonError_failsStreamSuppressesUnfinishedToolsAndPreservesEarlierError() {
        val errorFinish = wire.parseSsePayloadForTest(
            listOf(
                """data: {"choices":[{"delta":{"content":"partial ","tool_calls":[{"index":0,"id":"call_cut","function":{"name":"read_file","arguments":"{\"path\":"}}]}}]}""",
                """data: {"choices":[{"delta":{},"finish_reason":"error"}]}""",
                """data: [DONE]""",
            ).joinToString("\n\n") + "\n\n",
            WireProtocol.CHAT_COMPLETIONS,
        )
        assertFalse(errorFinish.ok)
        assertEquals("error", errorFinish.stopReason)
        assertTrue(errorFinish.errorMessage.orEmpty().contains("error"))
        assertEquals("partial ", errorFinish.text)
        assertTrue("Unfinished tool must not be flushed when finish_reason == error", errorFinish.toolCalls.isEmpty())

        val earlierErrorPreserved = wire.parseSsePayloadForTest(
            listOf(
                """data: {"error":{"message":"upstream_provider_failure"}}""",
                """data: {"choices":[{"delta":{},"finish_reason":"error"}]}""",
                """data: [DONE]""",
            ).joinToString("\n\n") + "\n\n",
            WireProtocol.CHAT_COMPLETIONS,
        )
        assertFalse(earlierErrorPreserved.ok)
        assertEquals("error", earlierErrorPreserved.stopReason)
        assertEquals("upstream_provider_failure", earlierErrorPreserved.errorMessage)
    }

    private fun oneByteUtf8Reader(rawSse: String): BufferedReader {
        val delegate = ByteArrayInputStream(rawSse.toByteArray(StandardCharsets.UTF_8))
        val singleByteStream = object : InputStream() {
            override fun read(): Int = delegate.read()
            override fun read(b: ByteArray, off: Int, len: Int): Int {
                if (len <= 0) return 0
                val v = delegate.read()
                if (v == -1) return -1
                b[off] = v.toByte()
                return 1
            }
        }
        return BufferedReader(InputStreamReader(singleByteStream, StandardCharsets.UTF_8))
    }

    @Test
    fun responsesTextCollector_preservesMultiItemTextAcrossDeltaModesAndSingleByteUtf8() {
        val outputJson = """[{"type":"message","id":"item-0","content":[{"type":"output_text","text":"前言"}]},{"type":"message","id":"item-1","content":[{"type":"output_text","text":"完整答案"}]}]"""
        for (mode in listOf("none", "prefix", "complete")) {
            val frames = mutableListOf<String>()
            if (mode != "none") {
                val deltaText = if (mode == "prefix") "前" else "前言"
                frames.add("""event: response.output_text.delta""" + "\n" + """data: {"type":"response.output_text.delta","item_id":"item-0","delta":"$deltaText"}""")
                frames.add("""event: response.output_item.done""" + "\n" + """data: {"type":"response.output_item.done","output_index":0,"item":{"type":"message","id":"item-0","content":[{"type":"output_text","text":"前言"}]}}""")
            }
            frames.add("""event: response.completed""" + "\n" + """data: {"type":"response.completed","response":{"status":"completed","output":$outputJson}}""")
            val rawSse = frames.joinToString("\n\n") + "\n\n"
            val deltas = ArrayList<String>()
            val out = wire.parseSseReaderForTest(
                oneByteUtf8Reader(rawSse),
                WireProtocol.RESPONSES,
                onTextDelta = { deltas.add(it) },
            )
            assertTrue("mode=$mode err=${out.errorMessage}", out.ok)
            assertEquals("mode=$mode", "前言完整答案", out.text)
            assertEquals("mode=$mode", out.text, deltas.joinToString(""))
        }

        // Non-prefix final text in response.completed is ignored instead of duplicating or corrupting streamed text
        val nonPrefixSse = listOf(
            """event: response.output_text.delta""" + "\n" + """data: {"type":"response.output_text.delta","item_id":"item-x","delta":"streamed_abc"}""",
            """event: response.completed""" + "\n" + """data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","id":"item-x","content":[{"type":"output_text","text":"different_xyz"}]}]}}""",
        ).joinToString("\n\n") + "\n\n"
        val nonPrefixOut = wire.parseSsePayloadForTest(nonPrefixSse, WireProtocol.RESPONSES)
        assertTrue(nonPrefixOut.ok)
        assertEquals("streamed_abc", nonPrefixOut.text)
    }

    @Test
    fun responsesEofAndDoneFallback_rejectsDeltaOnlyDisconnectAndGuardsLifecycleStart() {
        // 1. Delta-only disconnect without response.created/in_progress or terminal event fails with Unexpected EOF
        val deltaOnly = wire.parseSsePayloadForTest(
            """event: response.output_text.delta""" + "\n" + """data: {"type":"response.output_text.delta","delta":"partial"}""" + "\n\n",
            WireProtocol.RESPONSES,
        )
        assertFalse(deltaOnly.ok)
        assertEquals("error", deltaOnly.stopReason)
        assertEquals("partial", deltaOnly.text)
        assertTrue(deltaOnly.errorMessage.orEmpty().contains("Unexpected EOF"))

        // 2. [DONE] fallback succeeds only when no lifecycle start event was observed
        val doneFallback = wire.parseSsePayloadForTest(
            """data: {"type":"response.output_text.delta","delta":"via_done"}""" + "\n\n" + "data: [DONE]\n\n",
            WireProtocol.RESPONSES,
        )
        assertTrue("err=${doneFallback.errorMessage}", doneFallback.ok)
        assertEquals("via_done", doneFallback.text)

        // 3. [DONE] does NOT mask missing terminal event after response.created
        val doneAfterStart = wire.parseSsePayloadForTest(
            listOf(
                """event: response.created""" + "\n" + """data: {"type":"response.created","response":{"id":"r_1"}}""",
                """event: response.output_text.delta""" + "\n" + """data: {"type":"response.output_text.delta","delta":"cut_mid"}""",
                """data: [DONE]""",
            ).joinToString("\n\n") + "\n\n",
            WireProtocol.RESPONSES,
        )
        assertFalse(doneAfterStart.ok)
        assertEquals("error", doneAfterStart.stopReason)
        assertEquals("cut_mid", doneAfterStart.text)
        assertTrue(doneAfterStart.errorMessage.orEmpty().contains("Unexpected EOF"))

        // 4. [DONE]-only stream with no JSON events still fails with no events
        val doneOnly = wire.parseSsePayloadForTest("data: [DONE]\n\n", WireProtocol.RESPONSES)
        assertFalse(doneOnly.ok)
        assertTrue(doneOnly.errorMessage.orEmpty().contains("no events"))
    }

    @Test
    fun anthropicMessageDelta_preservesPositivePromptAndCacheUsageAcrossZeroUpdates() {
        // 1. Zero prompt/cache fields with positive output_tokens in message_delta preserve message_start totals
        val preserved = wire.parseSsePayloadForTest(
            listOf(
                """event: message_start""" + "\n" + """data: {"type":"message_start","message":{"id":"m1","usage":{"input_tokens":12000,"cache_read_input_tokens":48000,"cache_creation_input_tokens":2000,"output_tokens":1}}}""",
                """event: message_delta""" + "\n" + """data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":0,"cache_read_input_tokens":0,"cache_creation_input_tokens":0,"output_tokens":85}}""",
                """event: message_stop""" + "\n" + """data: {"type":"message_stop"}""",
            ).joinToString("\n\n") + "\n\n",
            WireProtocol.MESSAGES,
        )
        assertTrue(preserved.ok)
        assertEquals(12000, preserved.usage.inputTokens)
        assertEquals(85, preserved.usage.outputTokens)
        assertEquals(48000, preserved.usage.cacheReadTokens)
        assertEquals(2000, preserved.usage.cacheWriteTokens)
        assertEquals(62000, preserved.usage.totalInputTokens)
        assertEquals(62000, preserved.usage.cacheInputTokens)

        // 2. All-zero message_delta after positive message_start leaves prior positive usage untouched
        val allZero = wire.parseSsePayloadForTest(
            listOf(
                """event: message_start""" + "\n" + """data: {"type":"message_start","message":{"id":"m2","usage":{"input_tokens":12000,"cache_read_input_tokens":48000,"cache_creation_input_tokens":2000}}}""",
                """event: message_delta""" + "\n" + """data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":0,"cache_read_input_tokens":0,"cache_creation_input_tokens":0,"output_tokens":0}}""",
                """event: message_stop""" + "\n" + """data: {"type":"message_stop"}""",
            ).joinToString("\n\n") + "\n\n",
            WireProtocol.MESSAGES,
        )
        assertTrue(allZero.ok)
        assertEquals(12000, allZero.usage.inputTokens)
        assertNull(allZero.usage.outputTokens)
        assertEquals(48000, allZero.usage.cacheReadTokens)
        assertEquals(2000, allZero.usage.cacheWriteTokens)
        assertEquals(62000, allZero.usage.totalInputTokens)
        assertEquals(62000, allZero.usage.cacheInputTokens)

        // 3. Positive message_delta updates still override message_start values
        val updated = wire.parseSsePayloadForTest(
            listOf(
                """event: message_start""" + "\n" + """data: {"type":"message_start","message":{"id":"m3","usage":{"input_tokens":1000,"cache_read_input_tokens":500,"output_tokens":1}}}""",
                """event: message_delta""" + "\n" + """data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":1500,"cache_read_input_tokens":800,"cache_creation_input_tokens":200,"output_tokens":90}}""",
                """event: message_stop""" + "\n" + """data: {"type":"message_stop"}""",
            ).joinToString("\n\n") + "\n\n",
            WireProtocol.MESSAGES,
        )
        assertTrue(updated.ok)
        assertEquals(1500, updated.usage.inputTokens)
        assertEquals(90, updated.usage.outputTokens)
        assertEquals(800, updated.usage.cacheReadTokens)
        assertEquals(200, updated.usage.cacheWriteTokens)
        assertEquals(2500, updated.usage.totalInputTokens)
        assertEquals(2500, updated.usage.cacheInputTokens)

        // 4. Omitted message_start usage still records zero fields from message_delta
        val zeroOnly = wire.parseSsePayloadForTest(
            listOf(
                """event: message_start""" + "\n" + """data: {"type":"message_start","message":{"id":"m4"}}""",
                """event: message_delta""" + "\n" + """data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":0,"output_tokens":0}}""",
                """event: message_stop""" + "\n" + """data: {"type":"message_stop"}""",
            ).joinToString("\n\n") + "\n\n",
            WireProtocol.MESSAGES,
        )
        assertTrue(zeroOnly.ok)
        assertEquals(0, zeroOnly.usage.inputTokens)
        assertEquals(0, zeroOnly.usage.outputTokens)
        assertNull(zeroOnly.usage.cacheReadTokens)
        assertNull(zeroOnly.usage.cacheWriteTokens)
        assertEquals(0, zeroOnly.usage.totalInputTokens)
        assertNull(zeroOnly.usage.cacheInputTokens)
    }
}
