package dev.tanner.osmat

import dev.tanner.osmat.keepalive.AndroidRunRegistry
import dev.tanner.osmat.keepalive.LoopbackHttpCodec
import dev.tanner.osmat.keepalive.LoopbackSessionAndRunRoutes
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/**
 * Regression suite for Android fenced persist handling and abort-before-truncate route ordering:
 * 1. Mid-run and final `SessionAppendResult.Fenced` flushes throw `CancellationException`,
 *    stop further model turns, and prevent `run_done` (`ok: true`).
 * 2. Manual `/compact` fenced persist throws `CancellationException` and prevents `run_done`.
 * 3. `AndroidRunRegistry` maps fenced persist cancellation to `run_error` with code `RUN_ABORTED`.
 * 4. Late `finally` fenced flush (`abortOnFenced = false`) drops stale buffered messages without
 *    masking an earlier cancellation reason.
 * 5. `POST /v1/sessions/:id/truncate` validates via read-only `canTruncateSession` (returning 404
 *    without aborting healthy runs) and calls `abortSessionRunAndAwait` before mutating session
 *    history or bumping the session epoch.
 *
 * Author: Tanner
 */
class AndroidFencedPersistAndTruncateOrderTest {

    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun midRunFencedPersistThrowsCancellationStopsNextTurnAndBlocksRunDone() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-mid-fence-").toFile()
        val storageDir = File(tempRoot, "store")
        val key = SecureConfigStore.generateJvmTestKey()
        val store = SecureConfigStore(key, storageDir = storageDir)
        store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:9", defaultModel = "test/m1")
        store.appendStructuredMessages(
            sessionId = "s-mid-fence",
            modelId = "test/m1",
            newMessages = listOf(
                SecureConfigStore.StoredSessionMessage("user", "u1", 1_000L, entryId = "u1"),
                SecureConfigStore.StoredSessionMessage("assistant", "a1", 1_001L, entryId = "a1"),
            ),
            titleHint = "Mid Fence Session",
        )
        val posix = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws"))
        val turnCalls = AtomicInteger(0)
        val wire = object : PhoneDirectWireClient() {
            override fun streamAgentTurn(
                request: AgentWireRequest,
                onThinkingDelta: (String) -> Unit,
                onTextDelta: (String) -> Unit,
            ): AgentWireOutcome {
                val n = turnCalls.incrementAndGet()
                return if (n == 1) {
                    val args = buildJsonObject { put("query", "shell") }
                    AgentWireOutcome(
                        ok = true,
                        statusCode = 200,
                        protocol = request.protocol,
                        text = "calling tool",
                        toolCalls = listOf(
                            AgentToolCall(
                                id = "call_mid_1",
                                name = "tool_search",
                                arguments = args,
                                argumentsJson = args.toString(),
                            ),
                        ),
                    )
                } else {
                    AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "should-not-run")
                }
            }
        }
        val runner = OnDeviceAgentRunner(null, wire, store, posix, null, null)
        val events = Collections.synchronizedList(ArrayList<Pair<String, String>>())
        try {
            try {
                runner.runStreaming(
                    OnDeviceAgentRunner.AgentRunParams(
                        runId = "run-mid-fence",
                        sessionId = "s-mid-fence",
                        prompt = "run turn 1 then get fenced",
                        enableApprovals = false,
                    ),
                ) { event, data ->
                    events.add(event to data)
                    if (event == "tool_end") {
                        // Mutate session right before the end-of-turn flushPersistedMessages().
                        assertNotNull(store.truncateSession(sessionId = "s-mid-fence", beforeEntryId = "a1"))
                    }
                }
                fail("Expected CancellationException when mid-run flush is fenced")
            } catch (e: CancellationException) {
                assertEquals("Session mutated during run.", e.message)
            }

            assertEquals("Second model turn must not execute after mid-run fence", 1, turnCalls.get())
            assertFalse("run_done must not be emitted on fenced persist", events.any { it.first == "run_done" })

            val saved = store.getSession("s-mid-fence")
            assertNotNull(saved)
            assertEquals(listOf("u1"), saved!!.messages.map { it.entryId })
            val reloaded = SecureConfigStore(key, storageDir = storageDir).getSession("s-mid-fence")
            assertNotNull(reloaded)
            assertEquals(listOf("u1"), reloaded!!.messages.map { it.entryId })
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun finalFlushFencedPersistThrowsCancellationAndPreventsRunDone() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-final-fence-").toFile()
        val storageDir = File(tempRoot, "store")
        val key = SecureConfigStore.generateJvmTestKey()
        val store = SecureConfigStore(key, storageDir = storageDir)
        store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:9", defaultModel = "test/m1")
        store.appendStructuredMessages(
            sessionId = "s-final-fence",
            modelId = "test/m1",
            newMessages = listOf(
                SecureConfigStore.StoredSessionMessage("user", "u1", 1_000L, entryId = "u1"),
                SecureConfigStore.StoredSessionMessage("assistant", "a1", 1_001L, entryId = "a1"),
            ),
            titleHint = "Final Fence Session",
        )
        val posix = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws"))
        val wire = object : PhoneDirectWireClient() {
            override fun streamAgentTurn(
                request: AgentWireRequest,
                onThinkingDelta: (String) -> Unit,
                onTextDelta: (String) -> Unit,
            ): AgentWireOutcome {
                // Concurrent truncation invalidates epoch before final flushPersistedMessages().
                assertNotNull(store.truncateSession(sessionId = "s-final-fence", beforeEntryId = "a1"))
                return AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "stale-final-reply")
            }
        }
        val runner = OnDeviceAgentRunner(null, wire, store, posix, null, null)
        val events = Collections.synchronizedList(ArrayList<Pair<String, String>>())
        try {
            try {
                runner.runStreaming(
                    OnDeviceAgentRunner.AgentRunParams(
                        runId = "run-final-fence",
                        sessionId = "s-final-fence",
                        prompt = "stale-user-prompt",
                        enableApprovals = false,
                    ),
                ) { event, data ->
                    events.add(event to data)
                }
                fail("Expected CancellationException when final flush is fenced")
            } catch (e: CancellationException) {
                assertEquals("Session mutated during run.", e.message)
            }

            assertFalse("run_done must not be emitted after fenced final flush", events.any { it.first == "run_done" })
            val saved = store.getSession("s-final-fence")
            assertNotNull(saved)
            assertEquals(listOf("u1"), saved!!.messages.map { it.entryId })
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun manualCompactFencedPersistThrowsCancellationAndPreventsRunDone() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-compact-fence-").toFile()
        val storageDir = File(tempRoot, "store")
        val key = SecureConfigStore.generateJvmTestKey()
        val store = SecureConfigStore(key, storageDir = storageDir)
        store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:9", defaultModel = "test/m1")
        store.appendStructuredMessages(
            sessionId = "s-compact-fence",
            modelId = "test/m1",
            newMessages = listOf(
                SecureConfigStore.StoredSessionMessage("user", "turn 1 user ".repeat(20), 1_000L, entryId = "u1"),
                SecureConfigStore.StoredSessionMessage("assistant", "turn 1 assistant ".repeat(20), 1_001L, entryId = "a1"),
                SecureConfigStore.StoredSessionMessage("user", "turn 2 user ".repeat(20), 1_002L, entryId = "u2"),
                SecureConfigStore.StoredSessionMessage("assistant", "turn 2 assistant ".repeat(20), 1_003L, entryId = "a2"),
                SecureConfigStore.StoredSessionMessage("user", "turn 3 user ".repeat(20), 1_004L, entryId = "u3"),
                SecureConfigStore.StoredSessionMessage("assistant", "turn 3 assistant ".repeat(20), 1_005L, entryId = "a3"),
                SecureConfigStore.StoredSessionMessage("user", "turn 4 user ".repeat(20), 1_006L, entryId = "u4"),
                SecureConfigStore.StoredSessionMessage("assistant", "turn 4 assistant ".repeat(20), 1_007L, entryId = "a4"),
            ),
            titleHint = "Compact Fence Session",
        )
        val posix = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws"))
        val wire = PhoneDirectWireClient()
        val runner = OnDeviceAgentRunner(null, wire, store, posix, null, null)
        val events = Collections.synchronizedList(ArrayList<Pair<String, String>>())
        val compactionSeen = AtomicBoolean(false)
        try {
            try {
                runner.runStreaming(
                    OnDeviceAgentRunner.AgentRunParams(
                        runId = "run-compact-fence",
                        sessionId = "s-compact-fence",
                        prompt = "/compact keep summary",
                        keepRecentTurns = 1,
                        enableApprovals = false,
                    ),
                ) { event, data ->
                    events.add(event to data)
                    if (event == "compaction_done") {
                        compactionSeen.set(true)
                        // Mutate session right before manual /compact flushPersistedMessages().
                        assertNotNull(store.truncateSession(sessionId = "s-compact-fence", beforeEntryId = "u2"))
                    }
                }
                fail("Expected CancellationException when manual /compact flush is fenced")
            } catch (e: CancellationException) {
                assertEquals("Session mutated during run.", e.message)
            }

            assertTrue("Expected manual compaction_done event before flush", compactionSeen.get())
            assertFalse("run_done must not be emitted on fenced manual /compact", events.any { it.first == "run_done" })
            val saved = store.getSession("s-compact-fence")
            assertNotNull(saved)
            assertEquals(listOf("u1", "a1"), saved!!.messages.map { it.entryId })
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun androidRunRegistryEmitsRunAbortedInsteadOfRunDoneOnFencedPersist() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-registry-fence-").toFile()
        val storageDir = File(tempRoot, "store")
        val key = SecureConfigStore.generateJvmTestKey()
        val store = SecureConfigStore(key, storageDir = storageDir)
        store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:9", defaultModel = "test/m1")
        store.appendStructuredMessages(
            sessionId = "s-reg-fence",
            modelId = "test/m1",
            newMessages = listOf(
                SecureConfigStore.StoredSessionMessage("user", "u1", 1_000L, entryId = "u1"),
            ),
            titleHint = "Registry Fence Session",
        )
        val posix = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws"))
        val wire = object : PhoneDirectWireClient() {
            override fun streamAgentTurn(
                request: AgentWireRequest,
                onThinkingDelta: (String) -> Unit,
                onTextDelta: (String) -> Unit,
            ): AgentWireOutcome {
                assertTrue(store.deleteSession("s-reg-fence"))
                return AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "stale-reply")
            }
        }
        val runner = OnDeviceAgentRunner(null, wire, store, posix, null, null)
        val registry = AndroidRunRegistry()
        try {
            val runId = registry.startDetachedRun("run-reg-fence", "s-reg-fence") { handle ->
                val control = OnDeviceAgentRunner.AgentRunControl(isCancelled = { handle.isCancelled() })
                runner.runStreaming(
                    OnDeviceAgentRunner.AgentRunParams(
                        runId = "run-reg-fence",
                        sessionId = "s-reg-fence",
                        prompt = "fenced prompt",
                        enableApprovals = false,
                    ),
                    control,
                ) { event, data -> handle.publishEvent(event, data) }
            }
            waitUntil(3_000L) { registry.listActiveRuns("s-reg-fence").isEmpty() }

            val sub = registry.subscribe(runId, 0L) {}
            sub.unsubscribe()
            assertTrue("Expected finished run events in replay", sub.found && sub.finished)
            assertFalse("run_done must not be emitted for fenced run", sub.replay.any { it.event == "run_done" })

            val runError = sub.replay.lastOrNull { it.event == "run_error" }
            assertNotNull("Expected run_error event for fenced run", runError)
            val errObj = json.parseToJsonElement(runError!!.dataJson).jsonObject
            assertEquals(false, errObj["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("RUN_ABORTED", errObj["code"]?.jsonPrimitive?.content)
            assertEquals("Session mutated during run.", errObj["message"]?.jsonPrimitive?.content)

            assertNull("Deleted session must not be resurrected in memory", store.getSession("s-reg-fence"))
            assertNull(
                "Deleted session must not be resurrected on disk",
                SecureConfigStore(key, storageDir = storageDir).getSession("s-reg-fence"),
            )
        } finally {
            registry.close()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun lateFinallyFencedFlushPreservesEarlierCancellationReason() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-finally-fence-").toFile()
        val storageDir = File(tempRoot, "store")
        val key = SecureConfigStore.generateJvmTestKey()
        val store = SecureConfigStore(key, storageDir = storageDir)
        store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:9", defaultModel = "test/m1")
        store.appendStructuredMessages(
            sessionId = "s-finally-fence",
            modelId = "test/m1",
            newMessages = listOf(
                SecureConfigStore.StoredSessionMessage("user", "u1", 1_000L, entryId = "u1"),
            ),
            titleHint = "Finally Fence Session",
        )
        val posix = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws"))
        val cancelled = AtomicBoolean(false)
        val wire = object : PhoneDirectWireClient() {
            override fun streamAgentTurn(
                request: AgentWireRequest,
                onThinkingDelta: (String) -> Unit,
                onTextDelta: (String) -> Unit,
            ): AgentWireOutcome {
                cancelled.set(true)
                assertTrue(store.deleteSession("s-finally-fence"))
                return AgentWireOutcome(ok = false, statusCode = 0, protocol = request.protocol, errorMessage = "aborted")
            }
        }
        val runner = OnDeviceAgentRunner(null, wire, store, posix, null, null)
        try {
            try {
                runner.runStreaming(
                    OnDeviceAgentRunner.AgentRunParams(
                        runId = "run-finally-fence",
                        sessionId = "s-finally-fence",
                        prompt = "cancelled then deleted",
                        enableApprovals = false,
                    ),
                    OnDeviceAgentRunner.AgentRunControl(isCancelled = { cancelled.get() }),
                ) { _, _ -> }
                fail("Expected CancellationException from user abort")
            } catch (e: CancellationException) {
                assertEquals(
                    "finally fenced flush must not mask the earlier cancellation reason",
                    "Run aborted by user.",
                    e.message,
                )
            }
            assertNull("Late finally flush must not resurrect deleted session", store.getSession("s-finally-fence"))
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun canTruncateSessionValidatesReadOnlyWithoutBumpingEpoch() {
        val tempRoot = Files.createTempDirectory("osmat-can-trunc-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        try {
            store.appendStructuredMessages(
                sessionId = "s-can-trunc",
                modelId = "test/m1",
                newMessages = listOf(
                    SecureConfigStore.StoredSessionMessage("user", "u1", 1_000L, entryId = "u1"),
                    SecureConfigStore.StoredSessionMessage("assistant", "a1", 1_001L, entryId = "a1"),
                    SecureConfigStore.StoredSessionMessage("user", "u2", 1_002L, entryId = "u2"),
                    SecureConfigStore.StoredSessionMessage("assistant", "a2", 1_003L, entryId = "a2"),
                ),
                titleHint = "Can Truncate Session",
            )
            val epochBefore = store.getSessionEpoch("s-can-trunc")

            assertFalse(store.canTruncateSession("s-missing", beforeEntryId = "u1"))
            assertFalse(store.canTruncateSession("s-can-trunc", beforeEntryId = "missing-id"))
            assertFalse(store.canTruncateSession("s-can-trunc", afterEntryId = "missing-id"))
            assertTrue(store.canTruncateSession("s-can-trunc", beforeEntryId = "u2"))
            assertTrue(store.canTruncateSession("s-can-trunc", afterEntryId = "a1"))
            assertTrue(store.canTruncateSession("s-can-trunc", keepCount = 2))

            assertEquals("canTruncateSession must not bump session epoch", epochBefore, store.getSessionEpoch("s-can-trunc"))
            assertEquals(listOf("u1", "a1", "u2", "a2"), store.getSession("s-can-trunc")!!.messages.map { it.entryId })
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun truncateRouteAbortsActiveRunBeforeMutatingSessionHistoryAndEpoch() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-trunc-order-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        store.appendStructuredMessages(
            sessionId = "s-trunc-order",
            modelId = "test/m1",
            newMessages = listOf(
                SecureConfigStore.StoredSessionMessage("user", "u1", 1_000L, entryId = "u1"),
                SecureConfigStore.StoredSessionMessage("assistant", "a1", 1_001L, entryId = "a1"),
                SecureConfigStore.StoredSessionMessage("user", "u2", 1_002L, entryId = "u2"),
                SecureConfigStore.StoredSessionMessage("assistant", "a2", 1_003L, entryId = "a2"),
            ),
            titleHint = "Truncate Order Session",
        )
        val initialEpoch = store.getSessionEpoch("s-trunc-order")
        val posix = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws"))
        val runner = OnDeviceAgentRunner(null, PhoneDirectWireClient(), store, posix, null, null)
        val registry = AndroidRunRegistry()
        val routes = LoopbackSessionAndRunRoutes(
            json = json,
            configStore = store,
            agentRunner = runner,
            runRegistry = registry,
            onRunWakeAcquire = null,
            onRunWakeRelease = null,
        )

        val runEntered = CountDownLatch(1)
        val epochSeenDuringAbort = AtomicLong(-1L)
        val entryIdsSeenDuringAbort = AtomicReference<List<String>>(emptyList())
        try {
            registry.startDetachedRun("run-trunc-order", "s-trunc-order") { handle ->
                runEntered.countDown()
                try {
                    while (!handle.isCancelled()) {
                        delay(5L)
                    }
                } finally {
                    // While this job is still unwinding, abortSessionRunAndAwait is waiting for us.
                    // Session epoch and messages must NOT be mutated yet.
                    epochSeenDuringAbort.set(store.getSessionEpoch("s-trunc-order"))
                    entryIdsSeenDuringAbort.set(store.getSession("s-trunc-order")?.messages?.mapNotNull { it.entryId }.orEmpty())
                }
            }
            assertTrue("Expected active run to start", runEntered.await(5, TimeUnit.SECONDS))

            // 1. Stale/invalid truncate must return 404 without aborting the active run.
            val staleOut = ByteArrayOutputStream()
            val staleHandled = routes.tryHandle(
                sock = Socket(),
                req = LoopbackHttpCodec.ParsedHttpRequest(
                    method = "POST",
                    path = "/v1/sessions/s-trunc-order/truncate",
                    query = emptyMap(),
                    rawHeaders = emptyMap(),
                    body = """{"beforeEntryId":"missing-entry"}""",
                ),
                safeHeaders = emptyMap(),
                output = staleOut,
                loopbackHost = "127.0.0.1",
                boundPort = 4391,
            )
            assertTrue(staleHandled)
            val staleRaw = staleOut.toString(StandardCharsets.UTF_8)
            assertTrue("Expected HTTP 404 for stale truncate, got: $staleRaw", staleRaw.startsWith("HTTP/1.1 404 "))
            assertEquals("Stale truncate must leave active run running", 1, registry.listActiveRuns("s-trunc-order").size)

            // 2. Valid truncate must abort & await the active run BEFORE truncating session history/epoch.
            val validOut = ByteArrayOutputStream()
            val validHandled = routes.tryHandle(
                sock = Socket(),
                req = LoopbackHttpCodec.ParsedHttpRequest(
                    method = "POST",
                    path = "/v1/sessions/s-trunc-order/truncate",
                    query = emptyMap(),
                    rawHeaders = emptyMap(),
                    body = """{"beforeEntryId":"u2"}""",
                ),
                safeHeaders = emptyMap(),
                output = validOut,
                loopbackHost = "127.0.0.1",
                boundPort = 4391,
            )
            assertTrue(validHandled)
            val validRaw = validOut.toString(StandardCharsets.UTF_8)
            assertTrue("Expected HTTP 200 for valid truncate, got: $validRaw", validRaw.startsWith("HTTP/1.1 200 "))

            assertEquals(
                "Active run must be aborted before session epoch is bumped",
                initialEpoch,
                epochSeenDuringAbort.get(),
            )
            assertEquals(
                "Active run must be aborted before session history is truncated",
                listOf("u1", "a1", "u2", "a2"),
                entryIdsSeenDuringAbort.get(),
            )
            assertEquals("Session epoch must be bumped after truncation commits", initialEpoch + 1L, store.getSessionEpoch("s-trunc-order"))
            assertEquals(listOf("u1", "a1"), store.getSession("s-trunc-order")!!.messages.map { it.entryId })
        } finally {
            registry.close()
            tempRoot.deleteRecursively()
        }
    }

    private suspend fun waitUntil(timeoutMs: Long, predicate: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (predicate()) return
            delay(25L)
        }
    }
}
