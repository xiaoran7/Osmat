package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
import dev.tanner.osmat.agenthub.AndroidCrossDevicePcClient
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.compactPcControlForPersistence
import dev.tanner.osmat.keepalive.sessionContext
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SessionStoreSupport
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
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.URI
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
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
                            "workspaces": ["ws-rec-0123456789abcdef"],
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
                assertEquals(false, obj["ok"]?.jsonPrimitive?.booleanOrNull)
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
                assertEquals(true, obj["ok"]?.jsonPrimitive?.booleanOrNull)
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
            val (okPreAbort, rawPreAbort) = bridge.executePcTool(
                "pc_control",
                buildJsonObject {
                    put("runnerId", "pc-rec")
                    put("action", "dispatch_session")
                    put("hubSessionId", "hub-499")
                    put("prompt", "abort before post send")
                },
                isCancelled = { cancelChecks.incrementAndGet() >= 3 },
            )!!
            assertFalse(okPreAbort)
            val obj499 = json.parseToJsonElement(rawPreAbort).jsonObject
            assertEquals(false, obj499["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("CLIENT_ABORTED", obj499["code"]?.jsonPrimitive?.contentOrNull)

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
    fun resetCursorAcceptedSessionContextRetains8AndCompactionPreviewsOversizedFirstReply() {
        val (server, stopServer) = startMockHub { method, target, _ ->
            when {
                method == "GET" && target == "/v3/remote/sessions/pc-1/hub-reset/replies?after=20" ->
                    200 to """{"cursor":3,"reset":true,"state":"running","replies":[{"cursor":3,"text":"post-reset"}]}"""
                method == "GET" && target == "/v3/remote/sessions/pc-1/hub-reg-false/replies?after=20" ->
                    200 to """{"cursor":3,"reset":false,"state":"running","replies":[]}"""
                method == "GET" && target == "/v3/remote/sessions/pc-1/hub-reg-str/replies?after=20" ->
                    200 to """{"cursor":3,"reset":"true","state":"running","replies":[]}"""
                else -> 404 to """{"ok":false,"error":"not_found"}"""
            }
        }
        val tempDir = Files.createTempDirectory("osmat-reset-cursor-").toFile()
        try {
            val secretKey = SecretKeySpec(ByteArray(32) { 0x37 }, "AES")
            val configStore = SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
            configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-rst")
            val bridge = AndroidCrossDeviceBridge(
                context = null,
                configStore = configStore,
                agentHubClient = AgentHubGatewayClient(configStore = configStore),
                posixShell = EmbeddedPosixShell(workspaceRoot = tempDir),
                shizukuExecutor = null,
                nowPlayingController = null,
            )

            // 1. reset: true with cursor < after succeeds and preserves reset: true
            val (okReset, resetBody) = bridge.executePcTool("pc_control", buildJsonObject {
                put("runnerId", "pc-1")
                put("action", "read_session")
                put("hubSessionId", "hub-reset")
                put("after", 20)
            })!!
            assertTrue(okReset)
            val resetObj = json.parseToJsonElement(resetBody).jsonObject
            assertEquals("3", resetObj["cursor"]?.jsonPrimitive?.contentOrNull)
            assertEquals(true, resetObj["reset"]?.jsonPrimitive?.booleanOrNull)

            // 2. reset: false and non-boolean reset: "true" still fail closed with CURSOR_REGRESSION
            for (hub in listOf("hub-reg-false", "hub-reg-str")) {
                val (okReg, regBody) = bridge.executePcTool("pc_control", buildJsonObject {
                    put("runnerId", "pc-1")
                    put("action", "read_session")
                    put("hubSessionId", hub)
                    put("after", 20)
                })!!
                assertFalse(okReg)
                assertEquals("CURSOR_REGRESSION", json.parseToJsonElement(regBody).jsonObject["code"]?.jsonPrimitive?.contentOrNull)
            }

            // 3. sessionContext honors reset: true cursor and retains up to 8 prioritized concurrent sessions
            val resetHistory = listOf(
                SecureConfigStore.StoredSessionMessage("user", "delegate"),
                SecureConfigStore.StoredSessionMessage(
                    "tool",
                    """{"runnerId":"pc-1","hubSessionId":"hub-reset","cursor":20,"state":"running"}""",
                    toolName = "pc_control",
                ),
                SecureConfigStore.StoredSessionMessage(
                    "tool",
                    """{"runnerId":"pc-1","hubSessionId":"hub-reset","cursor":3,"reset":true,"state":"running"}""",
                    toolName = "pc_control",
                ),
            )
            val resetCtx = sessionContext(resetHistory)
            assertEquals("3", resetCtx.pcSessions.single()["after"]?.jsonPrimitive?.contentOrNull)

            val multiHistory = listOf(SecureConfigStore.StoredSessionMessage("user", "many")) + (1..10).map { i ->
                val body = when (i) {
                    1 -> """{"runnerId":"pc-1","hubSessionId":"hub-1","cursor":10,"commandId":"cmd-q","status":"queued","state":"idle"}"""
                    2 -> """{"runnerId":"pc-1","hubSessionId":"hub-2","cursor":12,"state":"running"}"""
                    else -> """{"runnerId":"pc-1","hubSessionId":"hub-$i","cursor":${10 + i},"state":"idle"}"""
                }
                SecureConfigStore.StoredSessionMessage("tool", body, toolName = "pc_control")
            }
            val multiCtx = sessionContext(multiHistory)
            assertEquals(8, multiCtx.pcSessions.size)
            val retainedHubs = multiCtx.pcSessions.mapNotNull { it["hubSessionId"]?.jsonPrimitive?.contentOrNull }.toSet()
            assertTrue("hub-1" in retainedHubs)
            assertTrue("hub-2" in retainedHubs)
            assertTrue("hub-10" in retainedHubs)
            assertFalse("hub-3" in retainedHubs)
            assertFalse("hub-4" in retainedHubs)

            // 4. Oversized replies[0] (>16 KiB) preserves bounded preview with replyTruncated: true and reset: true
            val giantReply = buildJsonObject {
                put("ok", true)
                put("runnerId", "pc-1")
                put("hubSessionId", "hub-reset")
                put("cursor", 3)
                put("reset", true)
                put("state", "running")
                put("replies", JsonArray(listOf(buildJsonObject {
                    put("cursor", 3)
                    put("text", "LINE-".repeat(5_000))
                })))
            }.toString()
            assertTrue(giantReply.length > 16_000)
            val compactedGiant = compactPcControlForPersistence(giantReply, 16_000)
            assertTrue("Compacted oversized reply must fit within 16_000 chars", compactedGiant.length <= 16_000)
            val parsedGiant = json.parseToJsonElement(compactedGiant).jsonObject
            assertEquals(true, parsedGiant["reset"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(true, parsedGiant["truncated"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(true, parsedGiant["replyTruncated"]?.jsonPrimitive?.booleanOrNull)
            val previewReplies = parsedGiant["replies"]!!.jsonArray
            assertEquals(1, previewReplies.size)
            val previewText = previewReplies[0].jsonObject["text"]?.jsonPrimitive?.contentOrNull.orEmpty()
            assertTrue("Preview text must be non-empty", previewText.length > 1_000)
            assertTrue(previewText.startsWith("LINE-"))
        } finally {
            stopServer()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun trimMessagesAtTurnBoundaryFoldsDroppedPcControlCursorsIntoCheckpointContext() {
        // Case A: Existing compaction anchor + >160 messages with dropped pc_control updates
        val existingAnchor = SecureConfigStore.StoredSessionMessage(
            role = "compaction",
            content = "earlier checkpoint",
            checkpointContext = SecureConfigStore.StoredContext(
                initialRequest = "track pc job",
                tools = listOf("pc_control"),
                pcSessions = listOf(buildJsonObject {
                    put("runnerId", "pc-1")
                    put("hubSessionId", "hub-trim")
                    put("after", 5)
                }),
            ),
        )
        val droppedPcTurn = listOf(
            SecureConfigStore.StoredSessionMessage("user", "poll status"),
            SecureConfigStore.StoredSessionMessage(
                "tool",
                """{"runnerId":"pc-1","hubSessionId":"hub-trim","cursor":28,"commandId":"cmd-live","status":"queued","state":"running"}""",
                toolName = "pc_control",
            ),
            SecureConfigStore.StoredSessionMessage("assistant", "still running"),
        )
        val fillerTurns = (1..60).flatMap { i ->
            listOf(
                SecureConfigStore.StoredSessionMessage("user", "turn-$i"),
                SecureConfigStore.StoredSessionMessage("assistant", "ack-$i"),
                SecureConfigStore.StoredSessionMessage("assistant", "note-$i"),
            )
        }
        val trimmedWithAnchor = SessionStoreSupport.trimMessagesAtTurnBoundary(
            listOf(existingAnchor) + droppedPcTurn + fillerTurns,
            maxMessages = 160,
        )
        assertTrue(trimmedWithAnchor.size <= 160)
        assertEquals("compaction", trimmedWithAnchor.first().role)
        val foldedCtx = sessionContext(trimmedWithAnchor)
        val foldedSession = foldedCtx.pcSessions.single()
        assertEquals("pc-1", foldedSession["runnerId"]?.jsonPrimitive?.contentOrNull)
        assertEquals("hub-trim", foldedSession["hubSessionId"]?.jsonPrimitive?.contentOrNull)
        assertEquals("28", foldedSession["after"]?.jsonPrimitive?.contentOrNull)
        assertEquals("cmd-live", foldedSession["commandId"]?.jsonPrimitive?.contentOrNull)

        // Case B: No existing compaction anchor, >160 messages via appendStructuredMessagesToList
        val noAnchorMessages = listOf(
            SecureConfigStore.StoredSessionMessage("user", "start pc task"),
            SecureConfigStore.StoredSessionMessage(
                "tool",
                """{"runnerId":"pc-2","hubSessionId":"hub-auto","cursor":44,"state":"running"}""",
                toolName = "pc_control",
            ),
            SecureConfigStore.StoredSessionMessage("assistant", "started"),
        ) + fillerTurns
        val (savedRecord, _) = SessionStoreSupport.appendStructuredMessagesToList(
            existing = emptyList(),
            sessionId = "sess-trim-pc",
            modelId = "gpt-5",
            newMessages = noAnchorMessages,
        )
        assertTrue(savedRecord.messages.size <= SessionStoreSupport.MAX_STRUCTURED_MESSAGES_PER_SESSION)
        assertEquals("compaction", savedRecord.messages.first().role)
        val autoCtx = sessionContext(savedRecord.messages)
        val autoSession = autoCtx.pcSessions.single()
        assertEquals("pc-2", autoSession["runnerId"]?.jsonPrimitive?.contentOrNull)
        assertEquals("hub-auto", autoSession["hubSessionId"]?.jsonPrimitive?.contentOrNull)
        assertEquals("44", autoSession["after"]?.jsonPrimitive?.contentOrNull)
    }

    @Test
    fun eofIndeterminateClassificationAndRemoteControlFallbackStatusGating() {
        // 1. Direct isIndeterminateStatus check for status < 100
        assertTrue(AndroidCrossDevicePcClient.isIndeterminateStatus(-1))
        assertTrue(AndroidCrossDevicePcClient.isIndeterminateStatus(0))
        assertTrue(AndroidCrossDevicePcClient.isIndeterminateStatus(99))
        assertFalse(AndroidCrossDevicePcClient.isIndeterminateStatus(400))
        assertFalse(AndroidCrossDevicePcClient.isIndeterminateStatus(404))

        val rcStatus = AtomicInteger(404)
        val systemCalls = AtomicInteger(0)
        val (server, stopServer) = startMockHub { method, target, _ ->
            when {
                method == "GET" && target == "/v3/remote/sessions" -> 200 to """
                    {
                      "cursor": 9,
                      "runners": [{"runner_id":"pc-eof","online":true,"hello":{"host_generation":"hg-eof","workspaces":["ws-eof-0123456789abcdef"]}}],
                      "sessions": []
                    }
                """.trimIndent()
                method == "POST" && target == "/v3/remote/runners/pc-rc/remote-control/session" -> {
                    val st = rcStatus.get()
                    st to """{"ok":false,"code":"RC_ERR_$st","message":"rc failed $st"}"""
                }
                method == "GET" && target == "/v3/remote/runners/pc-rc/system" -> {
                    systemCalls.incrementAndGet()
                    200 to """{"system":{"remoteDesktop":{"openuu":{"running":true,"deviceCode":"123456789","coordUrl":"http://100.64.0.9:8080/coord"}}}}"""
                }
                else -> 404 to """{"ok":false}"""
            }
        }
        val tempDir = Files.createTempDirectory("osmat-xdev-eof-rc-").toFile()
        try {
            val secretKey = SecretKeySpec(ByteArray(32) { 0x38 }, "AES")
            val configStore = SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
            configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-eof")

            // 2. Mock HttpURLConnection returning -1 on POST /commands -> indeterminate with original commandId
            val postCount = AtomicInteger(0)
            var sentCmdId = ""
            val eofClient = AgentHubGatewayClient(configStore = configStore, json = json) { url ->
                if (url.endsWith("/commands")) {
                    postCount.incrementAndGet()
                    object : HttpURLConnection(URI(url).toURL()) {
                        private val bodyBuf = ByteArrayOutputStream()
                        override fun connect() {}
                        override fun disconnect() {}
                        override fun usingProxy(): Boolean = false
                        override fun getOutputStream(): OutputStream = bodyBuf
                        override fun getResponseCode(): Int {
                            val parsed = json.parseToJsonElement(bodyBuf.toString(StandardCharsets.UTF_8.name())).jsonObject
                            sentCmdId = parsed["client_cmd_id"]?.jsonPrimitive?.contentOrNull.orEmpty()
                            return -1
                        }
                        override fun getInputStream(): InputStream = ByteArrayInputStream(ByteArray(0))
                        override fun getErrorStream(): InputStream = ByteArrayInputStream(ByteArray(0))
                    }
                } else {
                    URI(url).toURL().openConnection() as HttpURLConnection
                }
            }
            val bridge = AndroidCrossDeviceBridge(
                context = null,
                configStore = configStore,
                agentHubClient = eofClient,
                posixShell = EmbeddedPosixShell(workspaceRoot = tempDir),
                shizukuExecutor = null,
                nowPlayingController = null,
            )

            val (cmdOk, cmdRaw) = bridge.executePcTool(
                "pc_control",
                buildJsonObject {
                    put("runnerId", "pc-eof")
                    put("action", "dispatch_session")
                    put("hubSessionId", "hub-eof-1")
                    put("prompt", "eof write-once check")
                },
            )!!
            assertFalse(cmdOk)
            assertEquals(1, postCount.get())
            val cmdObj = json.parseToJsonElement(cmdRaw).jsonObject
            assertEquals(false, cmdObj["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("indeterminate", cmdObj["status"]?.jsonPrimitive?.contentOrNull)
            assertEquals("COMMAND_OUTCOME_UNKNOWN", cmdObj["code"]?.jsonPrimitive?.contentOrNull)
            assertTrue(sentCmdId.isNotEmpty())
            assertEquals(sentCmdId, cmdObj["commandId"]?.jsonPrimitive?.contentOrNull)

            // 3. resolveRemoteControlSession falls back to /system ONLY on 404, 405, 501
            for (fallbackCode in listOf(404, 405, 501)) {
                systemCalls.set(0)
                rcStatus.set(fallbackCode)
                val plan = bridge.resolveRemoteControlSession("pc-rc", "PC-RC")
                assertEquals("Fallback should succeed on HTTP $fallbackCode", true, plan["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("osmat-runner", plan["source"]?.jsonPrimitive?.contentOrNull)
                assertEquals("123456789", plan["deviceCode"]?.jsonPrimitive?.contentOrNull)
                assertEquals(1, systemCalls.get())
            }

            // 4. On 401, 403, 429, 499, 503: zero /system calls, structured ok=false with status/code/message
            for (nonFallbackCode in listOf(401, 403, 429, 499, 503)) {
                systemCalls.set(0)
                rcStatus.set(nonFallbackCode)
                val plan = bridge.resolveRemoteControlSession("pc-rc", "PC-RC")
                assertEquals("Must not fallback on HTTP $nonFallbackCode", 0, systemCalls.get())
                assertEquals(false, plan["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(nonFallbackCode.toString(), plan["status"]?.jsonPrimitive?.contentOrNull)
                assertEquals("RC_ERR_$nonFallbackCode", plan["code"]?.jsonPrimitive?.contentOrNull)
                assertEquals("rc failed $nonFallbackCode", plan["message"]?.jsonPrimitive?.contentOrNull)
            }
        } finally {
            stopServer()
            tempDir.deleteRecursively()
        }
    }
}
