package dev.tanner.osmat

import dev.tanner.osmat.keepalive.AndroidDreams
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.LoopbackHttpCodec
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SecureConfigStore.StoredSessionMessage
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.io.SyncFailedException
import java.net.HttpURLConnection
import java.net.URL
import java.nio.charset.StandardCharsets
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class AndroidDreamsTest {
    private class Wire : PhoneDirectWireClient() {
        val requests = CopyOnWriteArrayList<AgentWireRequest>()
        val started = CountDownLatch(1)
        var block: CountDownLatch? = null
        override fun streamAgentTurn(request: AgentWireRequest, onThinkingDelta: (String) -> Unit,
                                     onTextDelta: (String) -> Unit): AgentWireOutcome {
            requests.add(request)
            val dream = request.sessionId?.startsWith("dream-") == true
            if (dream) {
                started.countDown()
                block?.await(4, TimeUnit.SECONDS)
            }
            val output = if (dream) """{"summary":"设计系统","topics":[{"fact":"标题用深蓝","keys":["标题","heading"]}]}""" else "reply"
            return AgentWireOutcome(true, 200, request.protocol, text = output)
        }
    }

    private fun withStore(check: (SecureConfigStore, Wire, File) -> Unit) {
        val dir = Files.createTempDirectory("osmat-dream-").toFile()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = dir)
            store.saveGatewayConfig(apiBaseUrl = "https://example.org", apiKey = "test", defaultModel = "demo")
            store.appendStructuredMessages("sample", "demo", listOf(
                StoredSessionMessage("user", "标题用深蓝", thinking = "hidden"),
                StoredSessionMessage("assistant", "private reply"),
                StoredSessionMessage("user", "different endpoint", dreamEligible = false),
                StoredSessionMessage("user", "Bearer SensitiveExampleToken"),
            ))
            check(store, Wire(), File(dir, "workspace").apply { mkdirs() })
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun loopbackAndRunnerSharePrivateMemory() = withStore { store, wire, root ->
        val token = java.util.UUID.randomUUID().toString()
        fun server() = LoopbackControlServer(requestedPort = 0, configStore = store, wireClient = wire,
            posixShell = EmbeddedPosixShell(root), authToken = token)
        fun request(port: Int, body: String = "", path: String = "memory/dream", expected: Int = 200, auth: Boolean = true): String {
            val http = URL("http://127.0.0.1:$port/v1/$path").openConnection() as HttpURLConnection
            http.readTimeout = 5000
            if (auth) http.setRequestProperty("X-Osmat-Token", token)
            if (body.isNotBlank()) {
                http.doOutput = true
                http.setRequestProperty("Content-Type", "application/json")
                http.outputStream.use { it.write(body.toByteArray()) }
            }
            val code = http.responseCode
            val response = (if (code >= 400) http.errorStream else http.inputStream).bufferedReader().use { it.readText() }
            assertEquals(response, expected, code)
            return response
        }
        server().use {
            val port = it.start()
            request(port, auth = false, expected = 401)
            request(port, path = "memory/dream?workspacePath=foreign", expected = 403)
            assertTrue(request(port, """{"action":"run"}""").contains("设计系统"))
            val sent = wire.requests.single()
            assertTrue(sent.tools.isEmpty())
            val input = sent.messages.single().toString()
            assertTrue(input.contains("深蓝"))
            assertFalse(input.contains("private") || input.contains("hidden") || input.contains("Sensitive") || input.contains("endpoint"))
            assertTrue(request(port, """{"action":"run"}""").contains("no_new_turns"))
        }
        server().use {
            val port = it.start()
            assertTrue(request(port).contains("标题用深蓝"))
            request(port, """{"action":"edit","revision":0,"text":"stale"}""", expected = 409)
            val output = request(port, """{"sessionId":"new","prompt":"heading"}""", "runs/stream")
            assertTrue(output, output.contains("run_done"))
            assertTrue(wire.requests.last().messages.last().toString().contains("标题用深蓝"))
            assertFalse(store.getSession("new")!!.messages.first().content.contains("深蓝"))
            request(port, """{"action":"recall","revision":1,"recall":false}""")
            request(port, """{"sessionId":"off","prompt":"标题"}""", "runs/stream")
            assertFalse(wire.requests.last().messages.last().toString().contains("深蓝"))
            request(port, """{"action":"edit","revision":2,"text":""}""")
            assertTrue(request(port, """{"action":"run"}""").contains("no_new_turns"))
        }
    }

    @Test fun disablingRecallKeepsPendingIdleDream() = withStore { store, wire, root ->
        AndroidDreams(store, wire, root, { false }, { _, _ -> emptyList() }, idleMs = 100).use { dreams ->
            fun request(body: String = "") = dreams.handle(LoopbackHttpCodec.ParsedHttpRequest(
                if (body.isEmpty()) "GET" else "POST", "/v1/memory/dream", emptyMap(), emptyMap(), body,
            ))
            fun memory() = Json.parseToJsonElement(request().second).jsonObject["memory"]!!.jsonObject
            assertEquals(200, request("""{"action":"automatic","automatic":true,"revision":0}""").first)
            synchronized(dreams) {
                dreams.schedule("demo")
                assertEquals(200, request("""{"action":"recall","recall":false,"revision":1}""").first)
            }
            assertTrue(wire.started.await(3, TimeUnit.SECONDS))
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3)
            while (memory()["running"]!!.jsonPrimitive.booleanOrNull == true && System.nanoTime() < deadline) Thread.sleep(10)
            assertEquals("设计系统", memory()["text"]!!.jsonPrimitive.content)
            assertEquals("", dreams.context("heading"))
            assertEquals(1, wire.requests.size)
        }
    }

    @Test fun idleDreamCannotOverwriteAnEdit() = withStore { store, wire, root ->
        AndroidDreams(store, wire, root, { false }, { _, _ -> emptyList() }, idleMs = 30).use { dreams ->
            fun update(body: String) = dreams.handle(LoopbackHttpCodec.ParsedHttpRequest("POST", "/v1/memory/dream",
                emptyMap(), emptyMap(), body))
            wire.block = CountDownLatch(1)
            assertEquals(200, update("""{"action":"automatic","automatic":true,"revision":0}""").first)
            repeat(3) { dreams.schedule("demo") }
            assertTrue(wire.started.await(3, TimeUnit.SECONDS))
            assertEquals(409, update("""{"action":"run"}""").first)
            assertEquals(200, update("""{"action":"edit","text":"manual","revision":1}""").first)
            wire.block!!.countDown()
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3)
            while (update("""{"action":"run"}""").first == 409 && System.nanoTime() < deadline) Thread.sleep(10)
            assertTrue(dreams.context("heading").contains("manual"))
            assertEquals(1, wire.requests.size)
        }
    }

    @Test fun truncatedSummaryIsQuarantinedOnStartupAndClearedAfterValidWrite() = withStore { store, wire, root ->
        val summaryFile = File(store.storageDir, "workspace-summary.json")
        val corruptPayload = """{"automatic":true,"text":"truncated"""
        summaryFile.writeText(corruptPayload, StandardCharsets.UTF_8)

        val token = java.util.UUID.randomUUID().toString()
        val server = LoopbackControlServer(
            requestedPort = 0,
            configStore = store,
            wireClient = wire,
            posixShell = EmbeddedPosixShell(root),
            authToken = token,
        )
        server.use {
            val port = it.start()
            val backups = store.storageDir.listFiles { f ->
                f.name.startsWith("workspace-summary.json.corrupt.") && f.name.endsWith(".bak")
            }.orEmpty()
            assertEquals("Expected one quarantine backup", 1, backups.size)
            assertEquals(corruptPayload, backups.single().readText(StandardCharsets.UTF_8))
            assertFalse("Corrupt original file should be moved aside", summaryFile.exists())

            fun call(body: String = ""): Pair<Int, String> {
                val http = URL("http://127.0.0.1:$port/v1/memory/dream").openConnection() as HttpURLConnection
                http.readTimeout = 5000
                http.setRequestProperty("X-Osmat-Token", token)
                if (body.isNotBlank()) {
                    http.doOutput = true
                    http.setRequestProperty("Content-Type", "application/json")
                    http.outputStream.use { out -> out.write(body.toByteArray(StandardCharsets.UTF_8)) }
                }
                val code = http.responseCode
                val text = (if (code >= 400) http.errorStream else http.inputStream).bufferedReader().use { r -> r.readText() }
                return code to text
            }

            val (getCode, getBody) = call()
            assertEquals(200, getCode)
            val getMem = Json.parseToJsonElement(getBody).jsonObject["memory"]!!.jsonObject
            assertEquals("summary_corrupted", getMem["error"]?.jsonPrimitive?.content)
            assertEquals(0L, getMem["revision"]?.jsonPrimitive?.longOrNull)
            assertEquals("", getMem["text"]?.jsonPrimitive?.content)

            val (editCode, editBody) = call("""{"action":"edit","revision":0,"text":"recovered summary"}""")
            assertEquals(200, editCode)
            val editMem = Json.parseToJsonElement(editBody).jsonObject["memory"]!!.jsonObject
            assertNull("Valid write must clear summary_corrupted", editMem["error"])
            assertEquals(1L, editMem["revision"]?.jsonPrimitive?.longOrNull)
            assertEquals("recovered summary", editMem["text"]?.jsonPrimitive?.content)
            assertTrue(summaryFile.isFile)
        }

        AndroidDreams(store, wire, root, { false }, { _, _ -> emptyList() }).use { reloaded ->
            val (code, body) = reloaded.handle(LoopbackHttpCodec.ParsedHttpRequest("GET", "/v1/memory/dream", emptyMap(), emptyMap(), ""))
            assertEquals(200, code)
            val mem = Json.parseToJsonElement(body).jsonObject["memory"]!!.jsonObject
            assertNull(mem["error"])
            assertEquals(1L, mem["revision"]?.jsonPrimitive?.longOrNull)
            assertEquals("recovered summary", mem["text"]?.jsonPrimitive?.content)
        }
    }

    @Test fun emptySummaryAndReadOnlyQuarantineFailureKeepStartupSafe() = withStore { store, wire, root ->
        val summaryFile = File(store.storageDir, "workspace-summary.json")
        summaryFile.writeText("", StandardCharsets.UTF_8)

        AndroidDreams(store, wire, root, { false }, { _, _ -> emptyList() }).use { dreams ->
            assertFalse("Empty corrupt summary should be quarantined", summaryFile.exists())
            val backups = store.storageDir.listFiles { f ->
                f.name.startsWith("workspace-summary.json.corrupt.") && f.name.endsWith(".bak")
            }.orEmpty()
            assertEquals(1, backups.size)
            assertEquals("", backups.single().readText(StandardCharsets.UTF_8))

            val (code, body) = dreams.handle(LoopbackHttpCodec.ParsedHttpRequest("GET", "/v1/memory/dream", emptyMap(), emptyMap(), ""))
            assertEquals(200, code)
            val mem = Json.parseToJsonElement(body).jsonObject["memory"]!!.jsonObject
            assertEquals("summary_corrupted", mem["error"]?.jsonPrimitive?.content)
        }

        val roDir = Files.createTempDirectory("osmat-dream-ro-").toFile()
        try {
            val roStore = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = roDir)
            val roSummary = File(roDir, "workspace-summary.json")
            roSummary.writeText("{not-valid-json", StandardCharsets.UTF_8)
            if (roDir.setWritable(false) && !roDir.canWrite()) {
                try {
                    AndroidDreams(roStore, wire, root, { false }, { _, _ -> emptyList() }).use { dreams ->
                        assertTrue("Original corrupt file must remain intact when quarantine fails", roSummary.isFile)
                        assertEquals("{not-valid-json", roSummary.readText(StandardCharsets.UTF_8))
                        val roBackups = roDir.listFiles { f -> f.name.endsWith(".bak") }.orEmpty()
                        assertTrue("No partial backup should remain when quarantine fails", roBackups.isEmpty())

                        val (code, body) = dreams.handle(LoopbackHttpCodec.ParsedHttpRequest("GET", "/v1/memory/dream", emptyMap(), emptyMap(), ""))
                        assertEquals(200, code)
                        val mem = Json.parseToJsonElement(body).jsonObject["memory"]!!.jsonObject
                        assertEquals("summary_corrupted", mem["error"]?.jsonPrimitive?.content)
                    }
                } finally {
                    roDir.setWritable(true)
                }
            }
        } finally {
            roDir.setWritable(true)
            roDir.deleteRecursively()
        }
    }

    @Test fun validSummaryPreservesRevisionTopicsAndSources() = withStore { store, wire, root ->
        val now = System.currentTimeMillis()
        val summaryFile = File(store.storageDir, "workspace-summary.json")
        summaryFile.writeText(
            """{"automatic":true,"recall":true,"text":"persisted summary","topics":[{"fact":"标题用深蓝","keys":["标题"],"since":$now}],"sources":["sample"],"through":$now,"revision":7}""",
            StandardCharsets.UTF_8,
        )

        AndroidDreams(store, wire, root, { false }, { _, _ -> emptyList() }).use { dreams ->
            val (code, body) = dreams.handle(LoopbackHttpCodec.ParsedHttpRequest("GET", "/v1/memory/dream", emptyMap(), emptyMap(), ""))
            assertEquals(200, code)
            val mem = Json.parseToJsonElement(body).jsonObject["memory"]!!.jsonObject
            assertNull(mem["error"])
            assertEquals(true, mem["automatic"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(7L, mem["revision"]?.jsonPrimitive?.longOrNull)
            assertEquals("persisted summary", mem["text"]?.jsonPrimitive?.content)
            assertEquals(1, mem["topics"]?.jsonArray?.size)
            assertEquals("sample", mem["sources"]?.jsonArray?.single()?.jsonObject?.get("sessionId")?.jsonPrimitive?.content)
            val backups = store.storageDir.listFiles { f -> f.name.contains(".corrupt.") }.orEmpty()
            assertTrue(backups.isEmpty())
        }
    }

    @Test fun saveUsesFsyncAtomicMoveFallbackAndReturns500OnIoException() = withStore { store, wire, root ->
        val syncCalls = AtomicInteger(0)
        val failSync = AtomicBoolean(false)
        val moveCalls = AtomicInteger(0)

        AndroidDreams(
            store = store,
            wire = wire,
            workspace = root,
            busy = { false },
            headers = { _, _ -> emptyList() },
            syncFd = { fd ->
                syncCalls.incrementAndGet()
                if (failSync.get()) throw SyncFailedException("simulated disk full")
                fd.sync()
            },
            moveFile = { src, dst, opts ->
                moveCalls.incrementAndGet()
                if (StandardCopyOption.ATOMIC_MOVE in opts) {
                    throw AtomicMoveNotSupportedException(src.toString(), dst.toString(), "simulated")
                }
                Files.move(src, dst, *opts)
            },
        ).use { dreams ->
            fun post(body: String) = dreams.handle(
                LoopbackHttpCodec.ParsedHttpRequest("POST", "/v1/memory/dream", emptyMap(), emptyMap(), body),
            )

            val (okCode, okBody) = post("""{"action":"edit","revision":0,"text":"first save"}""")
            assertEquals(200, okCode)
            assertEquals(1, syncCalls.get())
            assertEquals(2, moveCalls.get())
            assertFalse(File(store.storageDir, "workspace-summary.json.tmp").exists())
            assertEquals(1L, Json.parseToJsonElement(okBody).jsonObject["memory"]!!.jsonObject["revision"]?.jsonPrimitive?.longOrNull)

            failSync.set(true)
            val (errCode, errBody) = post("""{"action":"edit","revision":1,"text":"should fail"}""")
            assertEquals(500, errCode)
            val errJson = Json.parseToJsonElement(errBody).jsonObject
            assertEquals(false, errJson["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("summary_save_failed", errJson["error"]?.jsonPrimitive?.content)
            val errMem = errJson["memory"]!!.jsonObject
            assertEquals("summary_save_failed", errMem["error"]?.jsonPrimitive?.content)
            assertEquals(1L, errMem["revision"]?.jsonPrimitive?.longOrNull)
            assertEquals("first save", errMem["text"]?.jsonPrimitive?.content)
            assertFalse(File(store.storageDir, "workspace-summary.json.tmp").exists())

            store.appendStructuredMessages(
                "sample-after-edit",
                "demo",
                listOf(StoredSessionMessage("user", "新的偏好设置", timestampMs = System.currentTimeMillis() + 5_000L)),
            )
            val (runErrCode, runErrBody) = post("""{"action":"run"}""")
            assertEquals(500, runErrCode)
            val runErrJson = Json.parseToJsonElement(runErrBody).jsonObject
            assertEquals("summary_save_failed", runErrJson["error"]?.jsonPrimitive?.content)
            assertEquals(1L, runErrJson["memory"]!!.jsonObject["revision"]?.jsonPrimitive?.longOrNull)

            failSync.set(false)
            val (recoveredCode, recoveredBody) = post("""{"action":"edit","revision":1,"text":"second save"}""")
            assertEquals(200, recoveredCode)
            val recoveredMem = Json.parseToJsonElement(recoveredBody).jsonObject["memory"]!!.jsonObject
            assertNull(recoveredMem["error"])
            assertEquals(2L, recoveredMem["revision"]?.jsonPrimitive?.longOrNull)
            assertEquals("second save", recoveredMem["text"]?.jsonPrimitive?.content)
        }
    }

    @Test fun corruptSummaryQuarantineLogOmitsSummaryContent() = withStore { store, wire, root ->
        val marker = "SYNTHETIC_SUMMARY_MARKER_7C4E91"
        val corruptPayload = """{"automatic":true,"text":"$marker","topics":[{"fact":"topic-$marker"""
        val summaryFile = File(store.storageDir, "workspace-summary.json")
        summaryFile.writeText(corruptPayload, StandardCharsets.UTF_8)

        val warnings = CopyOnWriteArrayList<String>()
        AndroidDreams(
            store = store,
            wire = wire,
            workspace = root,
            busy = { false },
            headers = { _, _ -> emptyList() },
            logWarning = { tag, msg -> warnings.add("$tag: $msg") },
        ).use { dreams ->
            assertTrue("Expected quarantine warning log", warnings.isNotEmpty())
            assertTrue(
                "Quarantine log must not leak corrupt summary content: $warnings",
                warnings.none { it.contains(marker) },
            )
            assertTrue(
                "Quarantine log should record backup name and exception category: $warnings",
                warnings.any { it.contains("workspace-summary.json.corrupt.") && it.contains("Exception") },
            )
            val backups = store.storageDir.listFiles { f ->
                f.name.startsWith("workspace-summary.json.corrupt.") && f.name.endsWith(".bak")
            }.orEmpty()
            assertEquals(1, backups.size)
            assertEquals(corruptPayload, backups.single().readText(StandardCharsets.UTF_8))

            val (code, body) = dreams.handle(LoopbackHttpCodec.ParsedHttpRequest("GET", "/v1/memory/dream", emptyMap(), emptyMap(), ""))
            assertEquals(200, code)
            assertEquals("summary_corrupted", Json.parseToJsonElement(body).jsonObject["memory"]!!.jsonObject["error"]?.jsonPrimitive?.content)
        }

        val roDir = Files.createTempDirectory("osmat-dream-log-ro-").toFile()
        try {
            val roStore = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = roDir)
            val roSummary = File(roDir, "workspace-summary.json")
            roSummary.writeText(corruptPayload, StandardCharsets.UTF_8)
            if (roDir.setWritable(false) && !roDir.canWrite()) {
                val roWarnings = CopyOnWriteArrayList<String>()
                try {
                    AndroidDreams(
                        store = roStore,
                        wire = wire,
                        workspace = root,
                        busy = { false },
                        headers = { _, _ -> emptyList() },
                        logWarning = { tag, msg -> roWarnings.add("$tag: $msg") },
                    ).use {
                        assertTrue("Expected quarantine failure warning log", roWarnings.isNotEmpty())
                        assertTrue(
                            "Quarantine failure log must not leak corrupt summary content: $roWarnings",
                            roWarnings.none { it.contains(marker) },
                        )
                    }
                } finally {
                    roDir.setWritable(true)
                }
            }
        } finally {
            roDir.setWritable(true)
            roDir.deleteRecursively()
        }
    }
}
