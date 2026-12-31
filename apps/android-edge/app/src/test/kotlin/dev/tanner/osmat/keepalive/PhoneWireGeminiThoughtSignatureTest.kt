package dev.tanner.osmat.keepalive

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PhoneWireGeminiThoughtSignatureTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun makeToolCall(id: String, path: String, thoughtSignature: String = ""): PhoneDirectWireClient.AgentToolCall {
        val args = buildJsonObject { put("path", path) }
        return PhoneDirectWireClient.AgentToolCall(
            id = id,
            name = "read_file",
            argumentsJson = args.toString(),
            arguments = args,
            thoughtSignature = thoughtSignature,
        )
    }

    private fun buildModelTurns(
        modelId: String,
        messages: List<PhoneDirectWireClient.AgentMessage>,
    ): List<JsonObject> {
        val payload = json.parseToJsonElement(
            PhoneWireGeminiAndPayloads.buildGeminiPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "https://generativelanguage.googleapis.com",
                    apiKey = null,
                    modelId = modelId,
                    messages = messages,
                    protocol = PhoneDirectWireClient.WireProtocol.GEMINI,
                    reasoningEffort = "high",
                ),
            ),
        ).jsonObject
        return payload["contents"]!!.jsonArray
            .map { it.jsonObject }
            .filter { it["role"]?.jsonPrimitive?.content == "model" }
    }

    @Test
    fun requiresGeminiThoughtSignatureMatchesGemini3PlusOnly() {
        val expectedTrue = listOf(
            "google/gemini-3-pro",
            "gemini-3-flash",
            "gemini-3.5-pro",
            "models/gemini-3",
            "openrouter/google/gemini-3_exp",
            "google/gemini-4-ultra",
            "google/gemini-10-pro",
            "  GOOGLE/GEMINI-3-PRO-PREVIEW  ",
        )
        for (modelId in expectedTrue) {
            assertTrue("Expected true for $modelId", PhoneWireGeminiAndPayloads.requiresGeminiThoughtSignature(modelId))
        }

        val expectedFalse = listOf(
            "google/gemini-2.5-pro",
            "gemini-2.5-flash",
            "gemini-2.0-flash",
            "gemini-1.5-pro",
            "gemini-30b",
            "my-gemini-3-pro",
            "anthropic/claude-opus-4-6",
            "openai/gpt-5.2-codex",
            "",
        )
        for (modelId in expectedFalse) {
            assertFalse("Expected false for $modelId", PhoneWireGeminiAndPayloads.requiresGeminiThoughtSignature(modelId))
        }
    }

    @Test
    fun injectsSentinelOnFirstUnsignedFunctionCallOnlyForGemini3Plus() {
        val messages = listOf(
            PhoneDirectWireClient.AgentMessage.User("Inspect files"),
            PhoneDirectWireClient.AgentMessage.Assistant(
                content = "",
                toolCalls = listOf(makeToolCall("toolu_1", "a.ts")),
            ),
            PhoneDirectWireClient.AgentMessage.ToolResult(toolCallId = "toolu_1", content = "ok a", toolName = "read_file"),
            PhoneDirectWireClient.AgentMessage.Assistant(
                content = "Checking more",
                toolCalls = listOf(
                    makeToolCall("call_p1", "b.ts"),
                    makeToolCall("call_p2", "c.ts", thoughtSignature = "   "),
                ),
            ),
            PhoneDirectWireClient.AgentMessage.ToolResult(toolCallId = "call_p1", content = "ok b", toolName = "read_file"),
            PhoneDirectWireClient.AgentMessage.ToolResult(toolCallId = "call_p2", content = "ok c", toolName = "read_file"),
        )

        for (modelId in listOf("google/gemini-3-pro", "gemini-3-flash", "gemini-3.5-pro")) {
            val modelTurns = buildModelTurns(modelId, messages)
            assertEquals(2, modelTurns.size)

            val turn1FnParts = modelTurns[0]["parts"]!!.jsonArray
                .map { it.jsonObject }
                .filter { it.containsKey("functionCall") }
            assertEquals(1, turn1FnParts.size)
            assertEquals(
                PhoneWireGeminiAndPayloads.GEMINI_SKIP_THOUGHT_SIGNATURE_VALIDATOR,
                turn1FnParts[0]["thoughtSignature"]?.jsonPrimitive?.content,
            )

            val turn2FnParts = modelTurns[1]["parts"]!!.jsonArray
                .map { it.jsonObject }
                .filter { it.containsKey("functionCall") }
            assertEquals(2, turn2FnParts.size)
            assertEquals(
                PhoneWireGeminiAndPayloads.GEMINI_SKIP_THOUGHT_SIGNATURE_VALIDATOR,
                turn2FnParts[0]["thoughtSignature"]?.jsonPrimitive?.content,
            )
            assertNull(turn2FnParts[1]["thoughtSignature"])
        }
    }

    @Test
    fun preservesRealSignaturesOnGemini3ParallelTurnsWithoutMutatingSiblings() {
        val messages = listOf(
            PhoneDirectWireClient.AgentMessage.User("Run parallel"),
            PhoneDirectWireClient.AgentMessage.Assistant(
                content = "",
                toolCalls = listOf(
                    makeToolCall("fc_1", "a.ts", thoughtSignature = "real_sig_first"),
                    makeToolCall("fc_2", "b.ts"),
                ),
            ),
            PhoneDirectWireClient.AgentMessage.ToolResult(toolCallId = "fc_1", content = "ok1", toolName = "read_file"),
            PhoneDirectWireClient.AgentMessage.ToolResult(toolCallId = "fc_2", content = "ok2", toolName = "read_file"),
            PhoneDirectWireClient.AgentMessage.Assistant(
                content = "",
                toolCalls = listOf(
                    makeToolCall("fc_3", "c.ts"),
                    makeToolCall("fc_4", "d.ts", thoughtSignature = "real_sig_second"),
                ),
            ),
            PhoneDirectWireClient.AgentMessage.ToolResult(toolCallId = "fc_3", content = "ok3", toolName = "read_file"),
            PhoneDirectWireClient.AgentMessage.ToolResult(toolCallId = "fc_4", content = "ok4", toolName = "read_file"),
        )

        val modelTurns = buildModelTurns("google/gemini-3-pro", messages)
        assertEquals(2, modelTurns.size)

        val turn1FnParts = modelTurns[0]["parts"]!!.jsonArray
            .map { it.jsonObject }
            .filter { it.containsKey("functionCall") }
        assertEquals("real_sig_first", turn1FnParts[0]["thoughtSignature"]?.jsonPrimitive?.content)
        assertNull(turn1FnParts[1]["thoughtSignature"])

        val turn2FnParts = modelTurns[1]["parts"]!!.jsonArray
            .map { it.jsonObject }
            .filter { it.containsKey("functionCall") }
        assertNull(turn2FnParts[0]["thoughtSignature"])
        assertEquals("real_sig_second", turn2FnParts[1]["thoughtSignature"]?.jsonPrimitive?.content)
    }

    @Test
    fun omitsThoughtSignatureForUnsignedGemini25Models() {
        val messages = listOf(
            PhoneDirectWireClient.AgentMessage.User("Check files"),
            PhoneDirectWireClient.AgentMessage.Assistant(
                content = "",
                toolCalls = listOf(
                    makeToolCall("tc_1", "a.ts"),
                    makeToolCall("tc_2", "b.ts"),
                ),
            ),
            PhoneDirectWireClient.AgentMessage.ToolResult(toolCallId = "tc_1", content = "ok1", toolName = "read_file"),
            PhoneDirectWireClient.AgentMessage.ToolResult(toolCallId = "tc_2", content = "ok2", toolName = "read_file"),
        )

        for (modelId in listOf("google/gemini-2.5-pro", "gemini-2.5-flash")) {
            val modelTurns = buildModelTurns(modelId, messages)
            assertEquals(1, modelTurns.size)
            val fnParts = modelTurns[0]["parts"]!!.jsonArray
                .map { it.jsonObject }
                .filter { it.containsKey("functionCall") }
            assertEquals(2, fnParts.size)
            assertNull(fnParts[0]["thoughtSignature"])
            assertNull(fnParts[1]["thoughtSignature"])
        }
    }
}
