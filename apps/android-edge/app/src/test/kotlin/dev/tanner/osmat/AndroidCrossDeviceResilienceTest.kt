package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.compactPcControlForPersistence
import dev.tanner.osmat.keepalive.sessionContext
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.spec.SecretKeySpec

class AndroidCrossDeviceResilienceTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun startMockHub(
        handler: (method: String, target: String, body: String) -> Pair<Int, String>,
    ): Pair<ServerSocket, () -> Unit> {
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val alive = AtomicBoolean(true)
        val t = Thread {
            while (alive.get() && !server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                Thread {
                    sock.use { s ->
                        val ins = s.getInputStream()
                        val headerBuf = StringBuilder()
                        var prev = -1
                        while (true) {
                            val b = ins.read()
                            if (b < 0) break
                            headerBuf.append(b.toChar())
                            if (headerBuf.length >= 4 && headerBuf.endsWith("\r\n\r\n")) break
                            prev = b
                        }
                        if (prev == -1 && headerBuf.isEmpty()) return@use
                        val lines = headerBuf.toString().split("\r\n")
                        val parts = lines.firstOrNull().orEmpty().split(' ')
                        val method = parts.getOrNull(0).orEmpty()
                        val target = parts.getOrNull(1).orEmpty()
                        val contentLen = lines.drop(1)
                            .firstOrNull { it.startsWith("Content-Length:", ignoreCase = true) }
                            ?.substringAfter(':')?.trim()?.toIntOrNull() ?: 0
                        val bodyBytes = if (contentLen > 0) {
                            val buf = ByteArray(contentLen)
                            var off = 0
                            while (off < contentLen) {
                                val n = ins.read(buf, off, contentLen - off)
                                if (n <= 0) break
                                off += n
                            }
                            buf
                        } else {
                            ByteArray(0)
                        }
                        val body = String(bodyBytes, StandardCharsets.UTF_8)
                        val (status, respBody) = handler(method, target, body)
                        val respBytes = respBody.toByteArray(StandardCharsets.UTF_8)
                        val hdr = "HTTP/1.1 $status OK\r\nContent-Type: application/json; charset=utf-8\r\n" +
                            "Content-Length: ${respBytes.size}\r\nConnection: close\r\n\r\n"
                        val out = s.getOutputStream()
                        out.write(hdr.toByteArray(StandardCharsets.UTF_8))
                        out.write(respBytes)
                        out.flush()
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }
        return server to {
            alive.set(false)
            runCatching { server.close() }
            t.join(1_000)
        }
    }

    @Test
    fun readSessionEnrichesIdsSeparates400And502AndCompactsLargeJsonInLinearTime() {
        val (server, stopServer) = startMockHub { method, target, _ ->
            when {
                method == "GET" && target == "/v3/remote/sessions/pc-1/hub-ok/replies?after=10" ->
                    200 to """{"cursor":18,"state":"running","replies":[{"cursor":18,"text":"page-2"}]}"""
                method == "GET" && target == "/v3/remote/sessions/pc-1/hub-regress/replies?after=18" ->
                    200 to """{"cursor":3,"state":"running","replies":[]}"""
                method == "GET" && target == "/v3/remote/sessions/pc-1/hub-bad/replies?after=5" ->
                    200 to """{"cursor":"bad","state":"running","replies":[]}"""
                else -> 404 to """{"ok":false,"error":"not_found"}"""
            }
        }
        val tempDir = Files.createTempDirectory("osmat-cursor-monotone-").toFile()
        try {
            val secretKey = SecretKeySpec(ByteArray(32) { 0x37 }, "AES")
            val configStore = SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
            configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-cur")
            val bridge = AndroidCrossDeviceBridge(
                context = null,
                configStore = configStore,
                agentHubClient = AgentHubGatewayClient(configStore = configStore),
                posixShell = EmbeddedPosixShell(workspaceRoot = tempDir),
                shizukuExecutor = null,
                nowPlayingController = null,
            )

            // 1. Enriched read_session injects runnerId and hubSessionId
            val (okPage, pageBody) = bridge.executePcTool("pc_control", buildJsonObject {
                put("runnerId", "pc-1")
                put("action", "read_session")
                put("hubSessionId", "hub-ok")
                put("after", 10)
            })!!
            assertTrue(okPage)
            val pageObj = json.parseToJsonElement(pageBody).jsonObject
            assertEquals("pc-1", pageObj["runnerId"]?.jsonPrimitive?.contentOrNull)
            assertEquals("hub-ok", pageObj["hubSessionId"]?.jsonPrimitive?.contentOrNull)
            assertEquals("18", pageObj["cursor"]?.jsonPrimitive?.contentOrNull)

            // 2. Regressive cursor (3 < 18) fails closed with CURSOR_REGRESSION -> HTTP 502 on loopback
            val (regOk, regBody) = bridge.executePcTool("pc_control", buildJsonObject {
                put("runnerId", "pc-1")
                put("action", "read_session")
                put("hubSessionId", "hub-regress")
                put("after", 18)
            })!!
            assertFalse(regOk)
            assertEquals("CURSOR_REGRESSION", json.parseToJsonElement(regBody).jsonObject["code"]?.jsonPrimitive?.contentOrNull)

            // 3. Malformed gateway cursor fails closed with GATEWAY_INVALID_CURSOR -> HTTP 502 on loopback
            var badGwStatus = 0
            var badGwPayload = ""
            assertTrue(
                bridge.tryHandleLoopbackRoute(
                    "POST",
                    "/v1/cross-device/invoke",
                    """{"tool":"pc_control","input":{"runnerId":"pc-1","action":"read_session","hubSessionId":"hub-bad","after":5}}""",
                ) { st, payload -> badGwStatus = st; badGwPayload = payload },
            )
            assertEquals(502, badGwStatus)
            assertEquals("GATEWAY_INVALID_CURSOR", json.parseToJsonElement(badGwPayload).jsonObject["code"]?.jsonPrimitive?.contentOrNull)

            // 4. Caller invalid cursor maps INVALID_SESSION_CURSOR -> HTTP 400 on loopback
            var invokeStatus = 0
            var invokePayload = ""
            assertTrue(
                bridge.tryHandleLoopbackRoute(
                    "POST",
                    "/v1/cross-device/invoke",
                    """{"tool":"pc_control","input":{"runnerId":"pc-1","action":"read_session","hubSessionId":"hub-ok","after":-1}}""",
                ) { st, payload -> invokeStatus = st; invokePayload = payload },
            )
            assertEquals(400, invokeStatus)
            assertEquals("INVALID_SESSION_CURSOR", json.parseToJsonElement(invokePayload).jsonObject["code"]?.jsonPrimitive?.contentOrNull)

            // 5. >16,000-char pc_control JSON compaction keeps valid JSON, metadata, and prefix of replies within budget
            val manyReplies = JsonArray((1..400).map { i ->
                buildJsonObject { put("cursor", 10 + i); put("text", "seg-$i-${"x".repeat(60)}") }
            })
            val hugePayload = buildJsonObject {
                put("ok", true)
                put("runnerId", "pc-1")
                put("hubSessionId", "hub-ok")
                put("cursor", 18)
                put("state", "running")
                put("replies", manyReplies)
            }.toString()
            assertTrue(hugePayload.length > 16_000)
            val compacted = compactPcControlForPersistence(hugePayload, 16_000)
            assertTrue("Compacted JSON must fit within 16_000 chars", compacted.length <= 16_000)
            val parsedCompacted = json.parseToJsonElement(compacted).jsonObject
            assertEquals("pc-1", parsedCompacted["runnerId"]?.jsonPrimitive?.contentOrNull)
            assertEquals("hub-ok", parsedCompacted["hubSessionId"]?.jsonPrimitive?.contentOrNull)
            assertEquals("18", parsedCompacted["cursor"]?.jsonPrimitive?.contentOrNull)
            assertEquals("running", parsedCompacted["state"]?.jsonPrimitive?.contentOrNull)
            assertEquals(true, parsedCompacted["truncated"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("400", parsedCompacted["replyCount"]?.jsonPrimitive?.contentOrNull)
            assertTrue(parsedCompacted["replies"]!!.jsonArray.isNotEmpty())

            val historyUnresolved = listOf(
                SecureConfigStore.StoredSessionMessage("user", "delegate"),
                SecureConfigStore.StoredSessionMessage(
                    "tool",
                    """{"runnerId":"pc-1","hubSessionId":"hub-ok","commandId":"cmd-9","cursor":10,"status":"queued"}""",
                    toolName = "pc_control",
                ),
                SecureConfigStore.StoredSessionMessage("tool", """{"cursor":15,"state":"running"}""", toolName = "pc_control"),
                SecureConfigStore.StoredSessionMessage("tool", compacted, toolName = "pc_control"),
                SecureConfigStore.StoredSessionMessage(
                    "tool",
                    """{"runnerId":"pc-1","hubSessionId":"hub-ok","cursor":12,"state":"running"}""",
                    toolName = "pc_control",
                ),
            )
            val ctxUnresolved = sessionContext(historyUnresolved)
            val s1 = ctxUnresolved.pcSessions.single()
            assertEquals("18", s1["after"]?.jsonPrimitive?.contentOrNull)
            assertEquals("cmd-9", s1["commandId"]?.jsonPrimitive?.contentOrNull)
            assertEquals("queued", s1["status"]?.jsonPrimitive?.contentOrNull)
            assertEquals("running", s1["state"]?.jsonPrimitive?.contentOrNull)

            val historyResolved = historyUnresolved + listOf(
                SecureConfigStore.StoredSessionMessage(
                    "tool",
                    """{"runnerId":"pc-1","hubSessionId":"hub-ok","commandId":"cmd-9","cursor":20,"status":"accepted"}""",
                    toolName = "pc_control",
                ),
                SecureConfigStore.StoredSessionMessage(
                    "tool",
                    """{"runnerId":"pc-1","hubSessionId":"hub-ok","cursor":24,"state":"idle"}""",
                    toolName = "pc_control",
                ),
                SecureConfigStore.StoredSessionMessage(
                    "tool",
                    """{"runnerId":"pc-2","hubSessionId":"hub-local","commandId":"cmd-loc","cursor":6,"status":"accepted","local":true}""",
                    toolName = "pc_control",
                ),
            )
            val ctxResolved = sessionContext(historyResolved)
            val byHub = ctxResolved.pcSessions.associateBy { it["hubSessionId"]?.jsonPrimitive?.contentOrNull }
            assertEquals("24", byHub["hub-ok"]?.get("after")?.jsonPrimitive?.contentOrNull)
            assertNull(byHub["hub-ok"]?.get("commandId"))
            assertEquals("idle", byHub["hub-ok"]?.get("state")?.jsonPrimitive?.contentOrNull)
            assertEquals("6", byHub["hub-local"]?.get("after")?.jsonPrimitive?.contentOrNull)
            assertNull(byHub["hub-local"]?.get("commandId"))
        } finally {
            stopServer()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun pcControlPreservesCommandIdOnTimeoutAndAbortAcceptsSyncReceiptSupportsCancelAndNormalizesAgents() {
        val recordedCommands = CopyOnWriteArrayList<JsonObject>()
        val (server, stopServer) = startMockHub { method, target, body ->
            when {
                method == "GET" && target == "/v3/remote/sessions" -> 200 to """
                    {
                      "cursor": 21,
                      "runners": [
                        {
                          "runner_id": "pc-rec",
                          "online": true,
                          "hello": {
                            "device_name": "Workstation-Rec",
                            "host_generation": "hg-rec-1",
                            "workspaces": ["ws-rec-1"],
                            "available_agents": [
                              {"id": "disabled_cli", "available": false, "launchable": false},
                              {"id": "claude_code", "available": true, "launchable": true},
                              {"id": "codex", "available": true, "launchable": true}
                            ]
                          }
                        }
                      ],
                      "sessions": []
                    }
                """.trimIndent()
                method == "POST" && target == "/v3/remote/runners/pc-rec/commands" -> {
                    val cmd = json.parseToJsonElement(body).jsonObject
                    recordedCommands.add(cmd)
                    when (cmd["hub_session_id"]?.jsonPrimitive?.content) {
                        "hub-408" -> 408 to """{"error":"request_timeout","message":"Timed out"}"""
                        "hub-429" -> 429 to """{"error":"rate_limited","message":"Too many requests"}"""
                        "hub-503" -> 503 to """{"error":"service_unavailable"}"""
                        "hub-acc-direct" -> 200 to """{"status":"accepted"}"""
                        "hub-acc-match" -> 200 to """{"status":"accepted","client_cmd_id":${cmd["client_cmd_id"]}}"""
                        else -> 202 to """{"status":"queued","client_cmd_id":${cmd["client_cmd_id"]}}"""
                    }
                }
                else -> 404 to """{"ok":false,"error":"not_found"}"""
            }
        }

        val tempDir = Files.createTempDirectory("osmat-xdev-reconcile-").toFile()
        try {
            val secretKey = SecretKeySpec(ByteArray(32) { 0x37 }, "AES")
            val configStore = SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
            configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-rec")
            val bridge = AndroidCrossDeviceBridge(
                context = null,
                configStore = configStore,
                agentHubClient = AgentHubGatewayClient(configStore = configStore),
                posixShell = EmbeddedPosixShell(workspaceRoot = tempDir),
                shizukuExecutor = null,
                nowPlayingController = null,
            )

            for (hub in listOf("hub-408", "hub-429", "hub-503")) {
                val (ok, raw) = bridge.executePcTool(
                    "pc_control",
                    buildJsonObject {
                        put("runnerId", "pc-rec")
                        put("action", "dispatch_session")
                        put("hubSessionId", hub)
                        put("prompt", "reconcile check")
                    },
                )!!
                assertFalse("Status $hub must return ok=false", ok)
                val obj = json.parseToJsonElement(raw).jsonObject
                assertEquals("COMMAND_OUTCOME_UNKNOWN", obj["code"]?.jsonPrimitive?.contentOrNull)
                assertEquals("indeterminate", obj["status"]?.jsonPrimitive?.contentOrNull)
                assertEquals("pc-rec", obj["runnerId"]?.jsonPrimitive?.contentOrNull)
                assertEquals(hub, obj["hubSessionId"]?.jsonPrimitive?.contentOrNull)
                assertEquals(recordedCommands.last()["client_cmd_id"], obj["commandId"])
                assertEquals("21", obj["cursor"]?.jsonPrimitive?.contentOrNull)
            }

            for (hub in listOf("hub-acc-direct", "hub-acc-match")) {
                val (ok, raw) = bridge.executePcTool(
                    "pc_control",
                    buildJsonObject {
                        put("runnerId", "pc-rec")
                        put("action", "dispatch_session")
                        put("hubSessionId", hub)
                        put("prompt", "sync check")
                    },
                )!!
                assertTrue("Sync accepted $hub must return ok=true", ok)
                val obj = json.parseToJsonElement(raw).jsonObject
                assertEquals("accepted", obj["status"]?.jsonPrimitive?.contentOrNull)
                assertEquals(recordedCommands.last()["client_cmd_id"], obj["commandId"])
            }

            val (okUpper, _) = bridge.executePcTool(
                "pc_control",
                buildJsonObject {
                    put("runnerId", "pc-rec")
                    put("action", "dispatch_session")
                    put("prompt", "upper agent")
                    put("agent", "CODEX")
                },
            )!!
            assertTrue(okUpper)
            assertEquals("codex", recordedCommands.last()["command"]!!.jsonObject["agent_type"]?.jsonPrimitive?.contentOrNull)

            val (okAuto, _) = bridge.executePcTool(
                "pc_control",
                buildJsonObject {
                    put("runnerId", "pc-rec")
                    put("action", "dispatch_session")
                    put("prompt", "auto fallback")
                },
            )!!
            assertTrue(okAuto)
            assertEquals("claude_code", recordedCommands.last()["command"]!!.jsonObject["agent_type"]?.jsonPrimitive?.contentOrNull)

            val (okNoHub, rawNoHub) = bridge.executePcTool(
                "pc_control",
                buildJsonObject { put("runnerId", "pc-rec"); put("action", "cancel_session") },
            )!!
            assertFalse(okNoHub)
            assertTrue(rawNoHub.contains("HUB_SESSION_ID_REQUIRED"))

            for (act in listOf("cancel_session", "interrupt")) {
                val (okCancel, rawCancel) = bridge.executePcTool(
                    "pc_control",
                    buildJsonObject {
                        put("runnerId", "pc-rec")
                        put("action", act)
                        put("hubSessionId", "hub-running-1")
                    },
                )!!
                assertTrue(okCancel)
                val sent = recordedCommands.last()
                assertEquals("hg-rec-1", sent["host_generation"]?.jsonPrimitive?.contentOrNull)
                assertEquals("interrupt", sent["command"]!!.jsonObject["action"]?.jsonPrimitive?.contentOrNull)
                assertEquals(sent["client_cmd_id"], json.parseToJsonElement(rawCancel).jsonObject["commandId"])
            }

            val (okAborted, rawAborted) = bridge.executePcTool(
                "pc_control",
                buildJsonObject {
                    put("runnerId", "pc-rec")
                    put("action", "read_session")
                    put("hubSessionId", "hub-running-1")
                    put("after", 0)
                },
                isCancelled = { true },
            )!!
            assertFalse(okAborted)
            assertTrue(rawAborted.contains("CLIENT_ABORTED"))

            val cancelChecks = AtomicInteger(0)
            val (okMidAbort, rawMidAbort) = bridge.executePcTool(
                "pc_control",
                buildJsonObject {
                    put("runnerId", "pc-rec")
                    put("action", "dispatch_session")
                    put("hubSessionId", "hub-499")
                    put("prompt", "abort on post")
                },
                isCancelled = { cancelChecks.incrementAndGet() >= 3 },
            )!!
            assertFalse(okMidAbort)
            val obj499 = json.parseToJsonElement(rawMidAbort).jsonObject
            assertEquals("COMMAND_OUTCOME_UNKNOWN", obj499["code"]?.jsonPrimitive?.contentOrNull)
            assertEquals("indeterminate", obj499["status"]?.jsonPrimitive?.contentOrNull)
            assertEquals("hub-499", obj499["hubSessionId"]?.jsonPrimitive?.contentOrNull)
            assertTrue(obj499["commandId"]?.jsonPrimitive?.contentOrNull.orEmpty().isNotBlank())

            assertEquals(
                9,
                OnDeviceAgentRunner.resolveRepeatCallBlockThreshold(
                    "pc_control",
                    buildJsonObject { put("action", "read_session"); put("runnerId", "pc-rec") },
                ),
            )
            assertEquals(
                3,
                OnDeviceAgentRunner.resolveRepeatCallBlockThreshold(
                    "pc_control",
                    buildJsonObject { put("action", "dispatch_session"); put("runnerId", "pc-rec") },
                ),
            )
            assertEquals(
                3,
                OnDeviceAgentRunner.resolveRepeatCallBlockThreshold("list_files", buildJsonObject {}),
            )
        } finally {
            stopServer()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun abortableConnectionDisconnectsBlockedPcToolPromptlyAndNeverAbortsSharedCoalescedGet() {
        val hungReadHit = CountDownLatch(1)
        val firstSessionsHit = CountDownLatch(1)
        val secondSessionsHit = CountDownLatch(1)
        val releaseSharedGet = CountDownLatch(1)
        val sessionsRequestCount = AtomicInteger(0)
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val alive = AtomicBoolean(true)
        val serverThread = Thread {
            while (alive.get() && !server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                Thread {
                    sock.use { s ->
                        val ins = s.getInputStream()
                        val headerBuf = StringBuilder()
                        while (true) {
                            val b = ins.read()
                            if (b < 0) break
                            headerBuf.append(b.toChar())
                            if (headerBuf.length >= 4 && headerBuf.endsWith("\r\n\r\n")) break
                        }
                        val target = headerBuf.toString().lineSequence().firstOrNull().orEmpty().split(' ').getOrNull(1).orEmpty()
                        if (target.startsWith("/v3/remote/sessions/pc-1/hub-hung/replies")) {
                            hungReadHit.countDown()
                            // Hold socket open until caller disconnects
                            Thread.sleep(10_000)
                            return@use
                        }
                        if (target == "/v3/remote/sessions") {
                            val idx = sessionsRequestCount.incrementAndGet()
                            if (idx == 1) {
                                firstSessionsHit.countDown()
                                releaseSharedGet.await(5, TimeUnit.SECONDS)
                                val body = """{"runners":[{"runner_id":"pc-1","online":true}],"sessions":[]}"""
                                val bytes = body.toByteArray(StandardCharsets.UTF_8)
                                val hdr = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
                                s.getOutputStream().write(hdr.toByteArray(StandardCharsets.UTF_8))
                                s.getOutputStream().write(bytes)
                                s.getOutputStream().flush()
                            } else {
                                secondSessionsHit.countDown()
                                // Second request (from abortable pc_list_devices) hangs until disconnected
                                Thread.sleep(10_000)
                            }
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        val tempDir = Files.createTempDirectory("osmat-android-socket-abort-").toFile()
        val pool = Executors.newFixedThreadPool(3)
        try {
            val secretKey = SecretKeySpec(ByteArray(32) { 0x41 }, "AES")
            val configStore = SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
            configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-abort")
            val gatewayClient = AgentHubGatewayClient(configStore = configStore)
            val bridge = AndroidCrossDeviceBridge(
                context = null,
                configStore = configStore,
                agentHubClient = gatewayClient,
                posixShell = EmbeddedPosixShell(workspaceRoot = tempDir),
                shizukuExecutor = null,
                nowPlayingController = null,
            )

            // 1. Blocked pc_control(read_session) disconnects promptly via onAbortableConnection and clears hook in finally
            val cancelled = AtomicBoolean(false)
            val hookRegistered = CountDownLatch(1)
            val hookCleared = CountDownLatch(1)
            val activeHook = AtomicReference<(() -> Unit)?>(null)
            val startMs = System.currentTimeMillis()
            val readFuture = pool.submit<Pair<Boolean, String>?> {
                bridge.executePcTool(
                    name = "pc_control",
                    args = buildJsonObject {
                        put("runnerId", "pc-1")
                        put("action", "read_session")
                        put("hubSessionId", "hub-hung")
                        put("after", 0)
                    },
                    isCancelled = { cancelled.get() },
                    onAbortableConnection = { hook ->
                        activeHook.set(hook)
                        if (hook != null) hookRegistered.countDown() else hookCleared.countDown()
                    },
                )
            }
            assertTrue("Expected abort hook to be registered", hookRegistered.await(3, TimeUnit.SECONDS))
            assertTrue("Expected hung read_session request to reach server", hungReadHit.await(3, TimeUnit.SECONDS))
            cancelled.set(true)
            activeHook.get()?.invoke()

            val (readOk, readBody) = readFuture.get(3, TimeUnit.SECONDS)!!
            val elapsedMs = System.currentTimeMillis() - startMs
            assertFalse(readOk)
            assertTrue("Expected CLIENT_ABORTED, got: $readBody", readBody.contains("CLIENT_ABORTED"))
            assertTrue("Expected prompt abort (< 2500ms), took ${elapsedMs}ms", elapsedMs < 2_500)
            assertTrue("Expected abort hook cleared with null in finally", hookCleared.await(2, TimeUnit.SECONDS))
            assertNull(activeHook.get())

            // 2. Concurrent coalesced GET is isolated from abortable pc_list_devices (coalescing disabled when onAbortableConnection != null)
            val sharedFuture = pool.submit<AgentHubGatewayClient.GatewayCallResult> {
                gatewayClient.proxyJson("GET", "/v3/remote/sessions", null)
            }
            assertTrue("Expected shared GET to reach server", firstSessionsHit.await(3, TimeUnit.SECONDS))

            val listCancelled = AtomicBoolean(false)
            val listHookRegistered = CountDownLatch(1)
            val listHook = AtomicReference<(() -> Unit)?>(null)
            val listFuture = pool.submit<Pair<Boolean, String>?> {
                bridge.executePcTool(
                    name = "pc_list_devices",
                    args = buildJsonObject {},
                    isCancelled = { listCancelled.get() },
                    onAbortableConnection = { hook ->
                        listHook.set(hook)
                        if (hook != null) listHookRegistered.countDown()
                    },
                )
            }
            assertTrue("Expected pc_list_devices abort hook", listHookRegistered.await(3, TimeUnit.SECONDS))
            assertTrue("Expected abortable pc_list_devices request to reach server", secondSessionsHit.await(3, TimeUnit.SECONDS))
            listCancelled.set(true)
            listHook.get()?.invoke()

            val (listOk, listBody) = listFuture.get(3, TimeUnit.SECONDS)!!
            assertFalse(listOk)
            assertTrue("Expected CLIENT_ABORTED for pc_list_devices, got: $listBody", listBody.contains("CLIENT_ABORTED"))

            // Release the shared coalesced GET — it must NOT have been disconnected by the aborted pc_list_devices call
            releaseSharedGet.countDown()
            val sharedRes = sharedFuture.get(3, TimeUnit.SECONDS)
            assertTrue("Shared coalesced GET must succeed undisturbed", sharedRes.ok)
            assertEquals(200, sharedRes.status)
            assertEquals("Expected 2 separate upstream requests (no coalescing with abortable caller)", 2, sessionsRequestCount.get())
        } finally {
            alive.set(false)
            releaseSharedGet.countDown()
            runCatching { server.close() }
            serverThread.join(1_000)
            pool.shutdownNow()
            tempDir.deleteRecursively()
        }
    }
}
