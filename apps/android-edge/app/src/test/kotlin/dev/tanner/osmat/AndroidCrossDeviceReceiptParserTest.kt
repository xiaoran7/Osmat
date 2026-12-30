package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
import dev.tanner.osmat.agenthub.AndroidCrossDeviceReceiptParser
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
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
import java.util.concurrent.atomic.AtomicBoolean
import javax.crypto.spec.SecretKeySpec

/**
 * Unit and mock-hub integration tests for [AndroidCrossDeviceReceiptParser] and
 * [AndroidCrossDeviceBridge] command receipt classification (`dispatch_session`, `cancel_session`).
 *
 * Author: Tanner
 */
class AndroidCrossDeviceReceiptParserTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun gatewayOk(bodyJson: String, status: Int = 200) =
        AgentHubGatewayClient.GatewayCallResult(ok = true, status = status, bodyJson = bodyJson)

    private fun parse(
        res: AgentHubGatewayClient.GatewayCallResult,
        cmdId: String = "cmd-1",
        workspaceId: String? = null,
    ) = AndroidCrossDeviceReceiptParser.parseCommandReceipt(
        res = res,
        json = json,
        runnerId = "pc-1",
        hubId = "hub-1",
        cmdId = cmdId,
        cursor = 17L,
        workspaceId = workspaceId,
    )

    private fun startMockHub(
        handler: (method: String, target: String, body: String) -> Pair<Int, String>,
    ): Pair<ServerSocket, () -> Unit> {
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val alive = AtomicBoolean(true)
        val thread = Thread {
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
            thread.join(1_000)
        }
    }

    @Test
    fun acceptsTopLevelAndNestedQueuedAcceptedRunningSucceededReceipts() {
        // 1. queued requires exact client_cmd_id match (top-level or nested, with top-level fallback)
        for (body in listOf(
            """{"status":"queued","client_cmd_id":"cmd-1"}""",
            """{"ok":true,"receipt":{"status":"queued","client_cmd_id":"cmd-1"}}""",
            """{"ok":true,"client_cmd_id":"cmd-1","receipt":{"status":"queued"}}""",
        )) {
            val out = parse(gatewayOk(body, status = 202))
            assertTrue("Expected queued to succeed for $body", out.ok)
            assertEquals(200, out.httpStatus)
            assertNull(out.retryAfter)
            val obj = json.parseToJsonElement(out.bodyJson).jsonObject
            assertEquals(true, obj["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("queued", obj["status"]?.jsonPrimitive?.contentOrNull)
            assertEquals("pc-1", obj["runnerId"]?.jsonPrimitive?.contentOrNull)
            assertEquals("hub-1", obj["hubSessionId"]?.jsonPrimitive?.contentOrNull)
            assertEquals("cmd-1", obj["commandId"]?.jsonPrimitive?.contentOrNull)
            assertEquals("17", obj["cursor"]?.jsonPrimitive?.contentOrNull)
        }

        // 2. accepted / running / succeeded allow omitted, nested-matching, or top-level-matching client_cmd_id
        for (status in listOf("accepted", "running", "succeeded")) {
            for (body in listOf(
                """{"status":"$status"}""",
                """{"status":"$status","client_cmd_id":"cmd-1"}""",
                """{"ok":true,"receipt":{"status":"$status"}}""",
                """{"ok":true,"receipt":{"status":"$status","client_cmd_id":"cmd-1"}}""",
                """{"ok":true,"client_cmd_id":"cmd-1","receipt":{"status":"$status"}}""",
            )) {
                val out = parse(gatewayOk(body))
                assertTrue("Expected $status to succeed for $body", out.ok)
                assertEquals(200, out.httpStatus)
                val obj = json.parseToJsonElement(out.bodyJson).jsonObject
                assertEquals(true, obj["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(status, obj["status"]?.jsonPrimitive?.contentOrNull)
                assertEquals("cmd-1", obj["commandId"]?.jsonPrimitive?.contentOrNull)
            }
        }
    }

    @Test
    fun classifiesRejectedAndFailedReceiptsWith409Conflicts400DefaultsAndSessionMetadata() {
        // Conflict codes map to HTTP 409 (both nested and top-level)
        for (conflictCode in listOf(
            "host_generation_mismatch",
            "stale_host_generation",
            "turn_changed",
            "turn_not_active",
        )) {
            for (body in listOf(
                """{"ok":true,"receipt":{"status":"rejected","client_cmd_id":"cmd-1","code":"$conflictCode","message":"Conflict: $conflictCode"}}""",
                """{"status":"rejected","error":"$conflictCode"}""",
            )) {
                val out = parse(gatewayOk(body))
                assertFalse(out.ok)
                assertEquals("Expected 409 for $conflictCode", 409, out.httpStatus)
                val obj = json.parseToJsonElement(out.bodyJson).jsonObject
                assertEquals(false, obj["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("rejected", obj["status"]?.jsonPrimitive?.contentOrNull)
                assertEquals(conflictCode, obj["code"]?.jsonPrimitive?.contentOrNull)
                assertEquals("pc-1", obj["runnerId"]?.jsonPrimitive?.contentOrNull)
                assertEquals("hub-1", obj["hubSessionId"]?.jsonPrimitive?.contentOrNull)
                assertEquals("cmd-1", obj["commandId"]?.jsonPrimitive?.contentOrNull)
                assertEquals("17", obj["cursor"]?.jsonPrimitive?.contentOrNull)
                assertTrue(obj["message"]?.jsonPrimitive?.contentOrNull.orEmpty().contains(conflictCode))
            }
        }

        // Generic rejected -> HTTP 400; blank code/message default to command_rejected
        val genericRejected = parse(
            gatewayOk("""{"ok":true,"receipt":{"status":"rejected","code":"workspace_not_authorized","message":"Denied"}}"""),
        )
        assertFalse(genericRejected.ok)
        assertEquals(400, genericRejected.httpStatus)
        val genObj = json.parseToJsonElement(genericRejected.bodyJson).jsonObject
        assertEquals("rejected", genObj["status"]?.jsonPrimitive?.contentOrNull)
        assertEquals("workspace_not_authorized", genObj["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals("Denied", genObj["message"]?.jsonPrimitive?.contentOrNull)

        val blankRejected = parse(gatewayOk("""{"ok":true,"receipt":{"status":"rejected","code":"  ","message":""}}"""))
        assertFalse(blankRejected.ok)
        assertEquals(400, blankRejected.httpStatus)
        val blankRejObj = json.parseToJsonElement(blankRejected.bodyJson).jsonObject
        assertEquals("command_rejected", blankRejObj["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals("command_rejected", blankRejObj["message"]?.jsonPrimitive?.contentOrNull)

        // Failed -> HTTP 400; blank code/message default to command_failed
        val explicitFailed = parse(
            gatewayOk("""{"ok":true,"receipt":{"status":"failed","code":"agent_crashed","message":"Process exited"}}"""),
        )
        assertFalse(explicitFailed.ok)
        assertEquals(400, explicitFailed.httpStatus)
        val expFailObj = json.parseToJsonElement(explicitFailed.bodyJson).jsonObject
        assertEquals("failed", expFailObj["status"]?.jsonPrimitive?.contentOrNull)
        assertEquals("agent_crashed", expFailObj["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals("Process exited", expFailObj["message"]?.jsonPrimitive?.contentOrNull)

        val blankFailed = parse(gatewayOk("""{"status":"failed"}"""))
        assertFalse(blankFailed.ok)
        assertEquals(400, blankFailed.httpStatus)
        val blankFailObj = json.parseToJsonElement(blankFailed.bodyJson).jsonObject
        assertEquals("failed", blankFailObj["status"]?.jsonPrimitive?.contentOrNull)
        assertEquals("command_failed", blankFailObj["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals("command_failed", blankFailObj["message"]?.jsonPrimitive?.contentOrNull)
    }

    @Test
    fun preservesIndeterminateSafetyForIndeterminateMismatchedIdsUnknownStatusesAndMalformedJson() {
        val indeterminateBodies = listOf(
            """{"status":"indeterminate"}""",
            """{"ok":true,"receipt":{"status":"indeterminate","client_cmd_id":"cmd-1"}}""",
            """{"ok":false,"indeterminate":true,"receipt":{"status":"accepted"}}""",
            """{"indeterminate":true,"receipt":{"status":"accepted"}}""",
            """{"client_cmd_id":"another","receipt":{"status":"accepted","client_cmd_id":"cmd-1"}}""",
            """{"receipt":{"status":"rejected","client_cmd_id":"another"}}""",
            """{"ok":false,"error":"indeterminate"}""",
            """{"status":"queued"}""",
            """{"status":"queued","client_cmd_id":"wrong-id"}""",
            """{"ok":true,"receipt":{"status":"accepted","client_cmd_id":"wrong-id"}}""",
            """{"ok":true,"client_cmd_id":"wrong-top","receipt":{"status":"running"}}""",
            """{"ok":true,"receipt":{"status":"succeeded","client_cmd_id":"wrong-id"}}""",
            """{"ok":true,"receipt":{"status":"mystery_status"}}""",
            """{"ok":true,"receipt":null}""",
            """{"ok":true}""",
            "not-valid-json",
        )
        for (body in indeterminateBodies) {
            val out = parse(gatewayOk(body))
            assertFalse("Must never return ok=true for $body", out.ok)
            assertNull("HTTP 200 indeterminate should leave httpStatus null", out.httpStatus)
            val obj = json.parseToJsonElement(out.bodyJson).jsonObject
            assertEquals(false, obj["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("indeterminate", obj["status"]?.jsonPrimitive?.contentOrNull)
            assertEquals("COMMAND_OUTCOME_UNKNOWN", obj["code"]?.jsonPrimitive?.contentOrNull)
            assertTrue(obj["message"]?.jsonPrimitive?.contentOrNull.orEmpty().contains("read_session"))
            assertEquals("cmd-1", obj["commandId"]?.jsonPrimitive?.contentOrNull)
        }

        // Non-2xx indeterminate status preserves httpStatus and retryAfter
        val rateLimited = parse(
            AgentHubGatewayClient.GatewayCallResult(
                ok = false,
                status = 429,
                bodyJson = """{"error":"rate_limited"}""",
                retryAfter = "12",
            ),
        )
        assertFalse(rateLimited.ok)
        assertEquals(429, rateLimited.httpStatus)
        assertEquals("12", rateLimited.retryAfter)
        val rlObj = json.parseToJsonElement(rateLimited.bodyJson).jsonObject
        assertEquals("indeterminate", rlObj["status"]?.jsonPrimitive?.contentOrNull)
        assertEquals("COMMAND_OUTCOME_UNKNOWN", rlObj["code"]?.jsonPrimitive?.contentOrNull)
    }

    @Test
    fun dispatchSessionAndCancelSessionHandleNestedReceiptsViaMockHttpHub() {
        val (server, stopServer) = startMockHub { method, target, body ->
            when {
                method == "GET" && target == "/v3/remote/sessions" -> 200 to """
                    {
                      "cursor": 21,
                      "runners": [
                        {
                          "runner_id": "pc-1",
                          "online": true,
                          "hello": {
                            "device_name": "ReceiptBox",
                            "host_generation": "hg-7",
                            "workspaces": ["ws-main-0123456789abcdef"]
                          }
                        }
                      ],
                      "sessions": []
                    }
                """.trimIndent()
                method == "POST" && target == "/v3/remote/runners/pc-1/commands" -> {
                    val req = json.parseToJsonElement(body).jsonObject
                    val hubSession = req["hub_session_id"]?.jsonPrimitive?.contentOrNull.orEmpty()
                    val cmdId = req["client_cmd_id"]?.jsonPrimitive?.contentOrNull.orEmpty()
                    when (hubSession) {
                        "hub-running" -> 200 to """{"ok":true,"receipt":{"status":"running","client_cmd_id":"$cmdId"}}"""
                        "hub-succeeded" -> 200 to """{"ok":true,"receipt":{"status":"succeeded"}}"""
                        "hub-conflict" -> 200 to """{"ok":true,"receipt":{"status":"rejected","client_cmd_id":"$cmdId","code":"host_generation_mismatch","message":"Host restarted"}}"""
                        "hub-turn-conflict" -> 200 to """{"ok":true,"receipt":{"status":"rejected","client_cmd_id":"$cmdId","code":"turn_not_active","message":"Turn already ended"}}"""
                        "hub-failed" -> 200 to """{"ok":true,"receipt":{"status":"failed","client_cmd_id":"$cmdId","code":"runner_exec_error","message":"Spawn failed"}}"""
                        "hub-indeterminate" -> 200 to """{"ok":true,"receipt":{"status":"indeterminate","client_cmd_id":"$cmdId"}}"""
                        "hub-mismatch-id" -> 200 to """{"ok":true,"receipt":{"status":"accepted","client_cmd_id":"wrong-id"}}"""
                        else -> 200 to """{"ok":true,"receipt":{"status":"accepted","client_cmd_id":"$cmdId"}}"""
                    }
                }
                else -> 404 to """{"ok":false,"error":"not_found"}"""
            }
        }

        val tempDir = Files.createTempDirectory("osmat-receipt-parser-").toFile()
        try {
            val secretKey = SecretKeySpec(ByteArray(32) { 0x41 }, "AES")
            val configStore = SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
            configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-receipt")
            val bridge = AndroidCrossDeviceBridge(
                context = null,
                configStore = configStore,
                agentHubClient = AgentHubGatewayClient(configStore = configStore),
                posixShell = EmbeddedPosixShell(workspaceRoot = tempDir),
                shizukuExecutor = null,
                nowPlayingController = null,
            )

            fun invoke(input: JsonObject): Pair<Int, JsonObject> {
                var status = 0
                var body = ""
                val payload = buildJsonObject {
                    put("tool", "pc_control")
                    put("input", input)
                }.toString()
                assertTrue(bridge.tryHandleLoopbackRoute("POST", "/v1/cross-device/invoke", payload) { st, p ->
                    status = st
                    body = p
                })
                return status to json.parseToJsonElement(body).jsonObject
            }

            // dispatch_session -> nested running (200)
            val (stRun, objRun) = invoke(
                buildJsonObject {
                    put("runnerId", "pc-1")
                    put("action", "dispatch_session")
                    put("hubSessionId", "hub-running")
                    put("prompt", "continue task")
                },
            )
            assertEquals(200, stRun)
            assertEquals(true, objRun["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("running", objRun["status"]?.jsonPrimitive?.contentOrNull)

            // dispatch_session -> nested succeeded without client_cmd_id (200)
            val (stSucc, objSucc) = invoke(
                buildJsonObject {
                    put("runnerId", "pc-1")
                    put("action", "dispatch_session")
                    put("hubSessionId", "hub-succeeded")
                    put("prompt", "fast command")
                },
            )
            assertEquals(200, stSucc)
            assertEquals(true, objSucc["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("succeeded", objSucc["status"]?.jsonPrimitive?.contentOrNull)

            // dispatch_session -> nested host_generation_mismatch (409)
            val (stConflict, objConflict) = invoke(
                buildJsonObject {
                    put("runnerId", "pc-1")
                    put("action", "dispatch_session")
                    put("hubSessionId", "hub-conflict")
                    put("prompt", "stale host")
                },
            )
            assertEquals(409, stConflict)
            assertEquals(false, objConflict["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("rejected", objConflict["status"]?.jsonPrimitive?.contentOrNull)
            assertEquals("host_generation_mismatch", objConflict["code"]?.jsonPrimitive?.contentOrNull)
            assertEquals("Host restarted", objConflict["message"]?.jsonPrimitive?.contentOrNull)

            // cancel_session -> nested turn_not_active (409)
            val (stCancelConflict, objCancelConflict) = invoke(
                buildJsonObject {
                    put("runnerId", "pc-1")
                    put("action", "cancel_session")
                    put("hubSessionId", "hub-turn-conflict")
                },
            )
            assertEquals(409, stCancelConflict)
            assertEquals(false, objCancelConflict["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("rejected", objCancelConflict["status"]?.jsonPrimitive?.contentOrNull)
            assertEquals("turn_not_active", objCancelConflict["code"]?.jsonPrimitive?.contentOrNull)

            // cancel_session -> nested failed (400)
            val (stCancelFail, objCancelFail) = invoke(
                buildJsonObject {
                    put("runnerId", "pc-1")
                    put("action", "cancel_session")
                    put("hubSessionId", "hub-failed")
                },
            )
            assertEquals(400, stCancelFail)
            assertEquals(false, objCancelFail["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("failed", objCancelFail["status"]?.jsonPrimitive?.contentOrNull)
            assertEquals("runner_exec_error", objCancelFail["code"]?.jsonPrimitive?.contentOrNull)

            // dispatch_session -> nested indeterminate (502, never ok=true)
            val (stIndet, objIndet) = invoke(
                buildJsonObject {
                    put("runnerId", "pc-1")
                    put("action", "dispatch_session")
                    put("hubSessionId", "hub-indeterminate")
                    put("prompt", "uncertain")
                },
            )
            assertEquals(502, stIndet)
            assertEquals(false, objIndet["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("indeterminate", objIndet["status"]?.jsonPrimitive?.contentOrNull)
            assertEquals("COMMAND_OUTCOME_UNKNOWN", objIndet["code"]?.jsonPrimitive?.contentOrNull)

            // cancel_session -> mismatched client_cmd_id (502 indeterminate)
            val (stMismatch, objMismatch) = invoke(
                buildJsonObject {
                    put("runnerId", "pc-1")
                    put("action", "cancel_session")
                    put("hubSessionId", "hub-mismatch-id")
                },
            )
            assertEquals(502, stMismatch)
            assertEquals(false, objMismatch["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("indeterminate", objMismatch["status"]?.jsonPrimitive?.contentOrNull)
            assertEquals("COMMAND_OUTCOME_UNKNOWN", objMismatch["code"]?.jsonPrimitive?.contentOrNull)

            // dispatch_session (new session) -> includes resolved workspaceId in receipt payload
            val (stNewDispatch, objNewDispatch) = invoke(
                buildJsonObject {
                    put("runnerId", "pc-1")
                    put("action", "dispatch_session")
                    put("workspacePath", "ws-main-0123456789abcdef")
                    put("prompt", "start fresh task")
                },
            )
            assertEquals(200, stNewDispatch)
            assertEquals(true, objNewDispatch["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("accepted", objNewDispatch["status"]?.jsonPrimitive?.contentOrNull)
            assertEquals("ws-main-0123456789abcdef", objNewDispatch["workspaceId"]?.jsonPrimitive?.contentOrNull)
        } finally {
            stopServer()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun normalizesCancelledCanceledAndMixedCaseReceiptsWithWorkspaceIdParity() {
        // 1. cancelled / canceled / mixed-case -> terminal status="cancelled", default code="command_cancelled", HTTP 400
        for (rawStatus in listOf("cancelled", "canceled", "CANCELLED", "CANCELED", "Cancelled", "Canceled")) {
            val out = parse(
                gatewayOk("""{"ok":true,"receipt":{"status":"$rawStatus","client_cmd_id":"cmd-1"}}"""),
                workspaceId = "ws-alpha",
            )
            assertFalse("Status $rawStatus must be terminal failure", out.ok)
            assertEquals(400, out.httpStatus)
            val obj = json.parseToJsonElement(out.bodyJson).jsonObject
            assertEquals(false, obj["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("cancelled", obj["status"]?.jsonPrimitive?.contentOrNull)
            assertEquals("command_cancelled", obj["code"]?.jsonPrimitive?.contentOrNull)
            assertEquals("command_cancelled", obj["message"]?.jsonPrimitive?.contentOrNull)
            assertEquals("ws-alpha", obj["workspaceId"]?.jsonPrimitive?.contentOrNull)
        }

        // 2. cancelled with conflict code -> HTTP 409; explicit code/message preserved
        val cancelConflict = parse(
            gatewayOk("""{"ok":true,"receipt":{"status":"CANCELED","code":"TURN_NOT_ACTIVE","message":"Already stopped"}}"""),
        )
        assertFalse(cancelConflict.ok)
        assertEquals(409, cancelConflict.httpStatus)
        val cancelConflictObj = json.parseToJsonElement(cancelConflict.bodyJson).jsonObject
        assertEquals("cancelled", cancelConflictObj["status"]?.jsonPrimitive?.contentOrNull)
        assertEquals("TURN_NOT_ACTIVE", cancelConflictObj["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals("Already stopped", cancelConflictObj["message"]?.jsonPrimitive?.contentOrNull)
        assertNull(cancelConflictObj["workspaceId"])

        // 3. Mixed-case success and terminal failure statuses normalize to lowercase
        val accepted = parse(gatewayOk("""{"ok":true,"receipt":{"status":"Accepted"}}"""), workspaceId = "  ws-beta  ")
        assertTrue(accepted.ok)
        assertEquals(200, accepted.httpStatus)
        val acceptedObj = json.parseToJsonElement(accepted.bodyJson).jsonObject
        assertEquals("accepted", acceptedObj["status"]?.jsonPrimitive?.contentOrNull)
        assertEquals("ws-beta", acceptedObj["workspaceId"]?.jsonPrimitive?.contentOrNull)

        val queued = parse(gatewayOk("""{"ok":true,"receipt":{"status":"Queued","client_cmd_id":"cmd-1"}}"""), workspaceId = "   ")
        assertTrue(queued.ok)
        val queuedObj = json.parseToJsonElement(queued.bodyJson).jsonObject
        assertEquals("queued", queuedObj["status"]?.jsonPrimitive?.contentOrNull)
        assertNull("Blank workspaceId must be omitted", queuedObj["workspaceId"])

        val failed = parse(gatewayOk("""{"ok":true,"receipt":{"status":"FAILED"}}"""))
        assertFalse(failed.ok)
        assertEquals(400, failed.httpStatus)
        val failedObj = json.parseToJsonElement(failed.bodyJson).jsonObject
        assertEquals("failed", failedObj["status"]?.jsonPrimitive?.contentOrNull)
        assertEquals("command_failed", failedObj["code"]?.jsonPrimitive?.contentOrNull)

        val indet = parse(gatewayOk("""{"ok":true,"receipt":{"status":"INDETERMINATE"}}"""), workspaceId = "ws-gamma")
        assertFalse(indet.ok)
        assertNull(indet.httpStatus)
        val indetObj = json.parseToJsonElement(indet.bodyJson).jsonObject
        assertEquals("indeterminate", indetObj["status"]?.jsonPrimitive?.contentOrNull)
        assertEquals("COMMAND_OUTCOME_UNKNOWN", indetObj["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals("ws-gamma", indetObj["workspaceId"]?.jsonPrimitive?.contentOrNull)
    }
}
