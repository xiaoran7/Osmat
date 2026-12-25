package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.keepalive.AndroidRunRegistry
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.BranchSessionResult
import dev.tanner.osmat.security.SecureConfigStore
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
import org.junit.Assert.assertNotEquals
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
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Regression suite for Android session mutation fencing and branch conflict handling:
 * 1. `DELETE /v1/sessions/:id` during an active run cancels the run, deletes the session,
 *    and prevents any `finally` flush from resurrecting it in memory or on disk.
 * 2. `POST /v1/sessions/:id/truncate` during an active run cancels the run, truncates history,
 *    and prevents stale runner turns from appending after truncation.
 * 3. `POST /v1/runs/:id/abort` without delete/truncate still flushes buffered turns cleanly.
 * 4. `POST /v1/sessions/:id/branch` with an existing `newSessionId` returns HTTP 409
 *    `SESSION_ALREADY_EXISTS` and preserves the existing session; omitted IDs are UUID-backed.
 * 5. Concurrent run, delete, branch, and title-patch operations preserve unique IDs,
 *    message ordering, active-branch consistency, and zero resurrections.
 *
 * Author: Tanner
 */
class AndroidSessionMutationFencingTest {

    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun deleteDuringActiveRunCancelsAndPreventsResurrectionInMemoryAndOnDisk() {
        val tempRoot = Files.createTempDirectory("osmat-fence-delete-").toFile()
        val storageDir = File(tempRoot, "store")
        val key = SecureConfigStore.generateJvmTestKey()
        val store = SecureConfigStore(key, storageDir = storageDir)
        store.appendStructuredMessages(
            sessionId = "s-del",
            modelId = "test/m1",
            newMessages = listOf(
                SecureConfigStore.StoredSessionMessage("user", "seed-user", 1_000L, entryId = "seed_u1"),
                SecureConfigStore.StoredSessionMessage("assistant", "seed-reply", 1_001L, entryId = "seed_a1"),
            ),
            titleHint = "Seed Session",
        )

        val streamEntered = CountDownLatch(1)
        val upstream = startBlockingUpstream(streamEntered)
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
                        """{"runId":"run-del-1","sessionId":"s-del","prompt":"streaming-before-delete","apiBaseUrl":"$upUrl","modelId":"test/m1","wireProtocol":"chat_completions","disableApprovals":true}""",
                    )
                })
                assertTrue("Expected upstream to receive request", streamEntered.await(5, TimeUnit.SECONDS))

                val (delCode, delBody) = rawHttp(port, "DELETE", "/v1/sessions/s-del")
                assertEquals(200, delCode)
                val delObj = json.parseToJsonElement(delBody).jsonObject
                assertEquals(true, delObj["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(true, delObj["deleted"]?.jsonPrimitive?.booleanOrNull)

                runFuture.get(5, TimeUnit.SECONDS)
                assertNull("Deleted session must not be resurrected in memory", store.getSession("s-del"))
                val reloaded = SecureConfigStore(key, storageDir = storageDir)
                assertNull("Deleted session must not be resurrected on disk", reloaded.getSession("s-del"))
            }
        } finally {
            upstream.stop(0)
            exec.shutdownNow()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun lateFinallyFlushAfterTimeoutDeleteStillFencedAndDoesNotResurrectNewSession() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-fence-late-").toFile()
        val storageDir = File(tempRoot, "store")
        val key = SecureConfigStore.generateJvmTestKey()
        val store = SecureConfigStore(key, storageDir = storageDir)
        store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:9", defaultModel = "test/m1")
        val posix = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws"))

        val turnStarted = CountDownLatch(1)
        val allowUnwind = CountDownLatch(1)
        val wire = object : PhoneDirectWireClient() {
            override fun streamAgentTurn(
                request: AgentWireRequest,
                onThinkingDelta: (String) -> Unit,
                onTextDelta: (String) -> Unit,
            ): AgentWireOutcome {
                turnStarted.countDown()
                allowUnwind.await(5, TimeUnit.SECONDS)
                return AgentWireOutcome(ok = false, statusCode = 0, protocol = request.protocol, errorMessage = "aborted")
            }
        }
        val runner = OnDeviceAgentRunner(null, wire, store, posix, null, null)
        val registry = AndroidRunRegistry()
        try {
            registry.startDetachedRun("run-late", "s-brand-new") { handle ->
                val control = OnDeviceAgentRunner.AgentRunControl(isCancelled = { handle.isCancelled() })
                runner.runStreaming(
                    OnDeviceAgentRunner.AgentRunParams("run-late", "s-brand-new", "first-prompt", enableApprovals = false),
                    control,
                ) { event, data -> handle.publishEvent(event, data) }
            }
            assertTrue(turnStarted.await(5, TimeUnit.SECONDS))
            // Short timeout simulates unwind taking longer than bounded await.
            assertTrue(registry.abortSessionRunAndAwait("s-brand-new", "Session deleted.", timeoutMs = 40L))
            assertFalse(store.deleteSession("s-brand-new"))
            // Now let the runner unwind into finally { flushPersistedMessages() }.
            allowUnwind.countDown()
            waitUntil(3_000L) { registry.listActiveRuns("s-brand-new").isEmpty() }

            assertNull("Late finally flush must not create deleted new session in memory", store.getSession("s-brand-new"))
            assertNull(
                "Late finally flush must not create deleted new session on disk",
                SecureConfigStore(key, storageDir = storageDir).getSession("s-brand-new"),
            )
        } finally {
            registry.close()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun deleteTimeoutWhileBlockedInRunStartPreventsStartupMutationAndResurrection() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-fence-runstart-").toFile()
        val storageDir = File(tempRoot, "store")
        val key = SecureConfigStore.generateJvmTestKey()
        val store = SecureConfigStore(key, storageDir = storageDir)
        store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:9", defaultModel = "test/m1")
        store.appendStructuredMessages(
            sessionId = "s-runstart-del",
            modelId = "test/m1",
            newMessages = listOf(
                SecureConfigStore.StoredSessionMessage("user", "seed-u1", 1_000L, entryId = "seed_u1"),
                SecureConfigStore.StoredSessionMessage("assistant", "seed-a1", 1_001L, entryId = "seed_a1"),
            ),
            titleHint = "RunStart Delete Target",
        )
        val posix = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws"))

        val runStartEntered = CountDownLatch(1)
        val allowRunStartReturn = CountDownLatch(1)
        val wireInvoked = AtomicBoolean(false)
        val wire = object : PhoneDirectWireClient() {
            override fun streamAgentTurn(
                request: AgentWireRequest,
                onThinkingDelta: (String) -> Unit,
                onTextDelta: (String) -> Unit,
            ): AgentWireOutcome {
                wireInvoked.set(true)
                return AgentWireOutcome(ok = false, statusCode = 0, protocol = request.protocol, errorMessage = "should-not-run")
            }
        }
        val runner = OnDeviceAgentRunner(null, wire, store, posix, null, null)
        val registry = AndroidRunRegistry()
        try {
            val initialEpoch = store.getSessionEpoch("s-runstart-del")
            registry.startDetachedRun("run-start-block", "s-runstart-del") { handle ->
                val control = OnDeviceAgentRunner.AgentRunControl(isCancelled = { handle.isCancelled() })
                runner.runStreaming(
                    OnDeviceAgentRunner.AgentRunParams(
                        runId = "run-start-block",
                        sessionId = "s-runstart-del",
                        prompt = "must-not-resurrect-after-run-start",
                        truncateBeforeEntryId = "seed_a1",
                        enableApprovals = false,
                        initialSessionEpoch = initialEpoch,
                    ),
                    control,
                ) { event, data ->
                    if (event == "run_start") {
                        runStartEntered.countDown()
                        allowRunStartReturn.await(5, TimeUnit.SECONDS)
                    }
                    handle.publishEvent(event, data)
                }
            }
            assertTrue("Expected synchronous run_start callback to be entered", runStartEntered.await(5, TimeUnit.SECONDS))
            assertTrue(registry.abortSessionRunAndAwait("s-runstart-del", "Session deleted.", timeoutMs = 40L))
            assertTrue(store.deleteSession("s-runstart-del"))
            allowRunStartReturn.countDown()
            waitUntil(3_000L) { registry.listActiveRuns("s-runstart-del").isEmpty() }

            assertFalse("Wire turn must not execute after delete during run_start", wireInvoked.get())
            assertNull("Deleted session must not be resurrected in memory", store.getSession("s-runstart-del"))
            assertNull(
                "Deleted session must not be resurrected on disk",
                SecureConfigStore(key, storageDir = storageDir).getSession("s-runstart-del"),
            )
        } finally {
            allowRunStartReturn.countDown()
            registry.close()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun truncateDuringActiveRunCancelsAndBlocksStaleRunnerAppends() {
        val tempRoot = Files.createTempDirectory("osmat-fence-trunc-").toFile()
        val storageDir = File(tempRoot, "store")
        val key = SecureConfigStore.generateJvmTestKey()
        val store = SecureConfigStore(key, storageDir = storageDir)
        store.appendStructuredMessages(
            sessionId = "s-trunc",
            modelId = "test/m1",
            newMessages = listOf(
                SecureConfigStore.StoredSessionMessage("user", "u1-keep", 1_000L, entryId = "u1"),
                SecureConfigStore.StoredSessionMessage("assistant", "a1-keep", 1_001L, entryId = "a1"),
                SecureConfigStore.StoredSessionMessage("user", "u2-drop", 1_002L, entryId = "u2"),
                SecureConfigStore.StoredSessionMessage("assistant", "a2-drop", 1_003L, entryId = "a2"),
            ),
            titleHint = "Truncate Target",
        )

        val streamEntered = CountDownLatch(1)
        val upstream = startBlockingUpstream(streamEntered)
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
                        """{"runId":"run-trunc-1","sessionId":"s-trunc","prompt":"stale-turn-3","apiBaseUrl":"$upUrl","modelId":"test/m1","wireProtocol":"chat_completions","disableApprovals":true}""",
                    )
                })
                assertTrue("Expected upstream to receive request", streamEntered.await(5, TimeUnit.SECONDS))

                val (truncCode, truncBody) = rawHttp(port, "POST", "/v1/sessions/s-trunc/truncate", """{"beforeEntryId":"u2"}""")
                assertEquals(200, truncCode)
                assertEquals(true, json.parseToJsonElement(truncBody).jsonObject["ok"]?.jsonPrimitive?.booleanOrNull)

                val (_, runBody) = runFuture.get(5, TimeUnit.SECONDS)
                assertTrue(
                    "Expected active run to be cancelled on valid truncate, got: $runBody",
                    runBody.contains("\"code\":\"RUN_ABORTED\""),
                )

                val after = store.getSession("s-trunc")
                assertNotNull(after)
                assertEquals(listOf("u1", "a1"), after!!.messages.map { it.entryId })
                assertFalse(after.messages.any { it.content == "stale-turn-3" })

                val reloaded = SecureConfigStore(key, storageDir = storageDir).getSession("s-trunc")
                assertNotNull(reloaded)
                assertEquals(listOf("u1", "a1"), reloaded!!.messages.map { it.entryId })
            }
        } finally {
            upstream.stop(0)
            exec.shutdownNow()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun staleTruncateDuringActiveRunReturns404WithoutCancellingOrMutating() {
        val tempRoot = Files.createTempDirectory("osmat-fence-stale-trunc-").toFile()
        val storageDir = File(tempRoot, "store")
        val key = SecureConfigStore.generateJvmTestKey()
        val store = SecureConfigStore(key, storageDir = storageDir)
        store.appendStructuredMessages(
            sessionId = "s-stale-trunc",
            modelId = "test/m1",
            newMessages = listOf(
                SecureConfigStore.StoredSessionMessage("user", "u1-keep", 1_000L, entryId = "u1"),
                SecureConfigStore.StoredSessionMessage("assistant", "a1-keep", 1_001L, entryId = "a1"),
                SecureConfigStore.StoredSessionMessage("user", "u2-keep", 1_002L, entryId = "u2"),
                SecureConfigStore.StoredSessionMessage("assistant", "a2-keep", 1_003L, entryId = "a2"),
            ),
            titleHint = "Stale Truncate Target",
        )

        val streamEntered = CountDownLatch(1)
        val releaseReply = CountDownLatch(1)
        val upstream = HttpServer.create(InetSocketAddress(InetAddress.getByName("127.0.0.1"), 0), 0).apply {
            createContext("/") { ex ->
                ex.requestBody.readBytes()
                ex.responseHeaders.add("Content-Type", "text/event-stream; charset=utf-8")
                ex.sendResponseHeaders(200, 0)
                try {
                    ex.responseBody.write(": keepalive\n\n".toByteArray(StandardCharsets.UTF_8))
                    ex.responseBody.flush()
                    streamEntered.countDown()
                    assertTrue("Timed out waiting to release healthy reply", releaseReply.await(5, TimeUnit.SECONDS))
                    val sse = buildChatSse("healthy-reply-after-404")
                    ex.responseBody.write(sse.toByteArray(StandardCharsets.UTF_8))
                    ex.responseBody.flush()
                } finally {
                    runCatching { ex.responseBody.close() }
                }
            }
            executor = Executors.newCachedThreadPool()
            start()
        }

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
                        """{"runId":"run-stale-1","sessionId":"s-stale-trunc","prompt":"healthy-turn-3","apiBaseUrl":"$upUrl","modelId":"test/m1","wireProtocol":"chat_completions","disableApprovals":true}""",
                    )
                })
                assertTrue("Expected upstream to receive request", streamEntered.await(5, TimeUnit.SECONDS))

                val (before404Code, before404Body) = rawHttp(
                    port,
                    "POST",
                    "/v1/sessions/s-stale-trunc/truncate",
                    """{"beforeEntryId":"stale-missing-entry"}""",
                )
                assertEquals(404, before404Code)
                assertEquals(false, json.parseToJsonElement(before404Body).jsonObject["ok"]?.jsonPrimitive?.booleanOrNull)

                val (after404Code, _) = rawHttp(
                    port,
                    "POST",
                    "/v1/sessions/s-stale-trunc/truncate",
                    """{"afterEntryId":"stale-missing-entry"}""",
                )
                assertEquals(404, after404Code)

                assertFalse("Stale truncate must not cancel the active run", runFuture.isDone)
                val mid = store.getSession("s-stale-trunc")
                assertNotNull(mid)
                assertEquals(listOf("u1", "a1", "u2", "a2"), mid!!.messages.map { it.entryId })

                releaseReply.countDown()
                val (runCode, runBody) = runFuture.get(5, TimeUnit.SECONDS)
                assertEquals(200, runCode)
                assertTrue("Healthy run must complete with reply, got: $runBody", runBody.contains("healthy-reply-after-404"))
                assertFalse("Healthy run must not report truncation abort", runBody.contains("Session truncated."))

                val after = store.getSession("s-stale-trunc")
                assertNotNull(after)
                assertEquals(
                    listOf("u1-keep", "a1-keep", "u2-keep", "a2-keep", "healthy-turn-3", "healthy-reply-after-404"),
                    after!!.messages.map { it.content },
                )
                val reloaded = SecureConfigStore(key, storageDir = storageDir).getSession("s-stale-trunc")
                assertNotNull(reloaded)
                assertEquals(
                    listOf("u1-keep", "a1-keep", "u2-keep", "a2-keep", "healthy-turn-3", "healthy-reply-after-404"),
                    reloaded!!.messages.map { it.content },
                )
            }
        } finally {
            releaseReply.countDown()
            upstream.stop(0)
            exec.shutdownNow()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun abortRunWithoutDeleteOrTruncateStillFlushesBufferedTurns() {
        val tempRoot = Files.createTempDirectory("osmat-abort-flush-").toFile()
        val storageDir = File(tempRoot, "store")
        val key = SecureConfigStore.generateJvmTestKey()
        val store = SecureConfigStore(key, storageDir = storageDir)
        val streamEntered = CountDownLatch(1)
        val upstream = startBlockingUpstream(streamEntered)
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
                        """{"runId":"run-abort-keep","sessionId":"s-abort-keep","prompt":"buffered-user-prompt","apiBaseUrl":"$upUrl","modelId":"test/m1","wireProtocol":"chat_completions","disableApprovals":true}""",
                    )
                })
                assertTrue(streamEntered.await(5, TimeUnit.SECONDS))

                val (abortCode, abortBody) = rawHttp(port, "POST", "/v1/runs/run-abort-keep/abort", "{}")
                assertEquals(200, abortCode)
                assertEquals(true, json.parseToJsonElement(abortBody).jsonObject["aborted"]?.jsonPrimitive?.booleanOrNull)

                runFuture.get(5, TimeUnit.SECONDS)

                val saved = store.getSession("s-abort-keep")
                assertNotNull("Run abort without delete/truncate must preserve buffered user turn", saved)
                assertEquals(listOf("user"), saved!!.messages.map { it.role })
                assertEquals(listOf("buffered-user-prompt"), saved.messages.map { it.content })
            }
        } finally {
            upstream.stop(0)
            exec.shutdownNow()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun branchConflictReturnsHttp409AndPreservesExistingSessionWhileOmittedIdsUseUuid() {
        val tempRoot = Files.createTempDirectory("osmat-branch-409-").toFile()
        val storageDir = File(tempRoot, "store")
        val key = SecureConfigStore.generateJvmTestKey()
        val store = SecureConfigStore(key, storageDir = storageDir)
        store.appendStructuredMessages(
            sessionId = "s-src",
            modelId = "test/m1",
            newMessages = listOf(
                SecureConfigStore.StoredSessionMessage("user", "src-u1", 1_000L, entryId = "src_u1"),
                SecureConfigStore.StoredSessionMessage("assistant", "src-a1", 1_001L, entryId = "src_a1"),
            ),
            titleHint = "Source Session",
        )
        store.appendStructuredMessages(
            sessionId = "s-existing",
            modelId = "test/m1",
            newMessages = listOf(
                SecureConfigStore.StoredSessionMessage("user", "keep-my-data", 2_000L, entryId = "ex_u1"),
            ),
            titleHint = "Important Existing Session",
        )

        try {
            LoopbackControlServer(
                requestedPort = 0,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
            ).use { server ->
                val port = server.start()

                val (code409, body409) = rawHttp(
                    port,
                    "POST",
                    "/v1/sessions/s-src/branch",
                    """{"entryId":"src_a1","newSessionId":"s-existing","newTitle":"Overwrite Attempt"}""",
                )
                assertEquals(409, code409)
                val obj409 = json.parseToJsonElement(body409).jsonObject
                assertEquals(false, obj409["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("SESSION_ALREADY_EXISTS", obj409["code"]?.jsonPrimitive?.content)
                assertEquals("SESSION_ALREADY_EXISTS", obj409["error"]?.jsonPrimitive?.content)
                assertEquals("Session \"s-existing\" already exists.", obj409["message"]?.jsonPrimitive?.content)

                val preserved = store.getSession("s-existing")
                assertNotNull(preserved)
                assertEquals("Important Existing Session", preserved!!.title)
                assertEquals(listOf("keep-my-data"), preserved.messages.map { it.content })

                // Missing source still returns 404
                val (code404, _) = rawHttp(port, "POST", "/v1/sessions/s-missing/branch", """{"entryId":"x"}""")
                assertEquals(404, code404)

                // Omitted newSessionId generates UUID-backed IDs that never collide across restarts
                val (b1Code, b1Body) = rawHttp(port, "POST", "/v1/sessions/s-src/branch", """{"entryId":"src_a1"}""")
                assertEquals(200, b1Code)
                val id1 = json.parseToJsonElement(b1Body).jsonObject["session"]!!.jsonObject["id"]!!.jsonPrimitive.content
                assertTrue("Expected UUID-backed branch id, got $id1", id1.matches(Regex("^sess-\\d+-[0-9a-f]{8}$")))

                val restarted = SecureConfigStore(key, storageDir = storageDir)
                val res2 = restarted.branchSessionWithResult("s-src", "src_a1")
                assertTrue(res2 is BranchSessionResult.Success)
                val id2 = (res2 as BranchSessionResult.Success).session.id
                assertTrue("Expected UUID-backed branch id after restart, got $id2", id2.matches(Regex("^sess-\\d+-[0-9a-f]{8}$")))
                assertNotEquals(id1, id2)
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun concurrentRunDeleteBranchAndTitlePatchMaintainConsistencyAndZeroResurrections() {
        val tempRoot = Files.createTempDirectory("osmat-concurrent-ops-").toFile()
        val storageDir = File(tempRoot, "store")
        val key = SecureConfigStore.generateJvmTestKey()
        val store = SecureConfigStore(key, storageDir = storageDir)
        store.appendStructuredMessages(
            sessionId = "s-active",
            modelId = "test/m1",
            newMessages = listOf(
                SecureConfigStore.StoredSessionMessage("user", "base-u1", 1_000L, entryId = "base_u1"),
                SecureConfigStore.StoredSessionMessage("assistant", "base-a1", 1_001L, entryId = "base_a1"),
            ),
            titleHint = "Initial Title",
        )
        store.appendStructuredMessages(
            sessionId = "s-victim",
            modelId = "test/m1",
            newMessages = listOf(
                SecureConfigStore.StoredSessionMessage("user", "victim-u1", 1_000L, entryId = "vic_u1"),
            ),
            titleHint = "Victim Session",
        )

        val victimStreamEntered = CountDownLatch(1)
        val callCounter = AtomicInteger(0)
        val upstream = HttpServer.create(InetSocketAddress(InetAddress.getByName("127.0.0.1"), 0), 0).apply {
            createContext("/") { ex ->
                val reqBody = ex.requestBody.readBytes().toString(StandardCharsets.UTF_8)
                val isVictim = reqBody.contains("victim-run-prompt")
                val headers = ex.responseHeaders
                headers.add("Content-Type", "text/event-stream; charset=utf-8")
                ex.sendResponseHeaders(200, 0)
                if (isVictim) {
                    try {
                        ex.responseBody.write(": keepalive\n\n".toByteArray(StandardCharsets.UTF_8))
                        ex.responseBody.flush()
                        victimStreamEntered.countDown()
                        Thread.sleep(1_500L)
                    } catch (_: Exception) {
                    } finally {
                        runCatching { ex.responseBody.close() }
                    }
                } else {
                    val n = callCounter.incrementAndGet()
                    Thread.sleep(80L)
                    val sse = buildChatSse("active-reply-$n")
                    ex.responseBody.use { it.write(sse.toByteArray(StandardCharsets.UTF_8)) }
                }
            }
            executor = Executors.newCachedThreadPool()
            start()
        }

        val exec = Executors.newFixedThreadPool(12)
        try {
            val upUrl = "http://127.0.0.1:${upstream.address.port}"
            LoopbackControlServer(
                requestedPort = 0,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
            ).use { server ->
                val port = server.start()
                val startGate = CountDownLatch(1)

                // Start victim run that will be deleted mid-stream
                val victimRunFuture = exec.submit(Callable {
                    rawHttp(
                        port,
                        "POST",
                        "/v1/runs/stream",
                        """{"runId":"run-victim","sessionId":"s-victim","prompt":"victim-run-prompt","apiBaseUrl":"$upUrl","modelId":"test/m1","wireProtocol":"chat_completions","disableApprovals":true}""",
                    )
                })
                assertTrue(victimStreamEntered.await(5, TimeUnit.SECONDS))

                // Concurrently: run on s-active, patch s-active title, create 4 branches (including colliding IDs), and delete s-victim
                val activeRunFuture = exec.submit(Callable {
                    startGate.await()
                    rawHttp(
                        port,
                        "POST",
                        "/v1/runs/stream",
                        """{"runId":"run-active","sessionId":"s-active","prompt":"active-u2","apiBaseUrl":"$upUrl","modelId":"test/m1","wireProtocol":"chat_completions","disableApprovals":true}""",
                    )
                })
                val titlePatchFuture = exec.submit(Callable {
                    startGate.await()
                    Thread.sleep(20L)
                    rawHttp(port, "PATCH", "/v1/sessions/s-active", """{"title":"User Renamed Title"}""")
                })
                val deleteVictimFuture = exec.submit(Callable {
                    startGate.await()
                    rawHttp(port, "DELETE", "/v1/sessions/s-victim")
                })
                val autoBranchFutures = (1..3).map { idx ->
                    exec.submit(Callable {
                        startGate.await()
                        rawHttp(port, "POST", "/v1/sessions/s-active/branch", """{"entryId":"base_a1","newTitle":"Branch $idx"}""")
                    })
                }
                val dupBranchFutures = (1..2).map {
                    exec.submit(Callable {
                        startGate.await()
                        rawHttp(port, "POST", "/v1/sessions/s-active/branch", """{"entryId":"base_a1","newSessionId":"fixed-branch"}""")
                    })
                }

                startGate.countDown()

                val (delCode, _) = deleteVictimFuture.get(5, TimeUnit.SECONDS)
                assertEquals(200, delCode)
                victimRunFuture.get(5, TimeUnit.SECONDS)
                assertEquals(200, activeRunFuture.get(5, TimeUnit.SECONDS).first)
                assertEquals(200, titlePatchFuture.get(5, TimeUnit.SECONDS).first)

                val autoIds = autoBranchFutures.map { f ->
                    val (code, body) = f.get(5, TimeUnit.SECONDS)
                    assertEquals(200, code)
                    json.parseToJsonElement(body).jsonObject["session"]!!.jsonObject["id"]!!.jsonPrimitive.content
                }
                assertEquals("Auto-generated branch IDs must all be unique", 3, autoIds.toSet().size)

                val dupCodes = dupBranchFutures.map { it.get(5, TimeUnit.SECONDS).first }.sorted()
                assertEquals("Exactly one fixed-branch succeeds and one returns 409", listOf(200, 409), dupCodes)

                // Verify zero resurrection on victim
                assertNull(store.getSession("s-victim"))
                assertNull(SecureConfigStore(key, storageDir = storageDir).getSession("s-victim"))

                // Verify active session preserved user title and exact message order (title patch didn't fence run)
                val active = store.getSession("s-active")
                assertNotNull(active)
                assertEquals("User Renamed Title", active!!.title)
                assertEquals(listOf("user", "assistant", "user", "assistant"), active.messages.map { it.role })
                assertEquals(listOf("base-u1", "base-a1", "active-u2"), active.messages.take(3).map { it.content })
                assertTrue(active.messages[3].content.startsWith("active-reply-"))

                // Verify every branch has consistent sliced history (base-u1, base-a1) without active-u2 leak
                for (bid in autoIds + "fixed-branch") {
                    val branch = store.getSession(bid)
                    assertNotNull("Expected branch $bid to exist", branch)
                    assertEquals(listOf("base_u1", "base_a1"), branch!!.messages.map { it.entryId })
                }
            }
        } finally {
            upstream.stop(0)
            exec.shutdownNow()
            tempRoot.deleteRecursively()
        }
    }

    private fun startBlockingUpstream(entered: CountDownLatch): HttpServer {
        val stopped = AtomicBoolean(false)
        return HttpServer.create(InetSocketAddress(InetAddress.getByName("127.0.0.1"), 0), 0).apply {
            createContext("/") { ex ->
                ex.requestBody.readBytes()
                ex.responseHeaders.add("Content-Type", "text/event-stream; charset=utf-8")
                ex.sendResponseHeaders(200, 0)
                try {
                    ex.responseBody.write(": keepalive\n\n".toByteArray(StandardCharsets.UTF_8))
                    ex.responseBody.flush()
                    entered.countDown()
                    var waited = 0L
                    while (!stopped.get() && waited < 5_000L) {
                        Thread.sleep(50L)
                        waited += 50L
                    }
                } catch (_: Exception) {
                } finally {
                    runCatching { ex.responseBody.close() }
                }
            }
            executor = Executors.newCachedThreadPool()
            start()
        }
    }

    private fun buildChatSse(reply: String): String {
        val chunk = buildJsonObject {
            put("id", "chatcmpl-test")
            put("object", "chat.completion.chunk")
            put("model", "test/m1")
            put(
                "choices",
                kotlinx.serialization.json.buildJsonArray {
                    add(
                        buildJsonObject {
                            put("index", 0)
                            put("delta", buildJsonObject { put("content", reply) })
                            put("finish_reason", "stop")
                        },
                    )
                },
            )
        }.toString()
        return "data: $chunk\n\ndata: [DONE]\n\n"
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
}
