package dev.tanner.osmat

import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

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
}
