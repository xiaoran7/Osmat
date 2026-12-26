package dev.tanner.osmat

import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.OnDeviceCompactionSupport
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.PcSessionContextSupport
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SecureConfigStore.StoredSessionMessage
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class AndroidCompactionStagingAndCarryoverTest {

    private fun newStore(): Pair<SecureConfigStore, File> {
        val dir = Files.createTempDirectory("osmat-compaction-staging-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), LinkedHashMap(), dir)
        store.saveGatewayConfig(apiBaseUrl = "https://api.example.test/v1", apiKey = "sk-test", defaultModel = "gpt-5.4")
        return store to dir
    }

    private fun seedLongHistory(store: SecureConfigStore, sessionId: String) {
        val turns = (1..6).flatMap { i ->
            listOf(
                StoredSessionMessage("user", "Earlier user turn $i " + "history-body-$i ".repeat(24), entryId = "u$i"),
                StoredSessionMessage("assistant", "Earlier assistant turn $i " + "reply-body-$i ".repeat(24), entryId = "a$i"),
            )
        }
        store.appendStructuredMessages(sessionId, "gpt-5.4", turns)
    }

    @Test
    fun overflowRecoveryRollsBackWithoutPersistingCompactionWhenRetryFails() = runBlocking {
        val (store, dir) = newStore()
        try {
            seedLongHistory(store, "sess_ov_fail")
            val attempts = AtomicInteger(0)
            val seenSizes = mutableListOf<Int>()
            val wire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome {
                    seenSizes.add(request.messages.size)
                    return if (attempts.incrementAndGet() == 1) {
                        AgentWireOutcome(
                            ok = false,
                            statusCode = 400,
                            protocol = request.protocol,
                            errorMessage = "context_length_exceeded: prompt is too long",
                        )
                    } else {
                        AgentWireOutcome(
                            ok = false,
                            statusCode = 502,
                            protocol = request.protocol,
                            errorMessage = "upstream temporary failure",
                        )
                    }
                }
            }
            val events = mutableListOf<Pair<String, String>>()
            val runner = OnDeviceAgentRunner(null, wire, store, EmbeddedPosixShell(File(dir, "ws")), null, null)
            val summary = runner.runStreaming(
                OnDeviceAgentRunner.AgentRunParams("run_ov_fail", "sess_ov_fail", "Continue analysis"),
            ) { ev, data -> events.add(ev to data) }

            assertFalse(summary.ok)
            assertEquals(2, attempts.get())
            assertTrue("Retry must use staged smaller projection", seenSizes[1] < seenSizes[0])
            assertFalse("Failed overflow retry must not emit compaction_done", events.any { it.first == "compaction_done" })

            val persisted = store.getSession("sess_ov_fail")!!.messages
            assertTrue("Failed overflow retry must persist zero compaction entries", persisted.none { it.role == "compaction" })
            assertEquals("u1", persisted.first().entryId)
            assertEquals("run_ov_fail_user", persisted.last().entryId)

            val rehydrated = OnDeviceAgentHelpers.rehydrateConversation(persisted).messages
            assertTrue(
                "Pre-overflow turns must remain intact after reload",
                rehydrated.filterIsInstance<PhoneDirectWireClient.AgentMessage.User>().any { it.content.contains("Earlier user turn 1") },
            )
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun overflowRecoveryRollsBackWithoutPersistingCompactionWhenRetryCancels() = runBlocking {
        val (store, dir) = newStore()
        try {
            seedLongHistory(store, "sess_ov_cancel")
            val cancelled = AtomicBoolean(false)
            val attempts = AtomicInteger(0)
            val wire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome {
                    return if (attempts.incrementAndGet() == 1) {
                        AgentWireOutcome(
                            ok = false,
                            statusCode = 413,
                            protocol = request.protocol,
                            errorMessage = "request_too_large",
                        )
                    } else {
                        cancelled.set(true)
                        AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "late response")
                    }
                }
            }
            val events = mutableListOf<Pair<String, String>>()
            val runner = OnDeviceAgentRunner(null, wire, store, EmbeddedPosixShell(File(dir, "ws")), null, null)
            try {
                runner.runStreaming(
                    params = OnDeviceAgentRunner.AgentRunParams("run_ov_cancel", "sess_ov_cancel", "Continue"),
                    runControl = OnDeviceAgentRunner.AgentRunControl(isCancelled = { cancelled.get() }),
                ) { ev, data -> events.add(ev to data) }
                fail("Expected CancellationException when overflow retry is cancelled")
            } catch (_: CancellationException) {
                // Expected cancellation path
            }

            assertEquals(2, attempts.get())
            assertFalse("Cancelled overflow retry must not emit compaction_done", events.any { it.first == "compaction_done" })
            val persisted = store.getSession("sess_ov_cancel")!!.messages
            assertTrue("Cancelled overflow retry must persist zero compaction entries", persisted.none { it.role == "compaction" })
            assertEquals("u1", persisted.first().entryId)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun manualCompactRejectsNonShrinkingCompactionWithHonestStatusReply() = runBlocking {
        val (store, dir) = newStore()
        try {
            store.appendStructuredMessages(
                "sess_manual_skip",
                "gpt-5.4",
                listOf(
                    StoredSessionMessage("user", "short hello", entryId = "u1"),
                    StoredSessionMessage("assistant", "short reply", entryId = "a1"),
                ),
            )
            val events = mutableListOf<Pair<String, String>>()
            val runner = OnDeviceAgentRunner(null, PhoneDirectWireClient(), store, EmbeddedPosixShell(File(dir, "ws")), null, null)
            val summary = runner.runStreaming(
                OnDeviceAgentRunner.AgentRunParams("run_manual_skip", "sess_manual_skip", "/compact focus"),
            ) { ev, data -> events.add(ev to data) }

            assertTrue(summary.ok)
            assertEquals(0, summary.turns)
            assertFalse("Non-shrinking manual /compact must not emit compaction_done", events.any { it.first == "compaction_done" })
            assertTrue("Reply must honestly report skipped compaction, got: ${summary.finalText}", summary.finalText.contains("已跳过上下文压缩"))
            assertTrue("Reply must include focus note", summary.finalText.contains("focus"))

            val persisted = store.getSession("sess_manual_skip")!!.messages
            assertTrue("Non-shrinking manual /compact must not persist a compaction entry", persisted.none { it.role == "compaction" })
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun modelSelfCheckpointRejectsNonShrinkingHandoffAndNoOpFoldOutputs() = runBlocking {
        val (store, dir) = newStore()
        try {
            // Case 1: handoff_phase on short session would grow context -> rejected
            store.appendStructuredMessages(
                "sess_self_handoff",
                "gpt-5.4",
                listOf(
                    StoredSessionMessage("user", "hi", entryId = "u1"),
                    StoredSessionMessage("assistant", "ok", entryId = "a1"),
                ),
            )
            var handoffStep = 0
            val handoffWire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome {
                    val calls = if (++handoffStep == 1) {
                        val args = buildJsonObject {
                            put("action", "handoff_phase")
                            put("summary", "A verbose self-checkpoint summary that is much longer than the existing short history")
                            put("keepRecentTurns", 2)
                        }
                        listOf(AgentToolCall("cp_handoff_1", "context_checkpoint", args.toString(), args))
                    } else {
                        assertFalse(
                            "Live conversation must not contain rejected checkpoint header",
                            request.messages.any { it is AgentMessage.User && it.checkpointSummary != null },
                        )
                        emptyList()
                    }
                    return AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = if (calls.isEmpty()) "done" else "", toolCalls = calls)
                }
            }
            val handoffEvents = mutableListOf<String>()
            val handoffRunner = OnDeviceAgentRunner(null, handoffWire, store, EmbeddedPosixShell(File(dir, "ws")), null, null)
            val handoffRes = handoffRunner.runStreaming(
                OnDeviceAgentRunner.AgentRunParams("run_self_handoff", "sess_self_handoff", "go"),
            ) { ev, _ -> handoffEvents.add(ev) }
            assertTrue(handoffRes.ok)
            assertFalse("Non-shrinking handoff_phase must not emit compaction_done", handoffEvents.contains("compaction_done"))
            assertTrue(store.getSession("sess_self_handoff")!!.messages.none { it.role == "compaction" })

            // Case 2: fold_outputs when no tool outputs are foldable -> rejected even via stageCompaction directly
            val shortMsgs = listOf(
                PhoneDirectWireClient.AgentMessage.User("run check"),
                PhoneDirectWireClient.AgentMessage.Assistant(
                    "",
                    toolCalls = listOf(PhoneDirectWireClient.AgentToolCall("c1", "exec_shell", "{}", JsonObject(emptyMap()))),
                ),
                PhoneDirectWireClient.AgentMessage.ToolResult("c1", "short ok", toolName = "exec_shell"),
            )
            val stagedNoFold = OnDeviceCompactionSupport.stageCompaction(
                systemPrompt = "sys",
                messages = shortMsgs,
                preserveRecentTurns = 1,
                aggressive = false,
                focus = "fold logs",
            )
            assertEquals(0, stagedNoFold.foldedCount)
            assertFalse("foldOnly with zero folded outputs must not be committable", stagedNoFold.canCommit)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun pcSessionMergeRetainsUnresolvedCommandIdOnLocalPagesIncludingIndeterminate() {
        fun pcMsg(json: String) = StoredSessionMessage("tool", json, toolName = "pc_control")

        for (status in listOf("queued", "indeterminate", "pending")) {
            val merged = PcSessionContextSupport.mergePcSessions(
                seed = emptyList(),
                messages = listOf(
                    pcMsg("""{"runnerId":"pc-1","hubSessionId":"hub-1","cursor":10,"commandId":"cmd-$status","status":"$status","local":true}"""),
                    pcMsg("""{"runnerId":"pc-1","hubSessionId":"hub-1","cursor":14,"local":true}"""),
                ),
            )
            val session = merged.sessions.single()
            assertEquals("Status '$status' must retain commandId across local:true pages", "cmd-$status", session["commandId"]?.jsonPrimitive?.contentOrNull)
            assertEquals(status, session["status"]?.jsonPrimitive?.contentOrNull)
            assertEquals("14", session["after"]?.jsonPrimitive?.contentOrNull)
        }

        val resolved = PcSessionContextSupport.mergePcSessions(
            seed = emptyList(),
            messages = listOf(
                pcMsg("""{"runnerId":"pc-1","hubSessionId":"hub-1","cursor":10,"commandId":"cmd-done","status":"indeterminate","local":true}"""),
                pcMsg("""{"runnerId":"pc-1","hubSessionId":"hub-1","cursor":20,"commandId":"cmd-done","status":"completed","local":true}"""),
            ),
        )
        val resolvedSession = resolved.sessions.single()
        assertNull("Resolved local:true status must clear commandId", resolvedSession["commandId"])
        assertEquals("completed", resolvedSession["status"]?.jsonPrimitive?.contentOrNull)
    }

    @Test
    fun pcSessionMergeRestoresPrioritizesAndSerializesHasMoreAcrossEightSessionCap() {
        fun pcMsg(json: String) = StoredSessionMessage("tool", json, toolName = "pc_control")

        val seedHasMore = buildJsonObject {
            put("runnerId", "pc-seed")
            put("hubSessionId", "hub-seed")
            put("after", 5)
            put("has_more", true)
        }
        val idlePages = (1..8).map { i ->
            pcMsg("""{"runnerId":"pc-idle-$i","hubSessionId":"hub-idle-$i","cursor":$i,"state":"idle"}""")
        }
        val mergedFromSeed = PcSessionContextSupport.mergePcSessions(
            seed = listOf(seedHasMore),
            messages = idlePages,
            cap = PcSessionContextSupport.MAX_RETAINED_PC_SESSIONS,
        )
        assertEquals(8, mergedFromSeed.sessions.size)
        val keptSeed = mergedFromSeed.sessions.firstOrNull { it["hubSessionId"]?.jsonPrimitive?.contentOrNull == "hub-seed" }
        assertTrue("Session with restored has_more:true must be prioritized inside the 8-session cap", keptSeed != null)
        assertEquals(true, keptSeed!!["has_more"]?.jsonPrimitive?.booleanOrNull)

        // Newer page with has_more:false clears has_more from serialized output
        val cleared = PcSessionContextSupport.mergePcSessions(
            seed = listOf(seedHasMore),
            messages = listOf(pcMsg("""{"runnerId":"pc-seed","hubSessionId":"hub-seed","cursor":9,"has_more":false}""")),
        )
        assertNull("has_more must be omitted when false", cleared.sessions.single()["has_more"])
    }
}
