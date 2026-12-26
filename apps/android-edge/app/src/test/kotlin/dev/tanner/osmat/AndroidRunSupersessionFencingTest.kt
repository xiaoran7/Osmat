package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.keepalive.AndroidRunRegistry
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SessionTruncateResult
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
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
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.Callable
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Regression suite for advancing per-session epoch atomically on run supersession:
 * 1. Slow-cancelling superseded run unwinding past the 1500 ms priorJobs join timeout cannot
 *    flush stale messages or outdated todos in memory or on disk.
 * 2. Superseded run reaching `truncateSessionWithEpoch` after a replacement run starts is fenced
 *    without truncating or bumping the epoch while the replacement run finishes with `run_done`.
 * 3. External `DELETE /v1/sessions/:id` or `truncateSession` arriving while a replacement run
 *    waits on `priorJobs` still fences the replacement run before any mutation.
 * 4. Non-superseding run start and standalone `POST /v1/runs/:id/abort` leave the epoch unchanged
 *    and still flush buffered turns cleanly.
 *
 * Author: Tanner
 */
class AndroidRunSupersessionFencingTest {

    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun slowCancellingSupersededRunPastJoinTimeoutCannotWriteStaleMessagesOrTodos() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-supersede-slow-").toFile()
        val storageDir = File(tempRoot, "store")
        val key = SecureConfigStore.generateJvmTestKey()
        val store = SecureConfigStore(key, storageDir = storageDir)
        store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:9", defaultModel = "test/m1")
        val posix = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws"))

        val sessionId = "s-supersede-slow"
        val run1HoldingStaleState = CountDownLatch(1)
        val allowRun1Unwind = CountDownLatch(1)
        val run2Completed = CountDownLatch(1)
        val run2Events = CopyOnWriteArrayList<String>()
        val run2Turn = AtomicInteger(0)

        val wire = object : PhoneDirectWireClient() {
            override fun streamAgentTurn(
                request: AgentWireRequest,
                onThinkingDelta: (String) -> Unit,
                onTextDelta: (String) -> Unit,
            ): AgentWireOutcome {
                val lastUser = request.messages.filterIsInstance<AgentMessage.User>().lastOrNull()?.content.orEmpty()
                if (lastUser.contains("stale-prompt-1")) {
                    val staleArgs = buildJsonObject {
                        put(
                            "todos",
                            buildJsonArray {
                                add(
                                    buildJsonObject {
                                        put("id", "stale-1")
                                        put("title", "stale-todo-from-run-1")
                                        put("status", "in_progress")
                                    },
                                )
                            },
                        )
                    }
                    return AgentWireOutcome(
                        ok = true,
                        statusCode = 200,
                        protocol = request.protocol,
                        text = "stale-assistant-turn-1",
                        toolCalls = listOf(AgentToolCall("tc-stale-todo", "todo_write", staleArgs.toString(), staleArgs)),
                    )
                }
                return if (run2Turn.incrementAndGet() == 1) {
                    val freshArgs = buildJsonObject {
                        put(
                            "todos",
                            buildJsonArray {
                                add(
                                    buildJsonObject {
                                        put("id", "fresh-2")
                                        put("title", "fresh-todo-from-run-2")
                                        put("status", "completed")
                                    },
                                )
                            },
                        )
                    }
                    AgentWireOutcome(
                        ok = true,
                        statusCode = 200,
                        protocol = request.protocol,
                        text = "",
                        toolCalls = listOf(AgentToolCall("tc-fresh-todo", "todo_write", freshArgs.toString(), freshArgs)),
                    )
                } else {
                    AgentWireOutcome(
                        ok = true,
                        statusCode = 200,
                        protocol = request.protocol,
                        text = "fresh-reply-2",
                    )
                }
            }
        }

        val runner = OnDeviceAgentRunner(null, wire, store, posix, null, null)
        val registry = AndroidRunRegistry()
        try {
            val epochResolver: (Boolean) -> Long = { superseded ->
                if (superseded) store.bumpSessionEpoch(sessionId) else store.getSessionEpoch(sessionId)
            }
            registry.startDetachedRun("run-slow-1", sessionId, resolveSessionEpoch = epochResolver) { handle ->
                val control = OnDeviceAgentRunner.AgentRunControl(isCancelled = { handle.isCancelled() })
                runner.runStreaming(
                    OnDeviceAgentRunner.AgentRunParams(
                        runId = "run-slow-1",
                        sessionId = sessionId,
                        prompt = "stale-prompt-1",
                        enableApprovals = false,
                        initialSessionEpoch = handle.sessionEpoch,
                    ),
                    control,
                ) { event, data ->
                    handle.publishEvent(event, data)
                    if (event == "tool_end") {
                        run1HoldingStaleState.countDown()
                        // Hold run 1 past the 1500 ms priorJobs join timeout until run 2 finishes.
                        allowRun1Unwind.await(10, TimeUnit.SECONDS)
                    }
                }
            }

            assertTrue("Expected run 1 to hold buffered stale messages and todos", run1HoldingStaleState.await(5, TimeUnit.SECONDS))
            assertEquals("Non-superseding run must not bump epoch", 0L, store.getSessionEpoch(sessionId))

            registry.startDetachedRun("run-fresh-2", sessionId, resolveSessionEpoch = epochResolver) { handle ->
                val control = OnDeviceAgentRunner.AgentRunControl(isCancelled = { handle.isCancelled() })
                runner.runStreaming(
                    OnDeviceAgentRunner.AgentRunParams(
                        runId = "run-fresh-2",
                        sessionId = sessionId,
                        prompt = "fresh-prompt-2",
                        enableApprovals = false,
                        initialSessionEpoch = handle.sessionEpoch,
                    ),
                    control,
                ) { event, data ->
                    run2Events.add(event)
                    handle.publishEvent(event, data)
                    if (event == "run_done") run2Completed.countDown()
                }
            }

            assertEquals("Superseding an active run must advance epoch atomically", 1L, store.getSessionEpoch(sessionId))
            assertTrue("Replacement run must start after 1500 ms join bound and finish with run_done", run2Completed.await(6, TimeUnit.SECONDS))
            assertTrue("Expected run_done in replacement run events: $run2Events", "run_done" in run2Events)

            // Now let the slow-cancelling superseded run unwind into finally { flushPersistedMessages(abortOnFenced = false) }.
            allowRun1Unwind.countDown()
            waitUntil(4_000L) { registry.listActiveRuns(sessionId).isEmpty() }

            val inMemory = store.getSession(sessionId)
            assertNotNull("Replacement run session must exist in memory", inMemory)
            assertFalse(
                "Stale prompt from superseded run must not appear in memory: ${inMemory!!.messages.map { it.content }}",
                inMemory.messages.any { it.content.contains("stale-prompt-1") || it.content.contains("stale-assistant-turn-1") },
            )
            assertTrue(
                "Replacement prompt and reply must persist in memory",
                inMemory.messages.any { it.content == "fresh-prompt-2" } && inMemory.messages.any { it.content == "fresh-reply-2" },
            )
            assertEquals(listOf("fresh-todo-from-run-2"), inMemory.todos.map { it.title })

            val onDisk = SecureConfigStore(key, storageDir = storageDir).getSession(sessionId)
            assertNotNull("Replacement run session must exist on disk", onDisk)
            assertFalse(
                "Stale prompt from superseded run must not appear on disk: ${onDisk!!.messages.map { it.content }}",
                onDisk.messages.any { it.content.contains("stale-prompt-1") || it.content.contains("stale-assistant-turn-1") },
            )
            assertTrue(
                "Replacement prompt and reply must persist on disk",
                onDisk.messages.any { it.content == "fresh-prompt-2" } && onDisk.messages.any { it.content == "fresh-reply-2" },
            )
            assertEquals(listOf("fresh-todo-from-run-2"), onDisk.todos.map { it.title })
        } finally {
            allowRun1Unwind.countDown()
            registry.close()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun supersededRunLateTruncateSessionWithEpochIsFencedWhileReplacementCompletes() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-supersede-trunc-").toFile()
        val storageDir = File(tempRoot, "store")
        val key = SecureConfigStore.generateJvmTestKey()
        val store = SecureConfigStore(key, storageDir = storageDir)
        store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:9", defaultModel = "test/m1")
        val sessionId = "s-supersede-trunc"
        store.appendStructuredMessages(
            sessionId = sessionId,
            modelId = "test/m1",
            newMessages = listOf(
                SecureConfigStore.StoredSessionMessage("user", "seed-u1", 1_000L, entryId = "u1"),
                SecureConfigStore.StoredSessionMessage("assistant", "seed-a1", 1_001L, entryId = "a1"),
                SecureConfigStore.StoredSessionMessage("user", "seed-u2", 1_002L, entryId = "u2"),
                SecureConfigStore.StoredSessionMessage("assistant", "seed-a2", 1_003L, entryId = "a2"),
            ),
            titleHint = "Supersede Truncate Test",
        )
        val posix = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws"))

        val run1PausedInRunStart = CountDownLatch(1)
        val allowRun1Resume = CountDownLatch(1)
        val run2WireEntered = CountDownLatch(1)
        val allowRun2Finish = CountDownLatch(1)
        val run2Done = CountDownLatch(1)
        val run2Events = CopyOnWriteArrayList<String>()

        val wire = object : PhoneDirectWireClient() {
            override fun streamAgentTurn(
                request: AgentWireRequest,
                onThinkingDelta: (String) -> Unit,
                onTextDelta: (String) -> Unit,
            ): AgentWireOutcome {
                run2WireEntered.countDown()
                allowRun2Finish.await(5, TimeUnit.SECONDS)
                return AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "replacement-reply")
            }
        }

        val runner = OnDeviceAgentRunner(null, wire, store, posix, null, null)
        val registry = AndroidRunRegistry()
        try {
            val epochResolver: (Boolean) -> Long = { superseded ->
                if (superseded) store.bumpSessionEpoch(sessionId) else store.getSessionEpoch(sessionId)
            }
            var run1Epoch = -1L
            registry.startDetachedRun("run-trunc-1", sessionId, resolveSessionEpoch = epochResolver) { handle ->
                run1Epoch = handle.sessionEpoch ?: -1L
                val control = OnDeviceAgentRunner.AgentRunControl(isCancelled = { handle.isCancelled() })
                runner.runStreaming(
                    OnDeviceAgentRunner.AgentRunParams(
                        runId = "run-trunc-1",
                        sessionId = sessionId,
                        prompt = "superseded-trunc-prompt",
                        truncateBeforeEntryId = "u2",
                        enableApprovals = false,
                        initialSessionEpoch = handle.sessionEpoch,
                    ),
                    control,
                ) { event, data ->
                    handle.publishEvent(event, data)
                    if (event == "run_start") {
                        run1PausedInRunStart.countDown()
                        allowRun1Resume.await(10, TimeUnit.SECONDS)
                    }
                }
            }

            assertTrue(run1PausedInRunStart.await(5, TimeUnit.SECONDS))
            assertEquals(0L, run1Epoch)

            registry.startDetachedRun("run-trunc-2", sessionId, resolveSessionEpoch = epochResolver) { handle ->
                val control = OnDeviceAgentRunner.AgentRunControl(isCancelled = { handle.isCancelled() })
                runner.runStreaming(
                    OnDeviceAgentRunner.AgentRunParams(
                        runId = "run-trunc-2",
                        sessionId = sessionId,
                        prompt = "replacement-prompt",
                        enableApprovals = false,
                        initialSessionEpoch = handle.sessionEpoch,
                    ),
                    control,
                ) { event, data ->
                    run2Events.add(event)
                    handle.publishEvent(event, data)
                    if (event == "run_done") run2Done.countDown()
                }
            }

            assertEquals(1L, store.getSessionEpoch(sessionId))
            assertTrue("Expected replacement run to enter wire turn after 1500 ms join timeout", run2WireEntered.await(6, TimeUnit.SECONDS))

            // Simulate superseded run hitting truncateSessionWithEpoch with its stale epoch after replacement started.
            val lateTruncate = store.truncateSessionWithEpoch(
                sessionId = sessionId,
                beforeEntryId = "u2",
                expectedEpoch = run1Epoch,
            )
            assertTrue("Superseded truncateSessionWithEpoch must be fenced, got $lateTruncate", lateTruncate is SessionTruncateResult.Fenced)
            assertEquals("Fenced truncate must not bump session epoch", 1L, store.getSessionEpoch(sessionId))

            allowRun1Resume.countDown()
            allowRun2Finish.countDown()
            assertTrue("Replacement run must complete with run_done", run2Done.await(5, TimeUnit.SECONDS))
            waitUntil(4_000L) { registry.listActiveRuns(sessionId).isEmpty() }

            assertTrue("Expected run_done for replacement run: $run2Events", "run_done" in run2Events)
            assertFalse("Replacement run must not emit run_error: $run2Events", "run_error" in run2Events)
            val saved = store.getSession(sessionId)
            assertNotNull(saved)
            assertEquals(
                listOf("seed-u1", "seed-a1", "seed-u2", "seed-a2", "replacement-prompt", "replacement-reply"),
                saved!!.messages.map { it.content },
            )
        } finally {
            allowRun1Resume.countDown()
            allowRun2Finish.countDown()
            registry.close()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun externalDeleteWhileReplacementWaitsOnPriorJobsFencesReplacementViaHttp() {
        val tempRoot = Files.createTempDirectory("osmat-supersede-del-http-").toFile()
        val storageDir = File(tempRoot, "store")
        val key = SecureConfigStore.generateJvmTestKey()
        val store = SecureConfigStore(key, storageDir = storageDir)
        val sessionId = "s-sup-del-http"
        store.appendStructuredMessages(
            sessionId = sessionId,
            modelId = "test/m1",
            newMessages = listOf(
                SecureConfigStore.StoredSessionMessage("user", "seed-u1", 1_000L, entryId = "seed_u1"),
                SecureConfigStore.StoredSessionMessage("assistant", "seed-a1", 1_001L, entryId = "seed_a1"),
            ),
            titleHint = "Delete While Waiting",
        )

        val run1Entered = CountDownLatch(1)
        val allowRun1StreamClose = CountDownLatch(1)
        val upstream = startControlledUpstream(run1Entered, allowRun1StreamClose)
        val exec = Executors.newFixedThreadPool(3)
        try {
            val upUrl = "http://127.0.0.1:${upstream.address.port}"
            LoopbackControlServer(
                requestedPort = 0,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
            ).use { server ->
                val port = server.start()
                val run1Future = exec.submit(Callable {
                    rawHttp(
                        port,
                        "POST",
                        "/v1/runs/stream",
                        """{"runId":"run-http-1","sessionId":"$sessionId","prompt":"first-prompt","apiBaseUrl":"$upUrl","modelId":"test/m1","wireProtocol":"chat_completions","disableApprovals":true}""",
                    )
                })
                assertTrue(run1Entered.await(5, TimeUnit.SECONDS))

                val run2Future = exec.submit(Callable {
                    rawHttp(
                        port,
                        "POST",
                        "/v1/runs/stream",
                        """{"runId":"run-http-2","sessionId":"$sessionId","prompt":"second-prompt","apiBaseUrl":"$upUrl","modelId":"test/m1","wireProtocol":"chat_completions","disableApprovals":true}""",
                    )
                })
                // Wait until run-http-2 is registered and superseded run-http-1 (epoch bumped to 1).
                waitUntilBlocking(3_000L) { store.getSessionEpoch(sessionId) >= 1L }

                val (delCode, delBody) = rawHttp(port, "DELETE", "/v1/sessions/$sessionId")
                assertEquals(200, delCode)
                assertEquals(true, json.parseToJsonElement(delBody).jsonObject["deleted"]?.jsonPrimitive?.booleanOrNull)

                allowRun1StreamClose.countDown()
                run1Future.get(6, TimeUnit.SECONDS)
                run2Future.get(6, TimeUnit.SECONDS)

                assertNull("Deleted session must not be resurrected in memory", store.getSession(sessionId))
                assertNull(
                    "Deleted session must not be resurrected on disk",
                    SecureConfigStore(key, storageDir = storageDir).getSession(sessionId),
                )
            }
        } finally {
            allowRun1StreamClose.countDown()
            upstream.stop(0)
            exec.shutdownNow()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun externalTruncateWhileReplacementWaitsOnPriorJobsFencesReplacementBeforeWrite() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-supersede-ext-trunc-").toFile()
        val storageDir = File(tempRoot, "store")
        val key = SecureConfigStore.generateJvmTestKey()
        val store = SecureConfigStore(key, storageDir = storageDir)
        store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:9", defaultModel = "test/m1")
        val sessionId = "s-sup-ext-trunc"
        store.appendStructuredMessages(
            sessionId = sessionId,
            modelId = "test/m1",
            newMessages = listOf(
                SecureConfigStore.StoredSessionMessage("user", "u1-keep", 1_000L, entryId = "u1"),
                SecureConfigStore.StoredSessionMessage("assistant", "a1-keep", 1_001L, entryId = "a1"),
                SecureConfigStore.StoredSessionMessage("user", "u2-drop", 1_002L, entryId = "u2"),
                SecureConfigStore.StoredSessionMessage("assistant", "a2-drop", 1_003L, entryId = "a2"),
            ),
            titleHint = "External Truncate During Prior Join",
        )
        val posix = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws"))

        val run1Entered = CountDownLatch(1)
        val allowRun1Exit = CountDownLatch(1)
        val run2WireInvoked = AtomicBoolean(false)
        val wire = object : PhoneDirectWireClient() {
            override fun streamAgentTurn(
                request: AgentWireRequest,
                onThinkingDelta: (String) -> Unit,
                onTextDelta: (String) -> Unit,
            ): AgentWireOutcome {
                run2WireInvoked.set(true)
                return AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "must-not-write")
            }
        }

        val runner = OnDeviceAgentRunner(null, wire, store, posix, null, null)
        val registry = AndroidRunRegistry()
        try {
            val epochResolver: (Boolean) -> Long = { superseded ->
                if (superseded) store.bumpSessionEpoch(sessionId) else store.getSessionEpoch(sessionId)
            }
            registry.startDetachedRun("run-wait-1", sessionId, resolveSessionEpoch = epochResolver) {
                run1Entered.countDown()
                allowRun1Exit.await(5, TimeUnit.SECONDS)
            }
            assertTrue(run1Entered.await(5, TimeUnit.SECONDS))

            registry.startDetachedRun("run-wait-2", sessionId, resolveSessionEpoch = epochResolver) { handle ->
                val control = OnDeviceAgentRunner.AgentRunControl(isCancelled = { handle.isCancelled() })
                runner.runStreaming(
                    OnDeviceAgentRunner.AgentRunParams(
                        runId = "run-wait-2",
                        sessionId = sessionId,
                        prompt = "queued-replacement-prompt",
                        enableApprovals = false,
                        initialSessionEpoch = handle.sessionEpoch,
                    ),
                    control,
                ) { event, data -> handle.publishEvent(event, data) }
            }

            // Replacement run registered with epoch 1 and is currently waiting on run-wait-1's job.
            assertEquals(1L, store.getSessionEpoch(sessionId))

            // External truncate arrives during the 1500 ms priorJobs join and bumps epoch to 2.
            val truncated = store.truncateSession(sessionId, beforeEntryId = "u2")
            assertNotNull(truncated)
            assertEquals(2L, store.getSessionEpoch(sessionId))

            allowRun1Exit.countDown()
            waitUntil(4_000L) { registry.listActiveRuns(sessionId).isEmpty() }

            assertFalse("Queued replacement run must be fenced before invoking wire", run2WireInvoked.get())
            val saved = store.getSession(sessionId)
            assertNotNull(saved)
            assertEquals(listOf("u1-keep", "a1-keep"), saved!!.messages.map { it.content })
            val onDisk = SecureConfigStore(key, storageDir = storageDir).getSession(sessionId)
            assertEquals(listOf("u1-keep", "a1-keep"), onDisk!!.messages.map { it.content })
        } finally {
            allowRun1Exit.countDown()
            registry.close()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun standaloneAbortDoesNotBumpEpochAndStillFlushesBufferedTurn() {
        val tempRoot = Files.createTempDirectory("osmat-abort-epoch-").toFile()
        val storageDir = File(tempRoot, "store")
        val key = SecureConfigStore.generateJvmTestKey()
        val store = SecureConfigStore(key, storageDir = storageDir)
        val sessionId = "s-abort-epoch"
        val streamEntered = CountDownLatch(1)
        val allowStreamClose = CountDownLatch(1)
        val upstream = startControlledUpstream(streamEntered, allowStreamClose)
        val exec = Executors.newFixedThreadPool(2)
        try {
            val upUrl = "http://127.0.0.1:${upstream.address.port}"
            LoopbackControlServer(
                requestedPort = 0,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
            ).use { server ->
                val port = server.start()
                val runFuture = exec.submit(Callable {
                    rawHttp(
                        port,
                        "POST",
                        "/v1/runs/stream",
                        """{"runId":"run-solo-abort","sessionId":"$sessionId","prompt":"solo-buffered-turn","apiBaseUrl":"$upUrl","modelId":"test/m1","wireProtocol":"chat_completions","disableApprovals":true}""",
                    )
                })
                assertTrue(streamEntered.await(5, TimeUnit.SECONDS))
                assertEquals("Initial non-superseding run must keep epoch at 0", 0L, store.getSessionEpoch(sessionId))

                val (abortCode, abortBody) = rawHttp(port, "POST", "/v1/runs/run-solo-abort/abort", "{}")
                assertEquals(200, abortCode)
                assertEquals(true, json.parseToJsonElement(abortBody).jsonObject["aborted"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("Standalone abort must not bump session epoch", 0L, store.getSessionEpoch(sessionId))

                allowStreamClose.countDown()
                runFuture.get(5, TimeUnit.SECONDS)

                val saved = store.getSession(sessionId)
                assertNotNull("Standalone abort must still flush buffered user turn", saved)
                assertEquals(listOf("solo-buffered-turn"), saved!!.messages.map { it.content })
            }
        } finally {
            allowStreamClose.countDown()
            upstream.stop(0)
            exec.shutdownNow()
            tempRoot.deleteRecursively()
        }
    }

    private fun startControlledUpstream(entered: CountDownLatch, release: CountDownLatch): HttpServer {
        return HttpServer.create(InetSocketAddress(InetAddress.getByName("127.0.0.1"), 0), 0).apply {
            createContext("/") { ex ->
                ex.requestBody.readBytes()
                ex.responseHeaders.add("Content-Type", "text/event-stream; charset=utf-8")
                ex.sendResponseHeaders(200, 0)
                try {
                    ex.responseBody.write(": keepalive\n\n".toByteArray(StandardCharsets.UTF_8))
                    ex.responseBody.flush()
                    entered.countDown()
                    release.await(6, TimeUnit.SECONDS)
                } catch (_: Exception) {
                } finally {
                    runCatching { ex.responseBody.close() }
                }
            }
            executor = Executors.newCachedThreadPool()
            start()
        }
    }

    private fun rawHttp(port: Int, method: String, path: String, body: String? = null): Pair<Int, String> {
        Socket("127.0.0.1", port).use { sock ->
            sock.soTimeout = 10_000
            val out = sock.getOutputStream()
            val bodyBytes = body?.toByteArray(StandardCharsets.UTF_8) ?: ByteArray(0)
            val sb = StringBuilder()
            sb.append("$method $path HTTP/1.1\r\n")
            sb.append("Host: 127.0.0.1:$port\r\n")
            sb.append("Connection: close\r\n")
            if (body != null) {
                sb.append("Content-Type: application/json\r\n")
                sb.append("Content-Length: ${bodyBytes.size}\r\n")
            }
            sb.append("\r\n")
            out.write(sb.toString().toByteArray(StandardCharsets.UTF_8))
            if (bodyBytes.isNotEmpty()) out.write(bodyBytes)
            out.flush()

            val raw = sock.getInputStream().readBytes().toString(StandardCharsets.UTF_8)
            val split = raw.indexOf("\r\n\r\n")
            if (split < 0) return 0 to raw
            val statusLine = raw.substring(0, raw.indexOf("\r\n"))
            val code = statusLine.split(' ').getOrNull(1)?.toIntOrNull() ?: 0
            return code to raw.substring(split + 4)
        }
    }

    private suspend fun waitUntil(timeoutMs: Long, predicate: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (predicate()) return
            delay(25L)
        }
    }

    private fun waitUntilBlocking(timeoutMs: Long, predicate: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (predicate()) return
            Thread.sleep(25L)
        }
    }
}
