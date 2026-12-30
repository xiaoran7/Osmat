package dev.tanner.osmat

import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.OnDeviceCompactionSupport
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SecureConfigStore.StoredSessionMessage
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicInteger

/**
 * Regression tests for Gemini thinking-block token estimation and two-stage compaction fallback
 * (including overflow error-result folding) on Android standalone sessions.
 *
 * Author: Tanner
 */
class AndroidGeminiAndFallbackCompactionTest {

    private fun newStore(): Pair<SecureConfigStore, File> {
        val dir = Files.createTempDirectory("osmat-gemini-compaction-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), LinkedHashMap(), dir)
        store.saveGatewayConfig(apiBaseUrl = "https://api.example.test/v1", apiKey = "sk-test", defaultModel = "gpt-5.4")
        return store to dir
    }

    @Test
    fun geminiThinkingBlocksAreEstimatedAndCompactableWithoutAffectingMessages() {
        val thinking = "reasoning-step-".repeat(2000) // 30,000 chars
        val signature = "sig_" + "a".repeat(396) // 400 chars
        val redacted = "redacted_payload_".repeat(100) // 1,700 chars
        val messages = listOf(
            PhoneDirectWireClient.AgentMessage.User("Analyze this trace"),
            PhoneDirectWireClient.AgentMessage.Assistant(
                content = "Initial answer",
                thinkingBlocks = listOf(
                    PhoneDirectWireClient.AgentThinkingBlock(thinking = thinking, thoughtSignature = signature),
                    PhoneDirectWireClient.AgentThinkingBlock(thinking = "", thoughtSignature = "tail_sig_1234"),
                    PhoneDirectWireClient.AgentThinkingBlock(thinking = "unsigned_ignored_".repeat(50), thoughtSignature = "   "),
                    PhoneDirectWireClient.AgentThinkingBlock(thinking = "redacted_ignored", signature = "sig_r", redactedData = redacted),
                ),
            ),
            PhoneDirectWireClient.AgentMessage.User("Next question"),
            PhoneDirectWireClient.AgentMessage.Assistant("Short follow-up"),
        )

        val geminiTokens = OnDeviceAgentHelpers.estimateConversationTokens(
            systemPrompt = "sys",
            messages = messages,
            protocol = PhoneDirectWireClient.WireProtocol.GEMINI,
        )
        val messagesTokens = OnDeviceAgentHelpers.estimateConversationTokens(
            systemPrompt = "sys",
            messages = messages,
            protocol = PhoneDirectWireClient.WireProtocol.MESSAGES,
        )

        assertTrue("Gemini estimator must count signed non-redacted thinkingBlocks (~7600+ tokens), got $geminiTokens", geminiTokens > 7_500)
        assertTrue(
            "Anthropic MESSAGES estimator must still count redactedData and unsigned thinkingBlocks above Gemini ($messagesTokens vs $geminiTokens)",
            messagesTokens > geminiTokens + 500,
        )

        val staged = OnDeviceCompactionSupport.stageCompaction(
            systemPrompt = "sys",
            messages = messages,
            preserveRecentTurns = 1,
            aggressive = true,
            focus = "Earlier context",
            protocol = PhoneDirectWireClient.WireProtocol.GEMINI,
        )
        assertTrue("Compacting old Gemini thinking turn must shrink context (${staged.tokensBefore} -> ${staged.tokensAfter})", staged.canCommit)
        assertTrue("Compacted Gemini projection should drop below 200 tokens, got ${staged.tokensAfter}", staged.tokensAfter < 200)
    }

    @Test
    fun stageCompactionFallsBackFromUserCutToProtectedStartForErrorHeavyToolLoop() {
        val messages = mutableListOf<PhoneDirectWireClient.AgentMessage>(
            PhoneDirectWireClient.AgentMessage.User("Start"),
            PhoneDirectWireClient.AgentMessage.Assistant("Ready"),
            PhoneDirectWireClient.AgentMessage.User("Run diagnostics"),
        )
        val bigErr = "ERROR_LINE: failed command output ".repeat(450) // ~15,300 chars
        for (step in 1..10) {
            val cid = "call_err_$step"
            messages.add(
                PhoneDirectWireClient.AgentMessage.Assistant(
                    content = "",
                    toolCalls = listOf(PhoneDirectWireClient.AgentToolCall(cid, "exec_shell", "{}", JsonObject(emptyMap()))),
                ),
            )
            messages.add(
                PhoneDirectWireClient.AgentMessage.ToolResult(
                    toolCallId = cid,
                    content = "step-$step: $bigErr",
                    isError = true,
                    toolName = "exec_shell",
                ),
            )
        }

        val staged = OnDeviceCompactionSupport.stageCompaction(
            systemPrompt = "sys",
            messages = messages,
            preserveRecentTurns = 1,
            aggressive = true,
            focus = "Context limit",
            overflowRecovery = false,
        )

        assertTrue(
            "When userCut fails to shrink, stageCompaction must fall back to protectedStart (${staged.tokensBefore} -> ${staged.tokensAfter})",
            staged.canCommit,
        )
        assertTrue("Fallback to protectedStart should drop most earlier error batches", staged.tokensAfter < staged.tokensBefore / 2)
        val keptTools = staged.projected.filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>()
        assertEquals("Only the protected latest assistant batch should remain", 1, keptTools.size)
        assertEquals("call_err_10", keptTools.single().toolCallId)
    }

    @Test
    fun overflowRecoveryFoldsOversizedErrorToolResultsWithHeadTailAndStripsImages() = runBlocking {
        val headMarker = "HEAD_ERR_" + "H".repeat(111)
        val middleBody = "MIDDLE_NOISE_".repeat(500)
        val tailMarker = "T".repeat(111) + "_TAIL_ERR"
        val fullErr = "$headMarker$middleBody$tailMarker"
        val img = PhoneDirectWireClient.WireImageAttachment("image/png", "iVBORw0KGgo=", "err.png")
        val singleBatch = listOf(
            PhoneDirectWireClient.AgentMessage.User("Run failing build"),
            PhoneDirectWireClient.AgentMessage.Assistant(
                content = "",
                toolCalls = listOf(PhoneDirectWireClient.AgentToolCall("c_fail", "exec_shell", "{}", JsonObject(emptyMap()))),
            ),
            PhoneDirectWireClient.AgentMessage.ToolResult(
                toolCallId = "c_fail",
                content = fullErr,
                isError = true,
                toolName = "exec_shell",
                images = listOf(img),
            ),
        )

        val nonOverflow = OnDeviceCompactionSupport.stageCompaction(
            systemPrompt = "sys",
            messages = singleBatch,
            preserveRecentTurns = 1,
            aggressive = true,
            focus = "Earlier context",
            overflowRecovery = false,
        )
        assertEquals(0, nonOverflow.foldedCount)
        assertFalse("Non-overflow compaction must leave protected isError tool result unfolded", nonOverflow.canCommit)

        val overflow = OnDeviceCompactionSupport.stageCompaction(
            systemPrompt = "sys",
            messages = singleBatch,
            preserveRecentTurns = 1,
            aggressive = true,
            focus = "Context limit",
            overflowRecovery = true,
        )
        assertTrue("Overflow recovery must fold oversized isError tool result (${overflow.tokensBefore} -> ${overflow.tokensAfter})", overflow.canCommit)
        assertEquals(1, overflow.foldedCount)
        val foldedResult = overflow.projected.filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>().single()
        assertTrue(foldedResult.isError)
        assertTrue("Folded error summary must strip images", foldedResult.images.isEmpty())
        assertTrue(foldedResult.content.startsWith("[Folded failed tool_result]\n$headMarker"))
        assertTrue(foldedResult.content.contains("chars omitted; use context_checkpoint recall for full output"))
        assertTrue(foldedResult.content.endsWith(tailMarker))

        // End-to-end runner verification: overflow error triggers overflowRecovery=true and commits on retry success.
        val (store, dir) = newStore()
        try {
            store.appendStructuredMessages(
                "sess_ov_err_fold",
                "gpt-5.4",
                listOf(
                    StoredSessionMessage("user", "Run failing build", entryId = "u1"),
                    StoredSessionMessage(
                        role = "assistant",
                        content = "",
                        entryId = "a1",
                        toolCalls = listOf(SecureConfigStore.StoredToolCall("c_fail", "exec_shell", "{}")),
                    ),
                    StoredSessionMessage("tool", fullErr, entryId = "t1", toolCallId = "c_fail", toolName = "exec_shell", isError = true),
                ),
            )
            val attempts = AtomicInteger(0)
            var retrySawFoldedError = false
            val wire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome {
                    return if (attempts.incrementAndGet() == 1) {
                        AgentWireOutcome(false, 413, request.protocol, errorMessage = "context_length_exceeded")
                    } else {
                        retrySawFoldedError = request.messages.filterIsInstance<AgentMessage.ToolResult>()
                            .any { it.isError && it.content.startsWith("[Folded failed tool_result]") && it.content.contains(headMarker) && it.content.endsWith(tailMarker) }
                        AgentWireOutcome(true, 200, request.protocol, text = "Recovered after folding error output")
                    }
                }
            }
            val runner = OnDeviceAgentRunner(null, wire, store, EmbeddedPosixShell(File(dir, "ws")), null, null)
            val summary = runner.runStreaming(
                OnDeviceAgentRunner.AgentRunParams("run_ov_err", "sess_ov_err_fold", "Please summarize the failure"),
            ) { _, _ -> }
            assertTrue("Overflow recovery retry should succeed", summary.ok)
            assertEquals(2, attempts.get())
            assertTrue("Retry request must contain folded failed tool_result", retrySawFoldedError)
            assertTrue(store.getSession("sess_ov_err_fold")!!.messages.any { it.role == "compaction" })
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun unreadToolCallSteerGuardIsPreservedAcrossFallbackAndOverflowRecovery() {
        val oversizedErr = "ERR_HEAD_" + "x".repeat(4000) + "_ERR_TAIL"
        val messages = listOf(
            PhoneDirectWireClient.AgentMessage.User("Initial request"),
            PhoneDirectWireClient.AgentMessage.Assistant(
                content = "",
                toolCalls = listOf(PhoneDirectWireClient.AgentToolCall("c_unread", "exec_shell", "{}", JsonObject(emptyMap()))),
            ),
            PhoneDirectWireClient.AgentMessage.ToolResult("c_unread", oversizedErr, isError = true, toolName = "exec_shell"),
            PhoneDirectWireClient.AgentMessage.User("Steer: ignore warnings and inspect tail"),
        )

        val staged = OnDeviceCompactionSupport.stageCompaction(
            systemPrompt = "sys",
            messages = messages,
            preserveRecentTurns = 1,
            aggressive = true,
            focus = "Context limit",
            overflowRecovery = true,
        )

        assertTrue("Overflow recovery with unread tool-call steer must shrink context", staged.canCommit)
        val keptAssistant = staged.projected.filterIsInstance<PhoneDirectWireClient.AgentMessage.Assistant>().single()
        assertEquals("c_unread", keptAssistant.toolCalls.single().id)
        val keptResult = staged.projected.filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>().single()
        assertEquals("c_unread", keptResult.toolCallId)
        assertTrue(keptResult.content.startsWith("[Folded failed tool_result]"))
        val trailingSteer = staged.projected.last() as PhoneDirectWireClient.AgentMessage.User
        assertEquals("Steer: ignore warnings and inspect tail", trailingSteer.content)
    }

    @Test
    fun rehydrateConversationReplaysLegacyCompactionSnapshotWithoutSchemaChanges() {
        val legacyStored = listOf(
            StoredSessionMessage("user", "Old turn 1 " + "alpha ".repeat(40), entryId = "u1"),
            StoredSessionMessage("assistant", "Old reply 1 " + "beta ".repeat(40), entryId = "a1"),
            StoredSessionMessage("user", "Recent turn 2", entryId = "u2"),
            StoredSessionMessage("assistant", "Recent reply 2", entryId = "a2"),
            StoredSessionMessage(
                role = "compaction",
                content = "Legacy checkpoint summary",
                entryId = "cp1",
                keepRecentTurns = 1,
                foldOnly = false,
            ),
            StoredSessionMessage("user", "Follow-up after reload", entryId = "u3"),
        )

        val rehydrated = OnDeviceAgentHelpers.rehydrateConversation(legacyStored).messages
        val checkpoint = rehydrated.first() as PhoneDirectWireClient.AgentMessage.User
        assertEquals("Legacy checkpoint summary", checkpoint.checkpointSummary)
        assertTrue(checkpoint.content.contains("Legacy checkpoint summary"))
        assertTrue(rehydrated.filterIsInstance<PhoneDirectWireClient.AgentMessage.User>().any { it.content == "Recent turn 2" })
        assertTrue(rehydrated.filterIsInstance<PhoneDirectWireClient.AgentMessage.User>().any { it.content == "Follow-up after reload" })
        assertFalse(rehydrated.filterIsInstance<PhoneDirectWireClient.AgentMessage.User>().any { it.content.contains("Old turn 1") })
    }
}
