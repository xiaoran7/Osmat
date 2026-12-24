package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SessionDiskStore
import kotlinx.coroutines.runBlocking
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
