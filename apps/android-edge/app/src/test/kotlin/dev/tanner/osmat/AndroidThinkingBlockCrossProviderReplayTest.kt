package dev.tanner.osmat

import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.keepalive.PhoneWireGeminiAndPayloads
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

/**
 * Regression tests for cross-provider thinking-block signature separation and
 * OpenRouter reasoning_details persistence across session save/reload/rehydration.
 *
 * Author: Tanner
 */
class AndroidThinkingBlockCrossProviderReplayTest {

    private val wire = PhoneDirectWireClient()
    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun openRouterReasoningDetails_survivePersistReloadRehydrate_andStayIsolatedFromAnthropicAndGemini() {
        val sse = listOf(
            """data: {"choices":[{"index":0,"delta":{"reasoning":"Step 1: ","reasoning_details":[{"type":"reasoning.text","index":0,"text":"Step 1: ","format":"anthropic-claude-v1"}]}}]}""",
            """data: {"choices":[{"index":0,"delta":{"reasoning_details":[{"type":"reasoning.text","index":0,"text":"check config","signature":"sig_or_claude","format":"anthropic-claude-v1"}]}}]}""",
            """data: {"choices":[{"index":0,"delta":{"reasoning_details":[{"type":"reasoning.summary","index":1,"summary":" Summary","format":"google-gemini-v1"},{"type":"reasoning.encrypted","index":2,"id":"enc_or_1","data":"opaque_or_data","format":"google-gemini-v1"}]}}]}""",
            """data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_or_1","function":{"name":"read_file","arguments":"{\"path\":\"a.kt\"}"}}]},"finish_reason":"tool_calls"}]}""",
            """data: [DONE]""",
        ).joinToString("\n\n") + "\n\n"

        val parsed = wire.parseSsePayloadForTest(
            rawSseText = sse,
            protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
            baseUrl = "https://openrouter.ai/api/v1",
        )
        assertTrue("Expected ok=true, got err=${parsed.errorMessage}", parsed.ok)
        assertEquals(3, parsed.thinkingBlocks.size)
        assertEquals(1, parsed.toolCalls.size)

        val dir = Files.createTempDirectory("osmat-or-thinking-").toFile()
        val key = SecureConfigStore.generateJvmTestKey()
        try {
            val writer = SecureConfigStore(key, LinkedHashMap(), dir)
            val sessionId = "sess-openrouter-persist"
            writer.upsertSession(
                SecureConfigStore.StoredSessionRecord(
                    id = sessionId,
                    title = "openrouter-persist",
                    modelId = "google/gemini-2.5-pro",
                    messages = listOf(
                        SecureConfigStore.StoredSessionMessage(role = "user", content = "Inspect"),
                        SecureConfigStore.StoredSessionMessage(
                            role = "assistant",
                            content = parsed.text,
                            thinking = parsed.thinking,
                            reasoningContent = parsed.reasoningContent,
                            thinkingBlocks = parsed.thinkingBlocks.map {
                                SecureConfigStore.StoredThinkingBlock(
                                    thinking = it.thinking,
                                    signature = it.signature,
                                    redactedData = it.redactedData,
                                    thoughtSignature = it.thoughtSignature,
                                    reasoningDetail = it.reasoningDetail,
                                    reasoningDetailOrigin = it.reasoningDetailOrigin,
                                )
                            },
                            toolCalls = parsed.toolCalls.map {
                                SecureConfigStore.StoredToolCall(it.id, it.name, it.argumentsJson, it.thoughtSignature)
                            },
                        ),
                        SecureConfigStore.StoredSessionMessage(
                            role = "tool",
                            content = """{"ok":true}""",
                            toolCallId = "call_or_1",
                            toolName = "read_file",
                        ),
                    ),
                ),
            )

            // Reload from disk via a fresh store instance to verify serialization round-trip
            val reader = SecureConfigStore(key, LinkedHashMap(), dir)
            val reloaded = reader.getSession(sessionId)!!
            val rehydrated = OnDeviceAgentHelpers.rehydrateConversation(reloaded.messages)
            val assistant = rehydrated.messages[1] as PhoneDirectWireClient.AgentMessage.Assistant
            assertEquals(3, assistant.thinkingBlocks.size)
            assertEquals("https://openrouter.ai", assistant.thinkingBlocks[0].reasoningDetailOrigin)
            assertEquals("reasoning.text", assistant.thinkingBlocks[0].reasoningDetail?.get("type")?.jsonPrimitive?.content)
            assertEquals("opaque_or_data", assistant.thinkingBlocks[2].reasoningDetail?.get("data")?.jsonPrimitive?.content)

            val history = rehydrated.messages

            // 1. Same-origin OpenRouter replay preserves reasoning_details after reload
            val orPayload = json.parseToJsonElement(
                wire.buildAgentPayload(
                    PhoneDirectWireClient.AgentWireRequest(
                        baseUrl = "https://openrouter.ai/api/v1",
                        apiKey = "sk-or-test",
                        modelId = "google/gemini-2.5-pro",
                        messages = history,
                        protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
                    ),
                ),
            ).jsonObject
            val orAssistant = orPayload["messages"]!!.jsonArray[1].jsonObject
            val details = orAssistant["reasoning_details"]!!.jsonArray
            assertEquals(3, details.size)
            assertEquals("sig_or_claude", details[0].jsonObject["signature"]?.jsonPrimitive?.content)
            assertEquals("opaque_or_data", details[2].jsonObject["data"]?.jsonPrimitive?.content)

            // 2. Switching persisted OpenRouter session to Anthropic must NOT leak thinking/redacted_thinking
            val anthropicPayload = json.parseToJsonElement(
                PhoneWireGeminiAndPayloads.buildPayload(
                    PhoneDirectWireClient.AgentWireRequest(
                        baseUrl = "https://api.anthropic.com",
                        apiKey = "sk-ant-test",
                        modelId = "claude-sonnet-4-6",
                        messages = history,
                        protocol = PhoneDirectWireClient.WireProtocol.MESSAGES,
                    ),
                ),
            ).jsonObject
            val anthropicBlocks = anthropicPayload["messages"]!!.jsonArray[1].jsonObject["content"]!!.jsonArray
            assertFalse(anthropicBlocks.any { it.jsonObject["type"]?.jsonPrimitive?.content in setOf("thinking", "redacted_thinking") })

            // 3. Switching persisted OpenRouter session to native Gemini must NOT leak thought/thoughtSignature
            val geminiPayload = json.parseToJsonElement(
                PhoneWireGeminiAndPayloads.buildPayload(
                    PhoneDirectWireClient.AgentWireRequest(
                        baseUrl = "https://generativelanguage.googleapis.com",
                        apiKey = "AIza-test",
                        modelId = "gemini-2.5-pro",
                        messages = history,
                        protocol = PhoneDirectWireClient.WireProtocol.GEMINI,
                    ),
                ),
            ).jsonObject
            val geminiParts = geminiPayload["contents"]!!.jsonArray[1].jsonObject["parts"]!!.jsonArray
            assertFalse(geminiParts.any { it.jsonObject["thought"] != null || it.jsonObject["thoughtSignature"] != null })
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun claudeAndGeminiBidirectionalSwitch_isolatesProviderSignaturesAfterPersistAndRehydrate() {
        val claudeSse = listOf(
            """event: message_start
data: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":0}}}""",
            """event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}""",
            """event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Claude step"}}""",
            """event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_claude_1"}}""",
            """event: content_block_stop
data: {"type":"content_block_stop","index":0}""",
            """event: content_block_start
data: {"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking","data":"red_claude_1"}}""",
            """event: content_block_stop
data: {"type":"content_block_stop","index":1}""",
            """event: content_block_start
data: {"type":"content_block_start","index":2,"content_block":{"type":"text","text":"Claude reply"}}""",
            """event: content_block_stop
data: {"type":"content_block_stop","index":2}""",
            """event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}""",
            """event: message_stop
data: {"type":"message_stop"}""",
        ).joinToString("\n\n") + "\n\n"

        val geminiSse = listOf(
            """data: {"candidates":[{"content":{"parts":[{"text":"Gemini step","thought":true,"thoughtSignature":"sig_gemini_thought"},{"text":"Gemini reply","thoughtSignature":"sig_gemini_text"}]},"finishReason":"STOP"}]}""",
        ).joinToString("\n\n") + "\n\n"

        val claudeOut = wire.parseSsePayloadForTest(claudeSse, PhoneDirectWireClient.WireProtocol.MESSAGES)
        val geminiOut = wire.parseSsePayloadForTest(geminiSse, PhoneDirectWireClient.WireProtocol.GEMINI)
        assertTrue(claudeOut.ok)
        assertTrue(geminiOut.ok)

        assertEquals("sig_claude_1", claudeOut.thinkingBlocks[0].signature)
        assertEquals("", claudeOut.thinkingBlocks[0].thoughtSignature)
        assertEquals("", geminiOut.thinkingBlocks[0].signature)
        assertEquals("sig_gemini_thought", geminiOut.thinkingBlocks[0].thoughtSignature)
        assertEquals("", geminiOut.thinkingBlocks[1].signature)
        assertEquals("sig_gemini_text", geminiOut.thinkingBlocks[1].thoughtSignature)

        val dir = Files.createTempDirectory("osmat-sig-split-").toFile()
        val key = SecureConfigStore.generateJvmTestKey()
        try {
            val writer = SecureConfigStore(key, LinkedHashMap(), dir)
            val sessionId = "sess-claude-gemini-switch"
            writer.upsertSession(
                SecureConfigStore.StoredSessionRecord(
                    id = sessionId,
                    title = "claude-gemini-switch",
                    modelId = "claude-sonnet-4-6",
                    messages = listOf(
                        SecureConfigStore.StoredSessionMessage(role = "user", content = "Turn 1"),
                        SecureConfigStore.StoredSessionMessage(
                            role = "assistant",
                            content = claudeOut.text,
                            thinking = claudeOut.thinking,
                            thinkingBlocks = claudeOut.thinkingBlocks.map {
                                SecureConfigStore.StoredThinkingBlock(
                                    thinking = it.thinking,
                                    signature = it.signature,
                                    redactedData = it.redactedData,
                                    thoughtSignature = it.thoughtSignature,
                                    reasoningDetail = it.reasoningDetail,
                                    reasoningDetailOrigin = it.reasoningDetailOrigin,
                                )
                            },
                        ),
                        SecureConfigStore.StoredSessionMessage(role = "user", content = "Turn 2"),
                        SecureConfigStore.StoredSessionMessage(
                            role = "assistant",
                            content = geminiOut.text,
                            thinking = geminiOut.thinking,
                            thinkingBlocks = geminiOut.thinkingBlocks.map {
                                SecureConfigStore.StoredThinkingBlock(
                                    thinking = it.thinking,
                                    signature = it.signature,
                                    redactedData = it.redactedData,
                                    thoughtSignature = it.thoughtSignature,
                                    reasoningDetail = it.reasoningDetail,
                                    reasoningDetailOrigin = it.reasoningDetailOrigin,
                                )
                            },
                        ),
                    ),
                ),
            )

            val reader = SecureConfigStore(key, LinkedHashMap(), dir)
            val rehydrated = OnDeviceAgentHelpers.rehydrateConversation(reader.getSession(sessionId)!!.messages)
            val history = rehydrated.messages + PhoneDirectWireClient.AgentMessage.User("Turn 3")

            // 1. Replay on Anthropic: Claude turn keeps its thinking/redacted_thinking; Gemini turn drops thoughtSignature
            val anthropicPayload = json.parseToJsonElement(
                PhoneWireGeminiAndPayloads.buildPayload(
                    PhoneDirectWireClient.AgentWireRequest(
                        baseUrl = "https://api.anthropic.com",
                        apiKey = "sk-ant-test",
                        modelId = "claude-sonnet-4-6",
                        messages = history,
                        protocol = PhoneDirectWireClient.WireProtocol.MESSAGES,
                    ),
                ),
            ).jsonObject
            val antMsgs = anthropicPayload["messages"]!!.jsonArray
            val antClaudeBlocks = antMsgs[1].jsonObject["content"]!!.jsonArray
            assertEquals("thinking", antClaudeBlocks[0].jsonObject["type"]?.jsonPrimitive?.content)
            assertEquals("sig_claude_1", antClaudeBlocks[0].jsonObject["signature"]?.jsonPrimitive?.content)
            assertEquals("redacted_thinking", antClaudeBlocks[1].jsonObject["type"]?.jsonPrimitive?.content)
            assertEquals("red_claude_1", antClaudeBlocks[1].jsonObject["data"]?.jsonPrimitive?.content)
            // Gemini turn has no valid Anthropic thinking blocks -> plain string content only
            assertEquals("Gemini reply", antMsgs[3].jsonObject["content"]?.jsonPrimitive?.content)

            // 2. Replay on Gemini: Claude turn drops signature/redacted_thinking; Gemini turn keeps thoughtSignature
            val geminiPayload = json.parseToJsonElement(
                PhoneWireGeminiAndPayloads.buildPayload(
                    PhoneDirectWireClient.AgentWireRequest(
                        baseUrl = "https://generativelanguage.googleapis.com",
                        apiKey = "AIza-test",
                        modelId = "gemini-2.5-pro",
                        messages = history,
                        protocol = PhoneDirectWireClient.WireProtocol.GEMINI,
                    ),
                ),
            ).jsonObject
            val gemContents = geminiPayload["contents"]!!.jsonArray
            val gemClaudeParts = gemContents[1].jsonObject["parts"]!!.jsonArray
            assertEquals(1, gemClaudeParts.size)
            assertEquals("Claude reply", gemClaudeParts[0].jsonObject["text"]?.jsonPrimitive?.content)
            assertFalse(gemClaudeParts.any { it.jsonObject["thought"] != null || it.jsonObject["thoughtSignature"] != null })

            val gemGeminiParts = gemContents[3].jsonObject["parts"]!!.jsonArray
            assertEquals(2, gemGeminiParts.size)
            assertEquals("Gemini step", gemGeminiParts[0].jsonObject["text"]?.jsonPrimitive?.content)
            assertEquals("sig_gemini_thought", gemGeminiParts[0].jsonObject["thoughtSignature"]?.jsonPrimitive?.content)
            assertEquals("Gemini reply", gemGeminiParts[1].jsonObject["text"]?.jsonPrimitive?.content)
            assertEquals("sig_gemini_text", gemGeminiParts[1].jsonObject["thoughtSignature"]?.jsonPrimitive?.content)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun legacyStoredThinkingBlockJson_deserializesWithDefaultsAndOmitsLegacySignatureOnGeminiReplay() {
        val legacyJson = """
            {
              "role": "assistant",
              "content": "Legacy answer",
              "thinkingBlocks": [
                {
                  "thinking": "Legacy thought",
                  "signature": "legacy_sig_1",
                  "redactedData": ""
                }
              ]
            }
        """.trimIndent()

        val decoded = json.decodeFromString(SecureConfigStore.StoredSessionMessage.serializer(), legacyJson)
        val tb = decoded.thinkingBlocks.single()
        assertEquals("Legacy thought", tb.thinking)
        assertEquals("legacy_sig_1", tb.signature)
        assertEquals("", tb.redactedData)
        assertEquals("", tb.thoughtSignature)
        assertNull(tb.reasoningDetail)
        assertEquals("", tb.reasoningDetailOrigin)

        val rehydrated = OnDeviceAgentHelpers.rehydrateConversation(
            listOf(SecureConfigStore.StoredSessionMessage(role = "user", content = "Hi"), decoded),
        )
        val history = rehydrated.messages + PhoneDirectWireClient.AgentMessage.User("Next")

        // Anthropic still replays legacy signature cleanly
        val anthropicPayload = json.parseToJsonElement(
            PhoneWireGeminiAndPayloads.buildPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "https://api.anthropic.com",
                    apiKey = "sk-ant-test",
                    modelId = "claude-sonnet-4-6",
                    messages = history,
                    protocol = PhoneDirectWireClient.WireProtocol.MESSAGES,
                ),
            ),
        ).jsonObject
        val antBlocks = anthropicPayload["messages"]!!.jsonArray[1].jsonObject["content"]!!.jsonArray
        assertEquals("legacy_sig_1", antBlocks[0].jsonObject["signature"]?.jsonPrimitive?.content)

        // Gemini safely omits legacy signature (thoughtSignature == "") instead of risking cross-provider HTTP 400
        val geminiPayload = json.parseToJsonElement(
            PhoneWireGeminiAndPayloads.buildPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "https://generativelanguage.googleapis.com",
                    apiKey = "AIza-test",
                    modelId = "gemini-2.5-pro",
                    messages = history,
                    protocol = PhoneDirectWireClient.WireProtocol.GEMINI,
                ),
            ),
        ).jsonObject
        val gemParts = geminiPayload["contents"]!!.jsonArray[1].jsonObject["parts"]!!.jsonArray
        assertEquals(1, gemParts.size)
        assertEquals("Legacy answer", gemParts[0].jsonObject["text"]?.jsonPrimitive?.content)
        assertNull(gemParts[0].jsonObject["thoughtSignature"])
    }
}
