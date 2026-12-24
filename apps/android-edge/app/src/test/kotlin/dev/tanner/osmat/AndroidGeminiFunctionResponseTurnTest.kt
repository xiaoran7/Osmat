package dev.tanner.osmat

import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.keepalive.PhoneWireGeminiAndPayloads
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Regression tests for Gemini functionResponse turn isolation in Android wire payloads.
 *
 * Author: Tanner
 */
class AndroidGeminiFunctionResponseTurnTest {

    @Test
    fun buildGeminiPayload_keepsFunctionResponseTurnPureWithToolImagesAndFollowupUserSteer() {
        val jpegImg = PhoneDirectWireClient.WireImageAttachment("image/jpeg", "/9j/4AAQSkZJRg==", "phone-screen.jpg")
        fun geminiTurns(messages: List<PhoneDirectWireClient.AgentMessage>) = Json.parseToJsonElement(
            PhoneWireGeminiAndPayloads.buildPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "https://generativelanguage.googleapis.com",
                    apiKey = "k",
                    modelId = "gemini-2.5-pro",
                    messages = messages,
                    protocol = PhoneDirectWireClient.WireProtocol.GEMINI,
                ),
            ),
        ).jsonObject["contents"]!!.jsonArray

        val callObserve = PhoneDirectWireClient.AgentToolCall("c1", "phone_screen_observe", "{}", buildJsonObject {})
        val callRead = PhoneDirectWireClient.AgentToolCall("c2", "read_file", "{}", buildJsonObject {})

        // 1. Contiguous ToolResults with images flush visual parts into a separate non-functionResponse user turn
        val turns1 = geminiTurns(listOf(
            PhoneDirectWireClient.AgentMessage.User("Inspect phone"),
            PhoneDirectWireClient.AgentMessage.Assistant("", toolCalls = listOf(callObserve, callRead)),
            PhoneDirectWireClient.AgentMessage.ToolResult("c1", """{"ok":true}""", toolName = "phone_screen_observe", images = listOf(jpegImg)),
            PhoneDirectWireClient.AgentMessage.ToolResult("c2", """{"ok":true}""", toolName = "read_file"),
        ))
        assertEquals(4, turns1.size)
        val fnParts1 = turns1[2].jsonObject["parts"]!!.jsonArray
        assertEquals(2, fnParts1.size)
        assertTrue(fnParts1.all { it.jsonObject.containsKey("functionResponse") })
        val visualParts1 = turns1[3].jsonObject["parts"]!!.jsonArray
        assertEquals("user", turns1[3].jsonObject["role"]!!.jsonPrimitive.content)
        assertEquals("[Visual output from tool phone_screen_observe]", visualParts1[0].jsonObject["text"]!!.jsonPrimitive.content)
        assertEquals("image/jpeg", visualParts1[1].jsonObject["inlineData"]!!.jsonObject["mimeType"]!!.jsonPrimitive.content)

        // 2. Follow-up User steer after text-only ToolResult stays isolated from functionResponse turn
        val turns2 = geminiTurns(listOf(
            PhoneDirectWireClient.AgentMessage.User("Check file"),
            PhoneDirectWireClient.AgentMessage.Assistant("", toolCalls = listOf(callRead)),
            PhoneDirectWireClient.AgentMessage.ToolResult("c2", """{"ok":true}""", toolName = "read_file"),
            PhoneDirectWireClient.AgentMessage.User("Wait, check another file"),
        ))
        assertEquals(4, turns2.size)
        assertTrue(turns2[2].jsonObject["parts"]!!.jsonArray.all { it.jsonObject.containsKey("functionResponse") })
        assertEquals("Wait, check another file", turns2[3].jsonObject["parts"]!!.jsonArray[0].jsonObject["text"]!!.jsonPrimitive.content)

        // 3. Follow-up User steer after ToolResult with images merges with visual turn, never into functionResponse
        val turns3 = geminiTurns(listOf(
            PhoneDirectWireClient.AgentMessage.User("Inspect"),
            PhoneDirectWireClient.AgentMessage.Assistant("", toolCalls = listOf(callObserve)),
            PhoneDirectWireClient.AgentMessage.ToolResult("c1", """{"ok":true}""", toolName = "phone_screen_observe", images = listOf(jpegImg)),
            PhoneDirectWireClient.AgentMessage.User("Tap login"),
        ))
        assertEquals(4, turns3.size)
        assertTrue(turns3[2].jsonObject["parts"]!!.jsonArray.all { it.jsonObject.containsKey("functionResponse") })
        val mergedUserParts = turns3[3].jsonObject["parts"]!!.jsonArray
        assertEquals(3, mergedUserParts.size)
        assertEquals("Tap login", mergedUserParts[2].jsonObject["text"]!!.jsonPrimitive.content)
    }
}
