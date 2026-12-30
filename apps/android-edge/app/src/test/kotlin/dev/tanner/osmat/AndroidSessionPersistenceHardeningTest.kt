package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SessionDiskStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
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
 * Regression suite for Android session persistence hardening:
 * 1. Cross-restart collision-free fallback `runId` values (no `run-1` overwrite).
 * 2. Duplicate `POST /v1/sessions` returns `409 SESSION_ALREADY_EXISTS` and preserves transcripts.
 * 3. Concurrent `POST /v1/sessions` without explicit ID produces unique IDs with zero overwrites.
 * 4. Commit-before-clear `pendingPersist` retries transient flush failures and surfaces
 *    persistent final flush failures as `run_error` (`SESSION_PERSIST_FAILED`) with `ok: false`.
 *
 * Author: Tanner
 */
class AndroidSessionPersistenceHardeningTest {

    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun sequentialRunsAcrossLoopbackRestartsUseUniqueRunIdsAndPreservePriorTurns() {
        val tempRoot = Files.createTempDirectory("osmat-restart-runs-").toFile()
        val storageDir = File(tempRoot, "store")
        val key = SecureConfigStore.generateJvmTestKey()
        val callCount = AtomicInteger(0)
        val upstream = startFakeChatUpstream {
            val n = callCount.incrementAndGet()
            val reply = if (n == 1) "first-reply" else "second-reply"
            chatSseTextReply(reply)
        }
        try {
            val upUrl = "http://127.0.0.1:${upstream.address.port}"

            val runId1 = LoopbackControlServer(
                requestedPort = 0,
                configStore = SecureConfigStore(key, storageDir = storageDir),
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws1")),
            ).use { server ->
                val port = server.start()
                val (code, body) = rawHttp(
                    port,
                    "POST",
                    "/v1/runs/stream",
                    """{"sessionId":"s-restart","prompt":"hello-1","apiBaseUrl":"$upUrl","modelId":"test/m1","wireProtocol":"chat_completions","disableApprovals":true}""",
                )
                assertEquals(200, code)
                val events = parseSseEvents(body)
                val done = events.lastOrNull { it.first == "run_done" }
                assertNotNull("Expected run_done on turn 1, got: $body", done)
                val doneObj = json.parseToJsonElement(done!!.second).jsonObject
                assertEquals(true, doneObj["ok"]?.jsonPrimitive?.booleanOrNull)
                doneObj["runId"]!!.jsonPrimitive.content
            }

            val runId2 = LoopbackControlServer(
                requestedPort = 0,
                configStore = SecureConfigStore(key, storageDir = storageDir),
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws2")),
            ).use { server ->
                val port = server.start()
                val (code, body) = rawHttp(
                    port,
                    "POST",
                    "/v1/runs/stream",
                    """{"sessionId":"s-restart","prompt":"hello-2","apiBaseUrl":"$upUrl","modelId":"test/m1","wireProtocol":"chat_completions","disableApprovals":true}""",
                )
                assertEquals(200, code)
                val events = parseSseEvents(body)
                val done = events.lastOrNull { it.first == "run_done" }
                assertNotNull("Expected run_done on turn 2, got: $body", done)
                val doneObj = json.parseToJsonElement(done!!.second).jsonObject
                assertEquals(true, doneObj["ok"]?.jsonPrimitive?.booleanOrNull)
                doneObj["runId"]!!.jsonPrimitive.content
            }

            assertNotEquals("Fallback runId must not collide across loopback restarts", runId1, runId2)
            assertTrue("Unexpected runId1 format: $runId1", runId1.matches(Regex("^run-\\d+-[0-9a-f]{8}$")))
            assertTrue("Unexpected runId2 format: $runId2", runId2.matches(Regex("^run-\\d+-[0-9a-f]{8}$")))

            val persisted = SecureConfigStore(key, storageDir = storageDir).getSession("s-restart")
            assertNotNull(persisted)
            val msgs = persisted!!.messages
            assertEquals(4, msgs.size)
            assertEquals(listOf("user", "assistant", "user", "assistant"), msgs.map { it.role })
            assertEquals(listOf("hello-1", "first-reply", "hello-2", "second-reply"), msgs.map { it.content })
            assertEquals(4, msgs.map { it.entryId }.toSet().size)
        } finally {
            upstream.stop(0)
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun duplicatePostSessionsReturns409AndPreservesStoredTranscript() {
        val tempRoot = Files.createTempDirectory("osmat-dup-session-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        try {
            LoopbackControlServer(
                requestedPort = 0,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
            ).use { server ->
                val port = server.start()

                val (createCode, createBody) = rawHttp(port, "POST", "/v1/sessions", """{"id":"sess-dup","title":"Original"}""")
                assertEquals(200, createCode)
                assertEquals(true, json.parseToJsonElement(createBody).jsonObject["ok"]?.jsonPrimitive?.booleanOrNull)

                store.appendSessionTurn("sess-dup", "test/m1", "keep-user", "keep-assistant")

                for (payload in listOf("""{"id":"sess-dup","title":"Overwrite1"}""", """{"sessionId":"sess-dup","title":"Overwrite2"}""")) {
                    val (dupCode, dupBody) = rawHttp(port, "POST", "/v1/sessions", payload)
                    assertEquals(409, dupCode)
                    val obj = json.parseToJsonElement(dupBody).jsonObject
                    assertEquals(false, obj["ok"]?.jsonPrimitive?.booleanOrNull)
                    assertEquals("SESSION_ALREADY_EXISTS", obj["code"]?.jsonPrimitive?.content)
                    assertEquals("SESSION_ALREADY_EXISTS", obj["error"]?.jsonPrimitive?.content)
                    assertEquals("""Session "sess-dup" already exists.""", obj["message"]?.jsonPrimitive?.content)
                }

                val preserved = store.getSession("sess-dup")
                assertNotNull(preserved)
                assertEquals("Original", preserved!!.title)
                assertEquals(2, preserved.messages.size)
                assertEquals(listOf("keep-user", "keep-assistant"), preserved.messages.map { it.content })
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun concurrentPostSessionsWithoutIdGenerateUniqueIdsWithoutOverwrites() {
        val tempRoot = Files.createTempDirectory("osmat-concurrent-sess-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        val workerCount = 12
        val pool = Executors.newFixedThreadPool(workerCount)
        try {
            LoopbackControlServer(
                requestedPort = 0,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
            ).use { server ->
                val port = server.start()
                val ready = CountDownLatch(workerCount)
                val go = CountDownLatch(1)

                val futures = (1..workerCount).map { idx ->
                    pool.submit(Callable {
                        ready.countDown()
                        assertTrue(go.await(5, TimeUnit.SECONDS))
                        val (code, body) = rawHttp(port, "POST", "/v1/sessions", """{"title":"Concurrent-$idx"}""")
                        assertEquals(200, code)
                        val obj = json.parseToJsonElement(body).jsonObject
                        assertEquals(true, obj["ok"]?.jsonPrimitive?.booleanOrNull)
                        obj["session"]!!.jsonObject["id"]!!.jsonPrimitive.content
                    })
                }
                assertTrue(ready.await(5, TimeUnit.SECONDS))
                go.countDown()

                val createdIds = futures.map { it.get(15, TimeUnit.SECONDS) }
                assertEquals(workerCount, createdIds.toSet().size)
                createdIds.forEach { id ->
                    assertTrue("Unexpected default session ID format: $id", id.matches(Regex("^sess-\\d+-[0-9a-f]{8}$")))
                }
                val storedIds = store.listSessions().map { it.id }.toSet()
                assertTrue(storedIds.containsAll(createdIds))
            }
        } finally {
            pool.shutdownNow()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun transientPersistFailureRetainsPendingMessagesAndRetriesOnLaterFlush() {
        val tempRoot = Files.createTempDirectory("osmat-transient-flush-").toFile()
        val storageDir = File(tempRoot, "store").apply { mkdirs() }
        val sessionsDir = File(storageDir, SessionDiskStore.SESSIONS_DIR_NAME).apply { mkdirs() }
        val blockingTmpDir = File(sessionsDir, "${SessionDiskStore.sessionFileName("s-transient")}.tmp").apply { mkdirs() }
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = storageDir)
        val turnCalls = AtomicInteger(0)
        val upstream = startFakeChatUpstream {
            val n = turnCalls.incrementAndGet()
            if (n == 1) {
                chatSseToolCallReply(
                    callId = "call_todo_1",
                    toolName = "todo_write",
                    argsJson = """{"todos":[{"id":"t1","title":"Verify retry","status":"completed"}]}""",
                )
            } else {
                // Clear the transient I/O block before turn 2's final flush
                blockingTmpDir.deleteRecursively()
                chatSseTextReply("recovered-after-transient-io-error")
            }
        }
        try {
            val runner = OnDeviceAgentRunner(
                context = null,
                wireClient = PhoneDirectWireClient(),
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                shizukuExecutor = null,
                nowPlayingController = null,
            )
            val events = mutableListOf<Pair<String, String>>()
            val summary = runBlocking {
                runner.runStreaming(
                    params = OnDeviceAgentRunner.AgentRunParams(
                        runId = "run-transient-1",
                        sessionId = "s-transient",
                        prompt = "test transient flush",
                        apiBaseUrl = "http://127.0.0.1:${upstream.address.port}",
                        modelId = "test/m1",
                        wireProtocol = "chat_completions",
                        enableApprovals = false,
                    ),
                ) { ev, data -> events.add(ev to data) }
            }

            assertTrue("Expected run to succeed after transient flush recovery: ${summary.errorMessage}", summary.ok)
            assertTrue(events.any { it.first == "run_done" })
            assertFalse(events.any { it.first == "run_error" })

            val saved = store.getSession("s-transient")
            assertNotNull(saved)
            val entryIds = saved!!.messages.map { it.entryId }
            assertTrue("User message from turn 1 must be retained and persisted: $entryIds", "run-transient-1_user" in entryIds)
            assertTrue("Tool result from turn 1 must be retained and persisted: $entryIds", "call_todo_1_res" in entryIds)
            assertTrue("Final assistant reply from turn 2 must be persisted: $entryIds", "run-transient-1_assistant" in entryIds)
            assertEquals("recovered-after-transient-io-error", saved.messages.last().content)
        } finally {
            upstream.stop(0)
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun persistentPersistFailureEmitsSessionPersistFailedAndReturnsNotOk() {
        val tempRoot = Files.createTempDirectory("osmat-persistent-flush-").toFile()
        val storageDir = File(tempRoot, "store").apply { mkdirs() }
        // Keep per-session .tmp as a directory so every writeSession fails with an IOException
        val sessionsDir = File(storageDir, SessionDiskStore.SESSIONS_DIR_NAME).apply { mkdirs() }
        File(sessionsDir, "${SessionDiskStore.sessionFileName("s-persist-fail")}.tmp").mkdirs()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = storageDir)
        val upstream = startFakeChatUpstream { chatSseTextReply("cannot-persist-this") }
        try {
            val runner = OnDeviceAgentRunner(
                context = null,
                wireClient = PhoneDirectWireClient(),
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                shizukuExecutor = null,
                nowPlayingController = null,
            )
            val events = mutableListOf<Pair<String, String>>()
            val summary = runBlocking {
                runner.runStreaming(
                    params = OnDeviceAgentRunner.AgentRunParams(
                        runId = "run-persist-fail",
                        sessionId = "s-persist-fail",
                        prompt = "hello fail",
                        apiBaseUrl = "http://127.0.0.1:${upstream.address.port}",
                        modelId = "test/m1",
                        wireProtocol = "chat_completions",
                        enableApprovals = false,
                    ),
                ) { ev, data -> events.add(ev to data) }
            }

            assertFalse("Summary must report ok=false when final persist fails", summary.ok)
            assertFalse("Error message should be populated", summary.errorMessage.isNullOrBlank())
            assertFalse("Must not emit run_done when final persist fails", events.any { it.first == "run_done" })

            val errEvent = events.lastOrNull { it.first == "run_error" }
            assertNotNull("Expected run_error event on persist failure", errEvent)
            val errObj = json.parseToJsonElement(errEvent!!.second).jsonObject
            assertEquals(false, errObj["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("SESSION_PERSIST_FAILED", errObj["code"]?.jsonPrimitive?.content)
        } finally {
            upstream.stop(0)
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun legacyFileUnlinkFailurePopulatesSessionsSnapshotAndRetriesIdempotentlyAcrossRestarts() {
        val tempRoot = Files.createTempDirectory("osmat-legacy-unlink-").toFile()
        val storageDir = File(tempRoot, "store").apply { mkdirs() }
        val key = SecureConfigStore.generateJvmTestKey()
        val failLegacyDelete = AtomicBoolean(true)
        val diskStoreFactory: (File, Json) -> SessionDiskStore = { dir, j ->
            SessionDiskStore(
                storageDir = dir,
                json = j,
                deleteFile = { file ->
                    if (failLegacyDelete.get() && file.name == SessionDiskStore.LEGACY_SESSIONS_FILE) {
                        false
                    } else {
                        Files.deleteIfExists(file.toPath())
                    }
                },
            )
        }
        try {
            val legacyKept = SecureConfigStore.StoredSessionRecord(
                id = "legacy_kept",
                title = "Legacy Kept",
                modelId = "test/m1",
                createdAt = 1_000L,
                updatedAt = 4_000L,
                messages = listOf(
                    SecureConfigStore.StoredSessionMessage(
                        role = "user",
                        content = "from-legacy",
                        timestampMs = 4_000L,
                        entryId = "e_legacy",
                    ),
                ),
            )
            val legacyEvicted = SecureConfigStore.StoredSessionRecord(
                id = "legacy_evicted",
                title = "Legacy Evicted",
                modelId = "test/m1",
                createdAt = 1_000L,
                updatedAt = 9_000L,
                messages = listOf(
                    SecureConfigStore.StoredSessionMessage(
                        role = "user",
                        content = "must-not-resurrect",
                        timestampMs = 9_000L,
                        entryId = "e_evicted",
                    ),
                ),
            )
            val legacyFile = File(storageDir, SessionDiskStore.LEGACY_SESSIONS_FILE)
            val legacyTmp = File(storageDir, "${SessionDiskStore.LEGACY_SESSIONS_FILE}.tmp")
            val pendingFile = File(storageDir, SessionDiskStore.PENDING_EVICTIONS_FILE)
            legacyFile.writeText(json.encodeToString(listOf(legacyKept, legacyEvicted)), StandardCharsets.UTF_8)
            legacyTmp.writeText("{stale-tmp", StandardCharsets.UTF_8)
            pendingFile.writeText(json.encodeToString(listOf(legacyEvicted.id)), StandardCharsets.UTF_8)

            // Startup 1: sessions.json unlink fails, sessions.json.tmp succeeds independently
            val store1 = SecureConfigStore(key, LinkedHashMap(), storageDir, sessionDiskStoreFactory = diskStoreFactory)
            assertEquals(listOf("legacy_kept"), store1.listSessions().map { it.id })
            assertTrue("legacyFile should stay on disk after failed unlink", legacyFile.isFile)
            assertFalse("legacyTmp should be cleaned up independently when its unlink succeeds", legacyTmp.exists())
            assertTrue("pendingEvictionsFile must remain while legacyFile exists", pendingFile.isFile)

            // SessionsSnapshot is populated: subsequent writes and deletes work without retrying failed loadAll
            store1.appendSessionTurn("legacy_kept", "test/m1", "new-user", "new-assistant")
            store1.appendSessionTurn("temp_other", "test/m1", "temp-u", "temp-a")
            assertTrue(store1.deleteSession("temp_other"))
            assertTrue("pendingEvictionsFile must stay intact during reconcile while legacyFile exists", pendingFile.isFile)

            // Startup 2 (unlink still failing): idempotent, preserves newer per-session updatedAt and skips pendingEvictionIds
            val store2 = SecureConfigStore(key, LinkedHashMap(), storageDir, sessionDiskStoreFactory = diskStoreFactory)
            val loaded2 = store2.listSessions()
            assertEquals(listOf("legacy_kept"), loaded2.map { it.id })
            assertEquals(listOf("from-legacy", "new-user", "new-assistant"), loaded2.single().messages.map { it.content })
            assertTrue(legacyFile.isFile)
            assertTrue(pendingFile.isFile)

            // Startup 3 (unlink recovers): legacyFile and pendingEvictionsFile are both cleaned up
            failLegacyDelete.set(false)
            val store3 = SecureConfigStore(key, LinkedHashMap(), storageDir, sessionDiskStoreFactory = diskStoreFactory)
            val loaded3 = store3.listSessions()
            assertEquals(listOf("legacy_kept"), loaded3.map { it.id })
            assertEquals(listOf("from-legacy", "new-user", "new-assistant"), loaded3.single().messages.map { it.content })
            assertFalse("legacyFile should be deleted once unlink recovers", legacyFile.exists())
            assertFalse("pendingEvictionsFile should be cleared once legacyFile is gone", pendingFile.exists())
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun legacyTmpUnlinkFailureDoesNotAbortMigrationAndRecoversOnSubsequentLoad() {
        val tempRoot = Files.createTempDirectory("osmat-legacy-tmp-unlink-").toFile()
        val storageDir = File(tempRoot, "store").apply { mkdirs() }
        val key = SecureConfigStore.generateJvmTestKey()
        val failTmpDelete = AtomicBoolean(true)
        val tmpName = "${SessionDiskStore.LEGACY_SESSIONS_FILE}.tmp"
        val diskStoreFactory: (File, Json) -> SessionDiskStore = { dir, j ->
            SessionDiskStore(
                storageDir = dir,
                json = j,
                deleteFile = { file ->
                    if (failTmpDelete.get() && file.name == tmpName) {
                        false
                    } else {
                        Files.deleteIfExists(file.toPath())
                    }
                },
            )
        }
        try {
            val legacySession = SecureConfigStore.StoredSessionRecord(
                id = "legacy_tmp_case",
                title = "Tmp Case",
                modelId = "test/m1",
                createdAt = 1_000L,
                updatedAt = 2_000L,
                messages = listOf(
                    SecureConfigStore.StoredSessionMessage(
                        role = "user",
                        content = "hello",
                        timestampMs = 2_000L,
                        entryId = "e_tmp",
                    ),
                ),
            )
            val legacyFile = File(storageDir, SessionDiskStore.LEGACY_SESSIONS_FILE)
            val legacyTmp = File(storageDir, tmpName)
            legacyFile.writeText(json.encodeToString(listOf(legacySession)), StandardCharsets.UTF_8)
            legacyTmp.writeText("{stale-tmp", StandardCharsets.UTF_8)

            val store1 = SecureConfigStore(key, LinkedHashMap(), storageDir, sessionDiskStoreFactory = diskStoreFactory)
            assertEquals(listOf("legacy_tmp_case"), store1.listSessions().map { it.id })
            assertFalse("legacyFile should be deleted even when legacyTmp unlink fails", legacyFile.exists())
            assertTrue("legacyTmp remains on disk until unlink succeeds", legacyTmp.isFile)

            failTmpDelete.set(false)
            val store2 = SecureConfigStore(key, LinkedHashMap(), storageDir, sessionDiskStoreFactory = diskStoreFactory)
            assertEquals(listOf("legacy_tmp_case"), store2.listSessions().map { it.id })
            assertFalse("legacyTmp should be cleaned up on subsequent load once unlink succeeds", legacyTmp.exists())
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun reconcilePendingEvictionsRetriesLegacyCleanupOnceUnlinkRecovers() {
        val tempRoot = Files.createTempDirectory("osmat-legacy-reconcile-").toFile()
        val storageDir = File(tempRoot, "store").apply { mkdirs() }
        val key = SecureConfigStore.generateJvmTestKey()
        val failLegacyDelete = AtomicBoolean(true)
        val diskStoreFactory: (File, Json) -> SessionDiskStore = { dir, j ->
            SessionDiskStore(
                storageDir = dir,
                json = j,
                deleteFile = { file ->
                    if (failLegacyDelete.get() && file.name == SessionDiskStore.LEGACY_SESSIONS_FILE) {
                        false
                    } else {
                        Files.deleteIfExists(file.toPath())
                    }
                },
            )
        }
        try {
            val legacySession = SecureConfigStore.StoredSessionRecord(
                id = "legacy_rec",
                title = "Rec",
                modelId = "test/m1",
                createdAt = 1_000L,
                updatedAt = 2_000L,
                messages = emptyList(),
            )
            val legacyFile = File(storageDir, SessionDiskStore.LEGACY_SESSIONS_FILE)
            val pendingFile = File(storageDir, SessionDiskStore.PENDING_EVICTIONS_FILE)
            legacyFile.writeText(json.encodeToString(listOf(legacySession)), StandardCharsets.UTF_8)
            pendingFile.writeText(json.encodeToString(listOf("evicted_rec")), StandardCharsets.UTF_8)

            val store = SecureConfigStore(key, LinkedHashMap(), storageDir, sessionDiskStoreFactory = diskStoreFactory)
            assertEquals(listOf("legacy_rec"), store.listSessions().map { it.id })
            assertTrue(legacyFile.isFile)
            assertTrue(pendingFile.isFile)

            failLegacyDelete.set(false)
            store.appendSessionTurn("ephemeral", "test/m1", "u", "a")
            assertTrue(store.deleteSession("ephemeral"))
            assertFalse("reconcilePendingEvictions should retry and remove legacyFile", legacyFile.exists())
            assertFalse("pendingEvictionsFile should be cleared once legacyFile is removed", pendingFile.exists())
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    private fun startFakeChatUpstream(sseProvider: () -> String): HttpServer {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/v1/chat/completions") { ex ->
            ex.requestBody.readBytes()
            val payload = sseProvider().toByteArray(StandardCharsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "text/event-stream; charset=utf-8")
            ex.sendResponseHeaders(200, payload.size.toLong())
            ex.responseBody.use { it.write(payload) }
        }
        server.start()
        return server
    }

    private fun chatSseTextReply(text: String): String =
        "data: {\"choices\":[{\"delta\":{\"content\":\"$text\"},\"finish_reason\":null}]}\n\n" +
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n" +
            "data: [DONE]\n\n"

    private fun chatSseToolCallReply(callId: String, toolName: String, argsJson: String): String {
        val escapedArgs = argsJson.replace("\\", "\\\\").replace("\"", "\\\"")
        return "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"$callId\",\"type\":\"function\",\"function\":{\"name\":\"$toolName\",\"arguments\":\"$escapedArgs\"}}]},\"finish_reason\":null}]}\n\n" +
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"tool_calls\"}]}\n\n" +
            "data: [DONE]\n\n"
    }

    private fun parseSseEvents(body: String): List<Pair<String, String>> {
        val out = mutableListOf<Pair<String, String>>()
        var curEvent = "message"
        val curData = StringBuilder()
        for (rawLine in body.lines()) {
            val line = rawLine.trimEnd('\r')
            when {
                line.isEmpty() -> {
                    if (curData.isNotEmpty()) {
                        out.add(curEvent to curData.toString().trimEnd('\n'))
                        curEvent = "message"
                        curData.setLength(0)
                    }
                }
                line.startsWith("event:") -> curEvent = line.removePrefix("event:").trim()
                line.startsWith("data:") -> curData.append(line.removePrefix("data:").trim()).append('\n')
            }
        }
        if (curData.isNotEmpty()) {
            out.add(curEvent to curData.toString().trimEnd('\n'))
        }
        return out
    }

    private fun rawHttp(port: Int, method: String, path: String, body: String? = null): Pair<Int, String> {
        val bodyBytes = body?.toByteArray(StandardCharsets.UTF_8) ?: ByteArray(0)
        val req = buildString {
            append("$method $path HTTP/1.1\r\nHost: 127.0.0.1:$port\r\n")
            if (body != null) {
                append("Content-Type: application/json; charset=utf-8\r\nContent-Length: ${bodyBytes.size}\r\n")
            }
            append("Connection: close\r\n\r\n")
        }
        Socket(InetAddress.getByName("127.0.0.1"), port).use { sock ->
            sock.soTimeout = 15_000
            val out = sock.getOutputStream()
            out.write(req.toByteArray(StandardCharsets.UTF_8))
            if (bodyBytes.isNotEmpty()) out.write(bodyBytes)
            out.flush()
            val rawResp = sock.getInputStream().readBytes().toString(StandardCharsets.UTF_8)
            val code = rawResp.lineSequence().firstOrNull()?.split(' ')?.getOrNull(1)?.toIntOrNull() ?: 0
            return code to rawResp.substringAfter("\r\n\r\n", "")
        }
    }
}
