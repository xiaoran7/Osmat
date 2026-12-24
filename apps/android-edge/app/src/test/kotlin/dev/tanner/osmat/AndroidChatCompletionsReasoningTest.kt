package dev.tanner.osmat

import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Regression tests for Android Chat Completions reasoning_content fallback.
 *
 * Author: Tanner
 */
class AndroidChatCompletionsReasoningTest {

    private val wire = PhoneDirectWireClient()

    @Test
    fun chatCompletions_fallsBackToReasoningOnEmptyReasoningContentAndPreservesWhitespace() {
        val sse = listOf(
            """data: {"choices":[{"index":0,"delta":{"reasoning_content":"","reasoning":"Step 1"}}]}""",
            """data: {"choices":[{"index":0,"delta":{"reasoning_content":" ","reasoning":"ignored-space"}}]}""",
            """data: {"choices":[{"index":0,"delta":{"reasoning_content":"\n","reasoning":"ignored-nl"}}]}""",
            """data: {"choices":[{"index":0,"delta":{"reasoning_content":"","reasoning":"Step 2"}}]}""",
            """data: {"choices":[{"index":0,"delta":{"content":"Answer"},"finish_reason":"stop"}]}""",
            """data: [DONE]""",
        ).joinToString("\n\n") + "\n\n"

        val thinkingChunks = ArrayList<String>()
        val out = wire.parseSsePayloadForTest(
            rawSseText = sse,
            protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
            onThinkingDelta = { thinkingChunks.add(it) },
        )
        assertTrue("Expected ok=true, got err=${out.errorMessage}", out.ok)
        assertEquals("Step 1 \nStep 2", out.reasoningContent)
        assertEquals(listOf("Step 1", " ", "\n", "Step 2"), thinkingChunks)
        assertEquals("Answer", out.text)
    }
}
