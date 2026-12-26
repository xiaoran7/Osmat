package dev.tanner.osmat

import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.keepalive.sessionContext
import dev.tanner.osmat.security.PcSessionContextSupport
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SessionStoreSupport
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SessionHistoryTrimmerTest {
    @Test
    fun trimMessagesAtTurnBoundaryBoundsTailFollowUpForUncheckpointedAndCheckpointedRuns() {
        fun toolPair(id: String): List<SecureConfigStore.StoredSessionMessage> = listOf(
            SecureConfigStore.StoredSessionMessage(
                role = "assistant",
                content = "",
                toolCalls = listOf(SecureConfigStore.StoredToolCall(id, "exec_shell", """{"command":"echo $id"}""")),
            ),
            SecureConfigStore.StoredSessionMessage(
                role = "tool",
                content = "ok-$id",
                toolCallId = id,
                toolName = "exec_shell",
            ),
        )

        // 1. Uncheckpointed 161-message run with tail follow-up (previously wiped to 2 messages)
        val initialUser = SecureConfigStore.StoredSessionMessage("user", "Investigate long build failure")
        val uncheckpointed = listOf(initialUser) +
            (1..79).flatMap { toolPair("u$it") } +
            listOf(
                SecureConfigStore.StoredSessionMessage("user", "continue"),
                SecureConfigStore.StoredSessionMessage("assistant", "continuing"),
            )
        assertEquals(161, uncheckpointed.size)

        val trimmedNoCp = SessionStoreSupport.trimMessagesAtTurnBoundary(uncheckpointed)
        assertTrue("Expected 158..160 retained messages, got ${trimmedNoCp.size}", trimmedNoCp.size in 158..160)
        assertEquals(initialUser, trimmedNoCp.first())
        assertEquals("assistant", trimmedNoCp[1].role)
        assertEquals("continue", trimmedNoCp[trimmedNoCp.lastIndex - 1].content)
        assertEquals("continuing", trimmedNoCp.last().content)

        val rehydratedNoCp = OnDeviceAgentHelpers.rehydrateConversation(uncheckpointed).messages
        assertEquals(initialUser.content, (rehydratedNoCp.first() as PhoneDirectWireClient.AgentMessage.User).content)
        val noCpToolResults = rehydratedNoCp.filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>()
        val noCpToolCalls = rehydratedNoCp.filterIsInstance<PhoneDirectWireClient.AgentMessage.Assistant>().flatMap { it.toolCalls }
        assertEquals(noCpToolCalls.map { it.id }, noCpToolResults.map { it.toolCallId })
        assertTrue("Zero interrupted tool placeholders expected", noCpToolResults.none { it.isError })

        // 2. Checkpointed 162-message run with tail follow-up (previously wiped to 3 messages)
        val checkpoint = SecureConfigStore.StoredSessionMessage(
            role = "compaction",
            content = "Earlier investigation summary",
            checkpointContext = SecureConfigStore.StoredContext(initialRequest = "Original task"),
        )
        val checkpointed = listOf(
            checkpoint,
            SecureConfigStore.StoredSessionMessage("user", "resume after compaction"),
        ) + (1..79).flatMap { toolPair("c$it") } + listOf(
            SecureConfigStore.StoredSessionMessage("user", "continue"),
            SecureConfigStore.StoredSessionMessage("assistant", "almost done"),
        )
        assertEquals(162, checkpointed.size)

        val trimmedWithCp = SessionStoreSupport.trimMessagesAtTurnBoundary(checkpointed)
        assertTrue("Expected 158..160 retained messages, got ${trimmedWithCp.size}", trimmedWithCp.size in 158..160)
        assertEquals("compaction", trimmedWithCp.first().role)
        assertEquals(checkpoint.content, trimmedWithCp.first().content)
        assertEquals("assistant", trimmedWithCp[1].role)
        assertEquals("continue", trimmedWithCp[trimmedWithCp.lastIndex - 1].content)

        val rehydratedWithCp = OnDeviceAgentHelpers.rehydrateConversation(checkpointed).messages
        val cpHeader = rehydratedWithCp.first() as PhoneDirectWireClient.AgentMessage.User
        assertEquals(checkpoint.content, cpHeader.checkpointSummary)
        val cpToolResults = rehydratedWithCp.filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>()
        val cpToolCalls = rehydratedWithCp.filterIsInstance<PhoneDirectWireClient.AgentMessage.Assistant>().flatMap { it.toolCalls }
        assertEquals(cpToolCalls.map { it.id }, cpToolResults.map { it.toolCallId })
        assertTrue("Zero interrupted tool placeholders expected", cpToolResults.none { it.isError })
    }

    @Test
    fun trimMessagesAtTurnBoundaryFoldsDroppedToolSearchAndPcControlWithAccountIsolation() {
        val acctA = PcSessionContextSupport.AgentHubAccountScope("https://hub.example.test", "fp-acct-a")
        val loggedOut = PcSessionContextSupport.AgentHubAccountScope("", "")
        fun toolPair(id: String): List<SecureConfigStore.StoredSessionMessage> = listOf(
            SecureConfigStore.StoredSessionMessage(
                role = "assistant",
                content = "",
                toolCalls = listOf(SecureConfigStore.StoredToolCall(id, "exec_shell")),
            ),
            SecureConfigStore.StoredSessionMessage("tool", "ok-$id", toolCallId = id, toolName = "exec_shell"),
        )
        val taggedPc = PcSessionContextSupport.tagPcControlOutputForAccount(
            """{"runnerId":"pc-1","hubSessionId":"hub-1","cursor":19,"commandId":"cmd-9","status":"queued","state":"running"}""",
            acctA,
        )

        // Case A: Kept compaction anchor folds both dropped tool_search activations and account-scoped pc_control
        val keptCpHistory = listOf(
            SecureConfigStore.StoredSessionMessage(
                role = "compaction",
                content = "checkpoint-0",
                checkpointContext = SecureConfigStore.StoredContext(initialRequest = "deploy app"),
            ),
            SecureConfigStore.StoredSessionMessage("user", "start"),
            SecureConfigStore.StoredSessionMessage("tool", """{"activated":["web_fetch","grep_search"]}""", toolName = "tool_search"),
            SecureConfigStore.StoredSessionMessage("tool", taggedPc, toolName = "pc_control"),
        ) + (1..78).flatMap { toolPair("k$it") } + listOf(
            SecureConfigStore.StoredSessionMessage("user", "continue"),
            SecureConfigStore.StoredSessionMessage("assistant", "running"),
        )

        val trimmedAcctA = SessionStoreSupport.trimMessagesAtTurnBoundary(keptCpHistory, activeAccount = acctA)
        assertTrue("Expected 158..160 retained messages, got ${trimmedAcctA.size}", trimmedAcctA.size in 158..160)
        assertEquals("compaction", trimmedAcctA.first().role)
        val ctxAcctA = sessionContext(trimmedAcctA, activeAccount = acctA)
        assertTrue(ctxAcctA.tools.containsAll(listOf("pc_control", "web_fetch", "grep_search")))
        assertEquals("19", ctxAcctA.pcSessions.single()["after"]?.jsonPrimitive?.contentOrNull)

        val trimmedLoggedOut = SessionStoreSupport.trimMessagesAtTurnBoundary(keptCpHistory, activeAccount = loggedOut)
        assertEquals("compaction", trimmedLoggedOut.first().role)
        val ctxLoggedOut = sessionContext(trimmedLoggedOut, activeAccount = loggedOut)
        assertTrue("Logged-out trim must not fold pc_control sessions", ctxLoggedOut.pcSessions.isEmpty())
        assertTrue(ctxLoggedOut.tools.containsAll(listOf("web_fetch", "grep_search")))

        // Case B: Synthesized compaction anchor slot-reservation uses bounded lookahead and folds tool_search + pc_control
        val synthHistory = listOf(
            SecureConfigStore.StoredSessionMessage("tool", taggedPc, toolName = "pc_control"),
            SecureConfigStore.StoredSessionMessage("user", "start delegated job"),
            SecureConfigStore.StoredSessionMessage("tool", """{"activated":["web_fetch"]}""", toolName = "tool_search"),
        ) + (1..78).flatMap { toolPair("s$it") } + listOf(
            SecureConfigStore.StoredSessionMessage("user", "continue"),
            SecureConfigStore.StoredSessionMessage("assistant", "ok"),
        )
        assertEquals(161, synthHistory.size)

        val trimmedSynth = SessionStoreSupport.trimMessagesAtTurnBoundary(synthHistory, activeAccount = acctA)
        assertTrue("Expected 158..160 retained messages, got ${trimmedSynth.size}", trimmedSynth.size in 158..160)
        assertEquals("compaction", trimmedSynth.first().role)
        assertEquals("assistant", trimmedSynth[1].role)
        val synthCtx = sessionContext(trimmedSynth, activeAccount = acctA)
        assertTrue(synthCtx.tools.containsAll(listOf("pc_control", "web_fetch")))
        assertEquals("19", synthCtx.pcSessions.single()["after"]?.jsonPrimitive?.contentOrNull)

        val trimmedSynthLoggedOut = SessionStoreSupport.trimMessagesAtTurnBoundary(synthHistory, activeAccount = loggedOut)
        assertEquals("user", trimmedSynthLoggedOut.first().role)
        assertTrue(sessionContext(trimmedSynthLoggedOut, activeAccount = loggedOut).pcSessions.isEmpty())
    }

    @Test
    fun trimMessagesAtTurnBoundaryPreservesDroppedToolSearchWithoutPcControl() {
        fun toolPair(id: String): List<SecureConfigStore.StoredSessionMessage> = listOf(
            SecureConfigStore.StoredSessionMessage(
                role = "assistant",
                content = "",
                toolCalls = listOf(SecureConfigStore.StoredToolCall(id, "exec_shell")),
            ),
            SecureConfigStore.StoredSessionMessage("tool", "ok-$id", toolCallId = id, toolName = "exec_shell"),
        )

        val pureOnDeviceHistory = listOf(
            SecureConfigStore.StoredSessionMessage("user", "Inspect workspace without PC control"),
            SecureConfigStore.StoredSessionMessage(
                role = "assistant",
                content = "",
                toolCalls = listOf(SecureConfigStore.StoredToolCall("ts_1", "tool_search", """{"query":"web_fetch"}""")),
            ),
            SecureConfigStore.StoredSessionMessage(
                role = "tool",
                content = """{"activated":["web_fetch","grep_search"]}""",
                toolCallId = "ts_1",
                toolName = "tool_search",
            ),
        ) + (1..79).flatMap { toolPair("p$it") } + listOf(
            SecureConfigStore.StoredSessionMessage("user", "continue"),
            SecureConfigStore.StoredSessionMessage("assistant", "done"),
        )
        assertTrue(pureOnDeviceHistory.size > SessionStoreSupport.MAX_STRUCTURED_MESSAGES_PER_SESSION)

        val trimmed = SessionStoreSupport.trimMessagesAtTurnBoundary(pureOnDeviceHistory, activeAccount = null)
        assertTrue("Expected <= 160 retained messages, got ${trimmed.size}", trimmed.size <= SessionStoreSupport.MAX_STRUCTURED_MESSAGES_PER_SESSION)
        assertEquals("compaction", trimmed.first().role)
        assertEquals("assistant", trimmed[1].role)

        val ctx = sessionContext(trimmed, activeAccount = null)
        assertEquals("Inspect workspace without PC control", ctx.initialRequest)
        assertTrue("Expected web_fetch and grep_search retained, got ${ctx.tools}", ctx.tools.containsAll(listOf("web_fetch", "grep_search")))
        assertTrue("Expected no pcSessions on pure on-device trim", ctx.pcSessions.isEmpty())
    }

    @Test
    fun trimMessagesAtTurnBoundaryDoesNotAnchorOnFoldOnlyMarkerAndPreservesRehydrationFolding() {
        val verboseBody = "x".repeat(300)
        fun verboseToolPair(id: String): List<SecureConfigStore.StoredSessionMessage> = listOf(
            SecureConfigStore.StoredSessionMessage(
                role = "assistant",
                content = "step-$id",
                toolCalls = listOf(SecureConfigStore.StoredToolCall(id, "exec_shell", """{"command":"echo $id"}""")),
            ),
            SecureConfigStore.StoredSessionMessage(
                role = "tool",
                content = "output-$id:$verboseBody",
                toolCallId = id,
                toolName = "exec_shell",
            ),
        )

        val initialUser = SecureConfigStore.StoredSessionMessage("user", "Investigate long build failure")
        val foldMarker = SecureConfigStore.StoredSessionMessage(
            role = "compaction",
            content = "Fold verbose shell outputs",
            keepRecentTurns = 2,
            foldOnly = true,
        )
        // 1 initial user + 78 tool pairs (156) + 1 fold-only marker + 1 trailing user + 2 trailing messages = 161
        val history = listOf(initialUser) +
            (1..78).flatMap { verboseToolPair("f$it") } +
            listOf(
                foldMarker,
                SecureConfigStore.StoredSessionMessage("user", "continue"),
                SecureConfigStore.StoredSessionMessage("assistant", "still working"),
                SecureConfigStore.StoredSessionMessage("assistant", "almost done"),
            )
        assertEquals(161, history.size)

        val trimmed = SessionStoreSupport.trimMessagesAtTurnBoundary(history)
        assertTrue("Expected 158..160 retained messages, got ${trimmed.size}", trimmed.size in 158..160)
        assertEquals(initialUser, trimmed.first())
        assertEquals("assistant", trimmed[1].role)
        assertTrue("Fold-only marker should remain in retained tail", trimmed.any { it.role == "compaction" && it.foldOnly })
        assertEquals("continue", trimmed[trimmed.lastIndex - 2].content)
        assertEquals("almost done", trimmed.last().content)

        val rehydrated = OnDeviceAgentHelpers.rehydrateConversation(history).messages
        val users = rehydrated.filterIsInstance<PhoneDirectWireClient.AgentMessage.User>()
        assertTrue("Initial user request should survive rehydration", users.any { it.content == initialUser.content })
        assertTrue("Trailing user turn should survive rehydration", users.any { it.content == "continue" })

        val assistants = rehydrated.filterIsInstance<PhoneDirectWireClient.AgentMessage.Assistant>()
        assertTrue("Unsummarized pre-marker assistant turns should survive", assistants.any { it.content == "step-f2" })
        assertTrue("Trailing assistant turn should survive", assistants.any { it.content == "almost done" })

        val toolResults = rehydrated.filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>()
        val toolCalls = assistants.flatMap { it.toolCalls }
        assertEquals(toolCalls.map { it.id }, toolResults.map { it.toolCallId })
        assertTrue("Zero interrupted tool placeholders expected", toolResults.none { it.isError })

        val earlyResult = toolResults.first { it.toolCallId == "f2" }
        assertTrue("Tool output before protectedStart should be folded, got: ${earlyResult.content}", earlyResult.content.startsWith("[Folded exec_shell, "))
        val recentResult = toolResults.first { it.toolCallId == "f78" }
        assertTrue("Tool output at/after protectedStart should remain intact", recentResult.content.startsWith("output-f78:"))
    }

    @Test
    fun trimMessagesAtTurnBoundaryAnchorsEarlierFullCheckpointWhenFollowedByFoldOnlyMarker() {
        val acctA = PcSessionContextSupport.AgentHubAccountScope("https://hub.example.test", "fp-acct-a")
        fun toolPair(id: String): List<SecureConfigStore.StoredSessionMessage> = listOf(
            SecureConfigStore.StoredSessionMessage(
                role = "assistant",
                content = "",
                toolCalls = listOf(SecureConfigStore.StoredToolCall(id, "exec_shell")),
            ),
            SecureConfigStore.StoredSessionMessage("tool", "ok-$id", toolCallId = id, toolName = "exec_shell"),
        )
        val taggedPc = PcSessionContextSupport.tagPcControlOutputForAccount(
            """{"runnerId":"pc-2","hubSessionId":"hub-2","cursor":42,"commandId":"cmd-42","status":"queued","state":"running"}""",
            acctA,
        )
        val fullCheckpoint = SecureConfigStore.StoredSessionMessage(
            role = "compaction",
            content = "Earlier full investigation summary",
            foldOnly = false,
            checkpointContext = SecureConfigStore.StoredContext(initialRequest = "Original deployment task"),
        )
        val foldMarker = SecureConfigStore.StoredSessionMessage(
            role = "compaction",
            content = "Fold later tool outputs",
            keepRecentTurns = 1,
            foldOnly = true,
        )

        val history = listOf(
            fullCheckpoint,
            SecureConfigStore.StoredSessionMessage("user", "resume after full compaction"),
            SecureConfigStore.StoredSessionMessage("tool", """{"activated":["grep_search"]}""", toolName = "tool_search"),
            SecureConfigStore.StoredSessionMessage("tool", taggedPc, toolName = "pc_control"),
        ) + (1..77).flatMap { toolPair("m$it") } + listOf(
            foldMarker,
            SecureConfigStore.StoredSessionMessage("user", "continue"),
            SecureConfigStore.StoredSessionMessage("assistant", "finishing"),
        )
        assertEquals(161, history.size)

        val trimmed = SessionStoreSupport.trimMessagesAtTurnBoundary(history, activeAccount = acctA)
        assertTrue("Expected 158..160 retained messages, got ${trimmed.size}", trimmed.size in 158..160)
        assertEquals("compaction", trimmed.first().role)
        assertTrue("Anchor must be the earlier full compaction checkpoint", !trimmed.first().foldOnly)
        assertEquals(fullCheckpoint.content, trimmed.first().content)
        assertTrue("Later fold-only marker should remain in retained tail", trimmed.drop(1).any { it.role == "compaction" && it.foldOnly })

        val ctx = sessionContext(trimmed, activeAccount = acctA)
        assertEquals("Original deployment task", ctx.initialRequest)
        assertTrue(ctx.tools.containsAll(listOf("pc_control", "grep_search")))
        assertEquals("42", ctx.pcSessions.single()["after"]?.jsonPrimitive?.contentOrNull)
    }
}
