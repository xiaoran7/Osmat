package dev.tanner.osmat

import dev.tanner.osmat.keepalive.AndroidRunRegistry
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.OnDeviceToolPersistenceSupport
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SecureConfigStore.StoredSessionMessage
import dev.tanner.osmat.security.SecureConfigStore.StoredSessionRecord
import dev.tanner.osmat.security.SecureConfigStore.StoredToolCall
import dev.tanner.osmat.security.SessionDiskStore
import dev.tanner.osmat.security.SessionStoreSupport
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Regression suite for Android `run_error` usage/abort propagation and overflow-retry token accounting:
 * 1. Overflow-recovery retries accumulate first-attempt and retry tokens without double-counting
 *    (both when retry succeeds and when retry fails with `WIRE_TURN_ERROR`).
 * 2. `WIRE_TURN_ERROR`, `MAX_TURNS_EXCEEDED`, and post-turn `SESSION_PERSIST_FAILED` emit
 *    accumulated `usage` and `lastTurnUsage` without `aborted`.
 * 3. Mid-run user cancellation via `AndroidRunRegistry` emits a single `RUN_ABORTED` event with
 *    `aborted: true`, actual `turn`, `usage`, and `lastTurnUsage` (no duplicate fallback event).
 * 4. Pre-loop cancellation via `AndroidRunRegistry` emits `RUN_ABORTED` with `aborted: true`,
 *    `turn = 0`, and omits `usage` and `lastTurnUsage`.
 *
 * Author: Tanner
 */
class AndroidRunErrorUsageAndAbortTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun newStore(prefix: String): Pair<SecureConfigStore, File> {
        val dir = Files.createTempDirectory(prefix).toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), LinkedHashMap(), File(dir, "store"))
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

    private fun waitUntil(timeoutMs: Long, predicate: () -> Boolean) {
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs)
        while (System.nanoTime() < deadline) {
            if (predicate()) return
            Thread.sleep(15L)
        }
        assertTrue("Condition not met within ${timeoutMs}ms", predicate())
    }

    private fun parseUsage(obj: JsonObject, key: String): JsonObject {
        val raw = obj[key]
        assertNotNull("Expected '$key' in payload: $obj", raw)
        return raw!!.jsonObject
    }

    @Test
    fun overflowRetryAccumulatesFirstAttemptAndRetryTokensWithoutDoubleCounting() = runBlocking {
        val (store, dir) = newStore("osmat-ov-usage-ok-")
        try {
            seedLongHistory(store, "sess_ov_ok")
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
                            statusCode = 400,
                            protocol = request.protocol,
                            errorMessage = "context_length_exceeded: prompt is too long",
                            usage = AgentTokenUsage(inputTokens = 1200, outputTokens = 30, cacheReadTokens = 400, totalInputTokens = 1600),
                        )
                    } else {
                        AgentWireOutcome(
                            ok = true,
                            statusCode = 200,
                            protocol = request.protocol,
                            text = "Recovered reply",
                            usage = AgentTokenUsage(inputTokens = 500, outputTokens = 80, cacheReadTokens = 100, totalInputTokens = 600),
                        )
                    }
                }
            }
            val events = mutableListOf<Pair<String, String>>()
            val runner = OnDeviceAgentRunner(null, wire, store, EmbeddedPosixShell(File(dir, "ws")), null, null)
            val summary = runner.runStreaming(
                OnDeviceAgentRunner.AgentRunParams("run_ov_ok", "sess_ov_ok", "Continue", enableApprovals = false),
            ) { ev, data -> events.add(ev to data) }

            assertTrue(summary.ok)
            assertEquals(2, attempts.get())
            assertEquals(1700, summary.usage.inputTokens)
            assertEquals(110, summary.usage.outputTokens)
            assertEquals(500, summary.usage.cacheReadTokens)
            assertEquals(2200, summary.usage.totalInputTokens)

            val doneObj = json.parseToJsonElement(events.last { it.first == "run_done" }.second).jsonObject
            val doneUsage = parseUsage(doneObj, "usage")
            assertEquals(1700, doneUsage["inputTokens"]?.jsonPrimitive?.intOrNull)
            assertEquals(110, doneUsage["outputTokens"]?.jsonPrimitive?.intOrNull)
            assertEquals(500, doneUsage["cacheReadTokens"]?.jsonPrimitive?.intOrNull)
            assertEquals(2200, doneUsage["totalInputTokens"]?.jsonPrimitive?.intOrNull)
            val lastTurn = parseUsage(doneObj, "lastTurnUsage")
            assertEquals(500, lastTurn["inputTokens"]?.jsonPrimitive?.intOrNull)
            assertEquals(80, lastTurn["outputTokens"]?.jsonPrimitive?.intOrNull)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun overflowRetryFailureEmitsWireTurnErrorWithCombinedUsageAndLastTurnUsage() = runBlocking {
        val (store, dir) = newStore("osmat-ov-usage-err-")
        try {
            seedLongHistory(store, "sess_ov_err")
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
                            statusCode = 400,
                            protocol = request.protocol,
                            errorMessage = "context_length_exceeded: prompt is too long",
                            usage = AgentTokenUsage(inputTokens = 1000, outputTokens = 20),
                        )
                    } else {
                        AgentWireOutcome(
                            ok = false,
                            statusCode = 502,
                            protocol = request.protocol,
                            errorMessage = "upstream 502 after compaction",
                            usage = AgentTokenUsage(inputTokens = 450, outputTokens = 15),
                        )
                    }
                }
            }
            val events = mutableListOf<Pair<String, String>>()
            val runner = OnDeviceAgentRunner(null, wire, store, EmbeddedPosixShell(File(dir, "ws")), null, null)
            val summary = runner.runStreaming(
                OnDeviceAgentRunner.AgentRunParams("run_ov_err", "sess_ov_err", "Continue", enableApprovals = false),
            ) { ev, data -> events.add(ev to data) }

            assertFalse(summary.ok)
            assertEquals(1450, summary.usage.inputTokens)
            assertEquals(35, summary.usage.outputTokens)

            val errObj = json.parseToJsonElement(events.last { it.first == "run_error" }.second).jsonObject
            assertEquals("WIRE_TURN_ERROR", errObj["code"]?.jsonPrimitive?.content)
            assertEquals(1, errObj["turn"]?.jsonPrimitive?.intOrNull)
            assertNull("Non-abort error must omit aborted flag", errObj["aborted"])
            val usage = parseUsage(errObj, "usage")
            assertEquals(1450, usage["inputTokens"]?.jsonPrimitive?.intOrNull)
            assertEquals(35, usage["outputTokens"]?.jsonPrimitive?.intOrNull)
            val lastTurn = parseUsage(errObj, "lastTurnUsage")
            assertEquals(450, lastTurn["inputTokens"]?.jsonPrimitive?.intOrNull)
            assertEquals(15, lastTurn["outputTokens"]?.jsonPrimitive?.intOrNull)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun maxTurnsExceededEmitsUsageAndLastTurnUsageOnRunError() = runBlocking {
        val (store, dir) = newStore("osmat-maxturns-usage-")
        try {
            val turnCalls = AtomicInteger(0)
            val wire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome {
                    val n = turnCalls.incrementAndGet()
                    val args = buildJsonObject { put("query", "turn$n") }
                    return AgentWireOutcome(
                        ok = true,
                        statusCode = 200,
                        protocol = request.protocol,
                        text = "step $n",
                        toolCalls = listOf(
                            AgentToolCall(id = "call_$n", name = "tool_search", arguments = args, argumentsJson = args.toString()),
                        ),
                        usage = AgentTokenUsage(inputTokens = 300 * n, outputTokens = 50 * n),
                    )
                }
            }
            val events = mutableListOf<Pair<String, String>>()
            val runner = OnDeviceAgentRunner(null, wire, store, EmbeddedPosixShell(File(dir, "ws")), null, null)
            val summary = runner.runStreaming(
                OnDeviceAgentRunner.AgentRunParams("run_max", "sess_max", "Keep looping", maxTurns = 2, enableApprovals = false),
            ) { ev, data -> events.add(ev to data) }

            assertFalse(summary.ok)
            assertEquals(2, summary.turns)

            val errObj = json.parseToJsonElement(events.last { it.first == "run_error" }.second).jsonObject
            assertEquals("MAX_TURNS_EXCEEDED", errObj["code"]?.jsonPrimitive?.content)
            assertEquals(2, errObj["turn"]?.jsonPrimitive?.intOrNull)
            assertNull(errObj["aborted"])
            val usage = parseUsage(errObj, "usage")
            assertEquals(900, usage["inputTokens"]?.jsonPrimitive?.intOrNull)
            assertEquals(150, usage["outputTokens"]?.jsonPrimitive?.intOrNull)
            val lastTurn = parseUsage(errObj, "lastTurnUsage")
            assertEquals(600, lastTurn["inputTokens"]?.jsonPrimitive?.intOrNull)
            assertEquals(100, lastTurn["outputTokens"]?.jsonPrimitive?.intOrNull)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun postTurnSessionPersistFailedEmitsUsageAndLastTurnUsage() = runBlocking {
        val dir = Files.createTempDirectory("osmat-persist-usage-").toFile()
        val storageDir = File(dir, "store").apply { mkdirs() }
        val sessionsDir = File(storageDir, SessionDiskStore.SESSIONS_DIR_NAME).apply { mkdirs() }
        // Keep per-session .tmp as a directory so writeSession fails with IOException
        File(sessionsDir, "${SessionDiskStore.sessionFileName("sess_persist_usage")}.tmp").mkdirs()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = storageDir)
        store.saveGatewayConfig(apiBaseUrl = "https://api.example.test/v1", apiKey = "sk-test", defaultModel = "gpt-5.4")
        try {
            val wire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome = AgentWireOutcome(
                    ok = true,
                    statusCode = 200,
                    protocol = request.protocol,
                    text = "reply that fails to persist",
                    usage = AgentTokenUsage(inputTokens = 640, outputTokens = 95, cacheReadTokens = 120),
                )
            }
            val events = mutableListOf<Pair<String, String>>()
            val runner = OnDeviceAgentRunner(null, wire, store, EmbeddedPosixShell(File(dir, "ws")), null, null)
            val summary = runner.runStreaming(
                OnDeviceAgentRunner.AgentRunParams("run_persist", "sess_persist_usage", "hello", enableApprovals = false),
            ) { ev, data -> events.add(ev to data) }

            assertFalse(summary.ok)
            val errObj = json.parseToJsonElement(events.last { it.first == "run_error" }.second).jsonObject
            assertEquals("SESSION_PERSIST_FAILED", errObj["code"]?.jsonPrimitive?.content)
            assertEquals(1, errObj["turn"]?.jsonPrimitive?.intOrNull)
            assertNull(errObj["aborted"])
            val usage = parseUsage(errObj, "usage")
            assertEquals(640, usage["inputTokens"]?.jsonPrimitive?.intOrNull)
            assertEquals(95, usage["outputTokens"]?.jsonPrimitive?.intOrNull)
            assertEquals(120, usage["cacheReadTokens"]?.jsonPrimitive?.intOrNull)
            val lastTurn = parseUsage(errObj, "lastTurnUsage")
            assertEquals(640, lastTurn["inputTokens"]?.jsonPrimitive?.intOrNull)
            assertEquals(95, lastTurn["outputTokens"]?.jsonPrimitive?.intOrNull)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun midRunCancellationViaRegistryEmitsSingleRunAbortedWithUsageAndTurn() {
        val (store, dir) = newStore("osmat-abort-usage-")
        val registry = AndroidRunRegistry()
        val turn2Entered = CountDownLatch(1)
        val turnCalls = AtomicInteger(0)
        try {
            val wire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome {
                    val n = turnCalls.incrementAndGet()
                    if (n == 1) {
                        val args = buildJsonObject { put("query", "shell") }
                        return AgentWireOutcome(
                            ok = true,
                            statusCode = 200,
                            protocol = request.protocol,
                            text = "turn 1 tool",
                            toolCalls = listOf(
                                AgentToolCall(id = "call_abort_1", name = "tool_search", arguments = args, argumentsJson = args.toString()),
                            ),
                            usage = AgentTokenUsage(inputTokens = 820, outputTokens = 65, cacheReadTokens = 200),
                        )
                    }
                    turn2Entered.countDown()
                    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
                    while (System.nanoTime() < deadline) {
                        if (request.isCancelled?.invoke() == true) {
                            throw CancellationException("Run aborted by user.")
                        }
                        Thread.sleep(10L)
                    }
                    return AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "unreachable")
                }
            }
            val runner = OnDeviceAgentRunner(null, wire, store, EmbeddedPosixShell(File(dir, "ws")), null, null)
            val runId = registry.startDetachedRun("run_abort_mid", "sess_abort_mid") { handle ->
                val control = OnDeviceAgentRunner.AgentRunControl(isCancelled = { handle.isCancelled() })
                runner.runStreaming(
                    OnDeviceAgentRunner.AgentRunParams("run_abort_mid", "sess_abort_mid", "do work", enableApprovals = false),
                    control,
                ) { ev, data -> handle.publishEvent(ev, data) }
            }

            assertTrue("Expected turn 2 to start", turn2Entered.await(3, TimeUnit.SECONDS))
            val (aborted, _) = registry.abortRun(runId)
            assertTrue("Expected abortRun to find active run", aborted)
            waitUntil(3_000L) { registry.listActiveRuns("sess_abort_mid").isEmpty() }

            val sub = registry.subscribe(runId, 0L) {}
            sub.unsubscribe()
            assertTrue(sub.found && sub.finished)
            assertFalse("run_done must not be emitted on abort", sub.replay.any { it.event == "run_done" })

            val errorEvents = sub.replay.filter { it.event == "run_error" }
            assertEquals("Must emit exactly one run_error without duplicate fallback", 1, errorEvents.size)
            val errObj = json.parseToJsonElement(errorEvents[0].dataJson).jsonObject
            assertEquals(false, errObj["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("RUN_ABORTED", errObj["code"]?.jsonPrimitive?.content)
            assertEquals(true, errObj["aborted"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(2, errObj["turn"]?.jsonPrimitive?.intOrNull)

            val usage = parseUsage(errObj, "usage")
            assertEquals(820, usage["inputTokens"]?.jsonPrimitive?.intOrNull)
            assertEquals(65, usage["outputTokens"]?.jsonPrimitive?.intOrNull)
            assertEquals(200, usage["cacheReadTokens"]?.jsonPrimitive?.intOrNull)
            val lastTurn = parseUsage(errObj, "lastTurnUsage")
            assertEquals(820, lastTurn["inputTokens"]?.jsonPrimitive?.intOrNull)
            assertEquals(65, lastTurn["outputTokens"]?.jsonPrimitive?.intOrNull)
        } finally {
            registry.close()
            dir.deleteRecursively()
        }
    }

    @Test
    fun preLoopCancellationViaRegistryEmitsRunAbortedWithAbortedTrueAndNoUsage() {
        val registry = AndroidRunRegistry()
        val entered = CountDownLatch(1)
        try {
            val runId = registry.startDetachedRun("run_abort_pre", "sess_abort_pre") { handle ->
                entered.countDown()
                val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
                while (System.nanoTime() < deadline) {
                    if (handle.isCancelled()) throw CancellationException("Aborted before loop.")
                    Thread.sleep(10L)
                }
            }
            assertTrue(entered.await(3, TimeUnit.SECONDS))
            val (aborted, _) = registry.abortRun(runId)
            assertTrue(aborted)
            waitUntil(3_000L) { registry.listActiveRuns("sess_abort_pre").isEmpty() }

            val sub = registry.subscribe(runId, 0L) {}
            sub.unsubscribe()
            assertTrue(sub.found && sub.finished)

            val errorEvents = sub.replay.filter { it.event == "run_error" }
            assertEquals(1, errorEvents.size)
            val errObj = json.parseToJsonElement(errorEvents[0].dataJson).jsonObject
            assertEquals("RUN_ABORTED", errObj["code"]?.jsonPrimitive?.content)
            assertEquals(true, errObj["aborted"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(0, errObj["turn"]?.jsonPrimitive?.intOrNull)
            assertNull("Pre-loop abort must omit usage", errObj["usage"])
            assertNull("Pre-loop abort must omit lastTurnUsage", errObj["lastTurnUsage"])
        } finally {
            registry.close()
        }
    }

    @Test
    fun midBatchCancellationPersistsRunAbortedToolResultOnlyForUnfinishedCalls() = runBlocking {
        val (store, dir) = newStore("osmat-abort-midbatch-")
        try {
            val args1 = buildJsonObject { put("query", "shell") }
            val args2 = buildJsonObject { put("query", "read") }
            val wire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome = AgentWireOutcome(
                    ok = true,
                    statusCode = 200,
                    protocol = request.protocol,
                    text = "Running two tools",
                    toolCalls = listOf(
                        AgentToolCall(id = "tc_done_1", name = "tool_search", arguments = args1, argumentsJson = args1.toString()),
                        AgentToolCall(id = "tc_aborted_2", name = "tool_search", arguments = args2, argumentsJson = args2.toString()),
                    ),
                    usage = AgentTokenUsage(inputTokens = 400, outputTokens = 40),
                )
            }
            val cancelled = AtomicBoolean(false)
            val runner = OnDeviceAgentRunner(null, wire, store, EmbeddedPosixShell(File(dir, "ws")), null, null)
            var caught: CancellationException? = null
            try {
                runner.runStreaming(
                    OnDeviceAgentRunner.AgentRunParams("run_midbatch", "sess_midbatch", "Run batch", enableApprovals = false),
                    OnDeviceAgentRunner.AgentRunControl(isCancelled = { cancelled.get() }),
                ) { ev, data ->
                    if (ev == "tool_end" && data.contains("tc_done_1")) {
                        cancelled.set(true)
                    }
                }
            } catch (e: CancellationException) {
                caught = e
            }
            assertNotNull("Expected CancellationException on mid-batch abort", caught)

            val persisted = store.getSession("sess_midbatch")
            assertNotNull(persisted)
            val toolMsgs = persisted!!.messages.filter { SessionStoreSupport.isToolRole(it.role) }
            assertEquals("Expected one completed and one synthetic aborted tool result", 2, toolMsgs.size)

            val doneMsg = toolMsgs.single { it.toolCallId == "tc_done_1" }
            assertFalse("Completed call must keep isError=false", doneMsg.isError)
            assertEquals("tc_done_1_res", doneMsg.entryId)

            val abortedMsg = toolMsgs.single { it.toolCallId == "tc_aborted_2" }
            assertTrue("Aborted call must persist isError=true", abortedMsg.isError)
            assertEquals("tc_aborted_2_res", abortedMsg.entryId)
            assertEquals("tool_search", abortedMsg.toolName)
            val abortedPayload = json.parseToJsonElement(abortedMsg.content).jsonObject
            assertEquals(false, abortedPayload["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("RUN_ABORTED", abortedPayload["code"]?.jsonPrimitive?.contentOrNull)
            assertEquals(true, abortedPayload["aborted"]?.jsonPrimitive?.booleanOrNull)
            assertTrue(abortedPayload["error"]?.jsonPrimitive?.contentOrNull?.isNotBlank() == true)

            val projected = ArrayList<JsonObject>()
            SessionStoreSupport.projectEntries(persisted, projected)
            val tcDoneProj = projected.single { it["kind"]?.jsonPrimitive?.contentOrNull == "tool_call" && it["toolCallId"]?.jsonPrimitive?.contentOrNull == "tc_done_1" }
            val tcAbortedProj = projected.single { it["kind"]?.jsonPrimitive?.contentOrNull == "tool_call" && it["toolCallId"]?.jsonPrimitive?.contentOrNull == "tc_aborted_2" }
            assertEquals("completed", tcDoneProj["toolStatus"]?.jsonPrimitive?.contentOrNull)
            assertEquals("failed", tcAbortedProj["toolStatus"]?.jsonPrimitive?.contentOrNull)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun immediateCancellationBeforeFirstToolCallPersistsRunAbortedForAllCalls() = runBlocking {
        val (store, dir) = newStore("osmat-abort-before-first-")
        try {
            val args1 = buildJsonObject { put("command", "echo one") }
            val args2 = buildJsonObject { put("query", "two") }
            val wire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome = AgentWireOutcome(
                    ok = true,
                    statusCode = 200,
                    protocol = request.protocol,
                    text = "Plan two tools",
                    toolCalls = listOf(
                        AgentToolCall(id = "tc_first_1", name = "exec_shell", arguments = args1, argumentsJson = args1.toString()),
                        AgentToolCall(id = "tc_second_2", name = "tool_search", arguments = args2, argumentsJson = args2.toString()),
                    ),
                )
            }
            val runner = OnDeviceAgentRunner(null, wire, store, EmbeddedPosixShell(File(dir, "ws")), null, null)
            var caught: CancellationException? = null
            try {
                runner.runStreaming(
                    OnDeviceAgentRunner.AgentRunParams(
                        "run_imm",
                        "sess_imm",
                        "Run shell",
                        permissionPolicy = "strict",
                        enableApprovals = true,
                    ),
                    OnDeviceAgentRunner.AgentRunControl(
                        awaitApproval = { _, _, _, _, _, _, _ ->
                            throw CancellationException("Aborted before first tool executed.")
                        },
                    ),
                ) { _, _ -> }
            } catch (e: CancellationException) {
                caught = e
            }
            assertNotNull("Expected CancellationException before first tool executed", caught)

            val persisted = store.getSession("sess_imm")
            assertNotNull(persisted)
            val toolMsgs = persisted!!.messages.filter { SessionStoreSupport.isToolRole(it.role) }
            assertEquals(2, toolMsgs.size)
            for ((expectedId, expectedName) in listOf("tc_first_1" to "exec_shell", "tc_second_2" to "tool_search")) {
                val msg = toolMsgs.single { it.toolCallId == expectedId }
                assertTrue(msg.isError)
                assertEquals("${expectedId}_res", msg.entryId)
                assertEquals(expectedName, msg.toolName)
                val payload = json.parseToJsonElement(msg.content).jsonObject
                assertEquals(false, payload["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("RUN_ABORTED", payload["code"]?.jsonPrimitive?.contentOrNull)
                assertEquals(true, payload["aborted"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("Aborted before first tool executed.", payload["error"]?.jsonPrimitive?.contentOrNull)
            }

            val projected = ArrayList<JsonObject>()
            SessionStoreSupport.projectEntries(persisted, projected)
            val projectedStatuses = projected
                .filter { it["kind"]?.jsonPrimitive?.contentOrNull == "tool_call" }
                .associate { it["toolCallId"]?.jsonPrimitive?.contentOrNull to it["toolStatus"]?.jsonPrimitive?.contentOrNull }
            assertEquals("failed", projectedStatuses["tc_first_1"])
            assertEquals("failed", projectedStatuses["tc_second_2"])
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun appendAbortedToolResultsIsIdempotentAndHandlesEmptyQueue() {
        val empty = mutableListOf<StoredSessionMessage>()
        assertEquals(0, OnDeviceToolPersistenceSupport.appendAbortedToolResults(empty, "Run aborted."))
        assertTrue(empty.isEmpty())

        val queue = mutableListOf(
            StoredSessionMessage(
                role = "assistant",
                content = "",
                entryId = "a1",
                toolCalls = listOf(
                    StoredToolCall("c1", "tool_search", "{}"),
                    StoredToolCall("c2", "shell", """{"command":"ls"}"""),
                ),
            ),
            StoredSessionMessage(
                role = "tool",
                content = """{"ok":true}""",
                entryId = "c1_res",
                toolCallId = "c1",
                toolName = "tool_search",
                isError = false,
            ),
        )
        assertEquals(1, OnDeviceToolPersistenceSupport.appendAbortedToolResults(queue, "Stopped by user", timestampMs = 1234L))
        assertEquals(3, queue.size)
        assertEquals(0, OnDeviceToolPersistenceSupport.appendAbortedToolResults(queue, "Stopped by user", timestampMs = 5678L))
        assertEquals(3, queue.size)
    }

    @Test
    fun legacySessionWithMissingToolResultsProjectsDanglingCallsAsFailed() {
        val record = StoredSessionRecord(
            id = "sess_legacy_dangling",
            title = "Legacy dangling",
            messages = listOf(
                StoredSessionMessage(role = "user", content = "Do 3 things", entryId = "u1"),
                StoredSessionMessage(
                    role = "assistant",
                    content = "Working",
                    entryId = "a1",
                    toolCalls = listOf(
                        StoredToolCall("tc_ok", "tool_search", "{}"),
                        StoredToolCall("tc_err", "shell", "{}"),
                        StoredToolCall("tc_missing", "read", "{}"),
                    ),
                ),
                StoredSessionMessage(role = "tool", content = """{"ok":true}""", entryId = "tc_ok_res", toolCallId = "tc_ok", toolName = "tool_search", isError = false),
                StoredSessionMessage(role = "tool", content = """{"ok":false}""", entryId = "tc_err_res", toolCallId = "tc_err", toolName = "shell", isError = true),
            ),
        )
        val projected = ArrayList<JsonObject>()
        SessionStoreSupport.projectEntries(record, projected)
        val statusByCallId = projected
            .filter { it["kind"]?.jsonPrimitive?.contentOrNull == "tool_call" }
            .associate { it["toolCallId"]?.jsonPrimitive?.contentOrNull to it["toolStatus"]?.jsonPrimitive?.contentOrNull }
        assertEquals("completed", statusByCallId["tc_ok"])
        assertEquals("failed", statusByCallId["tc_err"])
        assertEquals("failed", statusByCallId["tc_missing"])
    }
}
