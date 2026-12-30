package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicBoolean
import javax.crypto.spec.SecretKeySpec

class AndroidCrossDeviceErrorDiagnosticsTest {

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

    private fun withBridge(
        handler: (method: String, target: String, body: String) -> Pair<Int, String>,
        block: (AndroidCrossDeviceBridge) -> Unit,
    ) {
        val (server, stopServer) = startMockHub(handler)
        val tempDir: File = Files.createTempDirectory("osmat-xdev-err-diag-").toFile()
        try {
            val secretKey = SecretKeySpec(ByteArray(32) { 0x41 }, "AES")
            val configStore = SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
            configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-diag")
            val bridge = AndroidCrossDeviceBridge(
                context = null,
                configStore = configStore,
                agentHubClient = AgentHubGatewayClient(configStore = configStore),
                posixShell = EmbeddedPosixShell(workspaceRoot = tempDir),
                shizukuExecutor = null,
                nowPlayingController = null,
            )
            block(bridge)
        } finally {
            stopServer()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun systemStatusNormalizesAllNon2xxErrorsAndPreservesLoopbackInvokeStatus() {
        val oversized429 = """{"code":"RATE_LIMITED","error":"rate_limited","message":"${"q".repeat(16_000)}"}"""
        withBridge({ method, target, _ ->
            if (method != "GET") return@withBridge 405 to """{"ok":false}"""
            when (target) {
                "/v3/remote/runners/pc-401/system" ->
                    401 to """{"error":"unauthorized","message":"Gateway token expired."}"""
                "/v3/remote/runners/pc-403/system" ->
                    403 to """{"code":"FORBIDDEN_SCOPE","message":"Missing telemetry scope."}"""
                "/v3/remote/runners/pc-404-default/system" ->
                    404 to """{"error":"HTTP_404","message":"Runner pc-404-default not registered."}"""
                "/v3/remote/runners/pc-404-custom/system" ->
                    404 to """{"code":"DEVICE_NOT_FOUND","error":"device_not_found","message":"Device vanished."}"""
                "/v3/remote/runners/pc-429-big/system" ->
                    429 to oversized429
                "/v3/remote/runners/pc-501/system" ->
                    501 to """{"code":"NOT_IMPLEMENTED","message":"Telemetry disabled on gateway."}"""
                "/v3/remote/runners/pc-503/system" ->
                    503 to "<html>503 Service Unavailable</html>"
                "/v3/remote/runners/pc-504/system" ->
                    504 to """{"code":"GATEWAY_TIMEOUT","message":"Upstream runner timed out."}"""
                else -> 404 to """{"ok":false}"""
            }
        }) { bridge ->
            data class Case(
                val runnerId: String,
                val expectedStatus: Int,
                val expectedCode: String,
                val expectedError: String? = null,
            )

            val cases = listOf(
                Case("pc-401", 401, "unauthorized", "unauthorized"),
                Case("pc-403", 403, "FORBIDDEN_SCOPE", "FORBIDDEN_SCOPE"),
                Case("pc-404-default", 404, "RUNNER_NOT_FOUND"),
                Case("pc-404-custom", 404, "DEVICE_NOT_FOUND", "device_not_found"),
                Case("pc-429-big", 429, "RATE_LIMITED", "rate_limited"),
                Case("pc-501", 501, "UNSUPPORTED_GATEWAY_FEATURE"),
                Case("pc-503", 503, "HTTP_503", "HTTP_503"),
                Case("pc-504", 504, "GATEWAY_TIMEOUT", "GATEWAY_TIMEOUT"),
            )

            for (tc in cases) {
                var invStatus = 0
                var invBody = ""
                assertTrue(
                    bridge.tryHandleLoopbackRoute(
                        "POST",
                        "/v1/cross-device/invoke",
                        """{"tool":"pc_control","input":{"runnerId":"${tc.runnerId}","action":"system_status"}}""",
                    ) { st, body -> invStatus = st; invBody = body },
                )
                assertEquals("HTTP status mismatch for ${tc.runnerId}", tc.expectedStatus, invStatus)
                assertTrue("Error payload must be <= 12_000 chars for ${tc.runnerId} (was ${invBody.length})", invBody.length <= 12_000)

                val obj = json.parseToJsonElement(invBody).jsonObject
                assertEquals(false, obj["ok"]?.jsonPrimitive?.booleanOrNull)
                assertFalse("status must be numeric JSON primitive for ${tc.runnerId}", obj["status"]!!.jsonPrimitive.isString)
                assertEquals(tc.expectedStatus, obj["status"]?.jsonPrimitive?.intOrNull)
                assertEquals(tc.expectedCode, obj["code"]?.jsonPrimitive?.contentOrNull)
                if (tc.expectedError != null) {
                    assertEquals(tc.expectedError, obj["error"]?.jsonPrimitive?.contentOrNull)
                } else {
                    assertTrue(obj["error"]?.jsonPrimitive?.contentOrNull.orEmpty().isNotBlank())
                }
                assertTrue(obj["message"]?.jsonPrimitive?.contentOrNull.orEmpty().isNotBlank())
            }
        }
    }

    @Test
    fun resolveRemoteControlSessionCapturesFallbackSystemErrorsAndPreservesInvokeStatus() {
        val fallbackTriggers = listOf(
            Triple("pc-rc-404", 404, 401 to """{"code":"TOKEN_EXPIRED","message":"Re-authenticate to query /system."}"""),
            Triple("pc-rc-405", 405, 503 to """{"code":"RUNNER_UNREACHABLE","message":"Runner offline during fallback."}"""),
            Triple("pc-rc-501", 501, 404 to """{"code":"RUNNER_NOT_FOUND","message":"Fallback runner missing."}"""),
        )
        withBridge({ method, target, _ ->
            for ((rid, rcStatus, sysResp) in fallbackTriggers) {
                if (method == "POST" && target == "/v3/remote/runners/$rid/remote-control/session") {
                    return@withBridge rcStatus to """{"code":"ROUTE_UNAVAILABLE","message":"Not supported"}"""
                }
                if (method == "GET" && target == "/v3/remote/runners/$rid/system") {
                    return@withBridge sysResp
                }
            }
            404 to """{"ok":false}"""
        }) { bridge ->
            bridge.updateConfig(buildJsonObject { put("reuseRunnerForRemoteControl", true) })

            for ((rid, _, sysResp) in fallbackTriggers) {
                val expectedStatus = sysResp.first
                var invStatus = 0
                var invBody = ""
                assertTrue(
                    bridge.tryHandleLoopbackRoute(
                        "POST",
                        "/v1/cross-device/invoke",
                        """{"tool":"pc_control","input":{"runnerId":"$rid","action":"remote_control_info"}}""",
                    ) { st, body -> invStatus = st; invBody = body },
                )
                assertEquals("Invoke must preserve fallback HTTP status for $rid", expectedStatus, invStatus)

                val plan = json.parseToJsonElement(invBody).jsonObject
                assertEquals(false, plan["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("manual", plan["source"]?.jsonPrimitive?.contentOrNull)
                assertFalse("fallback status must be numeric", plan["status"]!!.jsonPrimitive.isString)
                assertEquals(expectedStatus, plan["status"]?.jsonPrimitive?.intOrNull)
                assertTrue(plan["code"]?.jsonPrimitive?.contentOrNull.orEmpty().isNotBlank())
                assertTrue(plan["message"]?.jsonPrimitive?.contentOrNull.orEmpty().isNotBlank())
            }
        }
    }

    @Test
    fun peersEndpointSurfacesGatewayWarningsAndOmitsWarningWhenHealthy() {
        var sessionsResp: Pair<Int, String> = 200 to """{"runners":[{"runner_id":"pc-1","online":true,"hello":{"device_name":"LabPC"}}]}"""
        var mobileResp: Pair<Int, String> = 200 to """{"nodes":[{"node_id":"phone-1","device_name":"Pixel","online":true}]}"""

        withBridge({ method, target, _ ->
            if (method != "GET") return@withBridge 405 to """{"ok":false}"""
            when (target) {
                "/v3/remote/sessions" -> sessionsResp
                "/v3/remote/mobile-nodes" -> mobileResp
                else -> 404 to """{"ok":false}"""
            }
        }) { bridge ->
            fun fetchPeers(): kotlinx.serialization.json.JsonObject {
                var status = 0
                var body = ""
                assertTrue(bridge.tryHandleLoopbackRoute("GET", "/v1/cross-device/peers", "") { st, b -> status = st; body = b })
                assertEquals(200, status)
                return json.parseToJsonElement(body).jsonObject
            }

            // 1. Both healthy -> ok=true, pcs & phones populated, warning omitted
            val healthy = fetchPeers()
            assertEquals(true, healthy["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(1, healthy["pcs"]!!.jsonArray.size)
            assertEquals(1, healthy["phones"]!!.jsonArray.size)
            assertNull("warning must be omitted when both gateway calls succeed", healthy["warning"])

            // 2a. Sessions fails (500), mobile-nodes succeeds -> partial phones kept + warning attached
            sessionsResp = 500 to """{"code":"SESSIONS_UNAVAILABLE","message":"Sessions backend unavailable."}"""
            val sessionsFailed = fetchPeers()
            assertEquals(true, sessionsFailed["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(0, sessionsFailed["pcs"]!!.jsonArray.size)
            assertEquals(1, sessionsFailed["phones"]!!.jsonArray.size)
            assertEquals("Sessions backend unavailable.", sessionsFailed["warning"]?.jsonPrimitive?.contentOrNull)

            // 2b. Sessions fails (401) -> propagates HTTP 401 directly instead of swallowing into HTTP 200
            sessionsResp = 401 to """{"code":"UNAUTHORIZED","message":"Session token expired."}"""
            var authStatus = 0
            var authBody = ""
            assertTrue(bridge.tryHandleLoopbackRoute("GET", "/v1/cross-device/peers", "") { st, b -> authStatus = st; authBody = b })
            assertEquals(401, authStatus)
            val authObj = json.parseToJsonElement(authBody).jsonObject
            assertEquals(false, authObj["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("Session token expired.", authObj["message"]?.jsonPrimitive?.contentOrNull)

            // 3. Sessions succeeds, mobile-nodes fails (503 with code only) -> partial pcs kept + warning attached
            sessionsResp = 200 to """{"runners":[{"runner_id":"pc-1","online":true,"hello":{"device_name":"LabPC"}}]}"""
            mobileResp = 503 to """{"code":"MOBILE_RELAY_UNAVAILABLE"}"""
            val mobileFailed = fetchPeers()
            assertEquals(true, mobileFailed["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(1, mobileFailed["pcs"]!!.jsonArray.size)
            assertEquals(0, mobileFailed["phones"]!!.jsonArray.size)
            assertEquals("MOBILE_RELAY_UNAVAILABLE", mobileFailed["warning"]?.jsonPrimitive?.contentOrNull)

            // 4. Both fail with plain-text 502 -> deduplicates wrapped message "Bad Gateway"
            sessionsResp = 502 to "Bad Gateway"
            mobileResp = 502 to "Bad Gateway"
            val bothFailedSame = fetchPeers()
            assertEquals(true, bothFailedSame["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(0, bothFailedSame["pcs"]!!.jsonArray.size)
            assertEquals(0, bothFailedSame["phones"]!!.jsonArray.size)
            assertEquals("Bad Gateway", bothFailedSame["warning"]?.jsonPrimitive?.contentOrNull)

            // 5. Empty-body 502 on sessions + distinct error on mobile-nodes -> HTTP_502 fallback + joined warnings
            sessionsResp = 502 to ""
            mobileResp = 503 to """{"error":"MOBILE_RELAY_DOWN"}"""
            val bothFailedDistinct = fetchPeers()
            assertEquals(true, bothFailedDistinct["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("HTTP_502; MOBILE_RELAY_DOWN", bothFailedDistinct["warning"]?.jsonPrimitive?.contentOrNull)
        }
    }

    @Test
    fun oversizedErrorPayloadsAreNormalizedWithinLimitAcrossPcListResolveAndCommandPaths() {
        val oversized429 = """{"code":"RATE_LIMITED","error":"rate_limited","message":"${"e".repeat(16_000)}"}"""
        val oversized409 = buildJsonObject {
            put("code", "HOST_GEN_MISMATCH")
            put("error", "host_generation_mismatch")
            put("message", "\"\\中".repeat(5_500))
        }.toString()
        val onlineSessionsJson = """{"cursor":"7","runners":[{"runner_id":"pc-cmd","online":true,"hello":{"host_generation":"hg-1","workspaces":["ws-main-0123456789abcdef"]}}]}"""
        var sessionsResp: Pair<Int, String> = 429 to oversized429

        withBridge({ method, target, _ ->
            when {
                method == "GET" && target == "/v3/remote/sessions" -> sessionsResp
                method == "POST" && target == "/v3/remote/runners/pc-cmd/commands" -> 409 to oversized409
                else -> 404 to """{"ok":false}"""
            }
        }) { bridge ->
            fun invoke(payloadJson: String): Pair<Int, String> {
                var status = 0
                var body = ""
                assertTrue(
                    bridge.tryHandleLoopbackRoute("POST", "/v1/cross-device/invoke", payloadJson) { st, b ->
                        status = st
                        body = b
                    },
                )
                return status to body
            }

            fun assertBoundedError(
                label: String,
                status: Int,
                body: String,
                expectedStatus: Int,
                expectedCode: String,
                expectedError: String,
            ) {
                assertEquals("HTTP status mismatch for $label", expectedStatus, status)
                assertTrue("$label payload must be <= 12_000 chars (was ${body.length})", body.length <= 12_000)
                val obj = json.parseToJsonElement(body).jsonObject
                assertEquals(false, obj["ok"]?.jsonPrimitive?.booleanOrNull)
                assertFalse("status must be numeric for $label", obj["status"]!!.jsonPrimitive.isString)
                assertEquals(expectedStatus, obj["status"]?.jsonPrimitive?.intOrNull)
                assertEquals(expectedCode, obj["code"]?.jsonPrimitive?.contentOrNull)
                assertEquals(expectedError, obj["error"]?.jsonPrimitive?.contentOrNull)
                assertTrue(obj["message"]?.jsonPrimitive?.contentOrNull.orEmpty().isNotBlank())
            }

            // 1. pc_list_devices with oversized JSON error
            val (listStatus, listBody) = invoke("""{"tool":"pc_list_devices","input":{}}""")
            assertBoundedError("pc_list_devices", listStatus, listBody, 429, "RATE_LIMITED", "rate_limited")

            // 2. resolveOnlineRunnerTarget via dispatch_session & cancel_session with oversized JSON error
            val (dispatchResolveStatus, dispatchResolveBody) = invoke(
                """{"tool":"pc_control","input":{"runnerId":"pc-cmd","action":"dispatch_session","prompt":"hi"}}""",
            )
            assertBoundedError("dispatch_session resolve", dispatchResolveStatus, dispatchResolveBody, 429, "RATE_LIMITED", "rate_limited")

            val (cancelResolveStatus, cancelResolveBody) = invoke(
                """{"tool":"pc_control","input":{"runnerId":"pc-cmd","action":"cancel_session","hubSessionId":"hub-1"}}""",
            )
            assertBoundedError("cancel_session resolve", cancelResolveStatus, cancelResolveBody, 429, "RATE_LIMITED", "rate_limited")

            // 3. pc_list_devices with non-JSON HTML error
            sessionsResp = 503 to "<html><body>${"x".repeat(15_000)}</body></html>"
            val (htmlStatus, htmlBody) = invoke("""{"tool":"pc_list_devices","input":{}}""")
            assertBoundedError("pc_list_devices html", htmlStatus, htmlBody, 503, "HTTP_503", "HTTP_503")

            // 4. submitRunnerCommand non-indeterminate 409 error with oversized escaped/multi-byte JSON
            sessionsResp = 200 to onlineSessionsJson
            val (cmdStatus, cmdBody) = invoke(
                """{"tool":"pc_control","input":{"runnerId":"pc-cmd","action":"dispatch_session","prompt":"run"}}""",
            )
            assertBoundedError("submitRunnerCommand 409", cmdStatus, cmdBody, 409, "HOST_GEN_MISMATCH", "host_generation_mismatch")
        }
    }

    @Test
    fun systemStatusTelemetryBoundsOversizedPayloadsStructurallyAndPreservesNormalPayloads() {
        val normalSystem = """{"hostname":"dev-box","cpuCount":16}"""
        val oversizedAsciiSystem = buildJsonObject {
            put("hostname", "big-ascii")
            put("blob", "a".repeat(16_000))
        }.toString()
        val oversizedEscapedMultibyteSystem = buildJsonObject {
            put("hostname", "big-utf8")
            put("blob", "\"\\中\uD83D\uDE80\n".repeat(4_000))
        }.toString()

        withBridge({ method, target, _ ->
            if (method != "GET") return@withBridge 405 to """{"ok":false}"""
            when (target) {
                "/v3/remote/runners/pc-normal/system" -> 200 to """{"system":$normalSystem}"""
                "/v3/remote/runners/pc-big-ascii/system" -> 200 to """{"system":$oversizedAsciiSystem}"""
                "/v3/remote/runners/pc-big-utf8/system" -> 200 to """{"snapshot":$oversizedEscapedMultibyteSystem}"""
                else -> 404 to """{"ok":false}"""
            }
        }) { bridge ->
            fun invokeSystemStatus(runnerId: String): Pair<Int, String> {
                var status = 0
                var body = ""
                assertTrue(
                    bridge.tryHandleLoopbackRoute(
                        "POST",
                        "/v1/cross-device/invoke",
                        """{"tool":"pc_control","input":{"runnerId":"$runnerId","action":"system_status"}}""",
                    ) { st, b -> status = st; body = b },
                )
                return status to body
            }

            // 1. Normal telemetry <= 12_000 chars returned unwrapped unchanged
            val (normStatus, normBody) = invokeSystemStatus("pc-normal")
            assertEquals(200, normStatus)
            assertEquals(normalSystem, normBody)

            // 2. Oversized ASCII telemetry > 12_000 chars preserves structured fields within limit
            val (asciiStatus, asciiBody) = invokeSystemStatus("pc-big-ascii")
            assertEquals(200, asciiStatus)
            assertTrue("ASCII telemetry must be <= 12_000 chars (was ${asciiBody.length})", asciiBody.length <= 12_000)
            val asciiObj = json.parseToJsonElement(asciiBody).jsonObject
            assertEquals(true, asciiObj["truncated"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(oversizedAsciiSystem.length, asciiObj["originalChars"]?.jsonPrimitive?.intOrNull)
            assertEquals("big-ascii", asciiObj["hostname"]?.jsonPrimitive?.contentOrNull)
            assertTrue(asciiObj["blob"]?.jsonPrimitive?.contentOrNull.orEmpty().isNotEmpty())

            // 3. Oversized escaped + multi-byte + surrogate-pair telemetry stays <= 12_000 chars without dangling surrogate
            val (utf8Status, utf8Body) = invokeSystemStatus("pc-big-utf8")
            assertEquals(200, utf8Status)
            assertTrue("UTF-8 telemetry must be <= 12_000 chars (was ${utf8Body.length})", utf8Body.length <= 12_000)
            val utf8Obj = json.parseToJsonElement(utf8Body).jsonObject
            assertEquals(true, utf8Obj["truncated"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(oversizedEscapedMultibyteSystem.length, utf8Obj["originalChars"]?.jsonPrimitive?.intOrNull)
            assertEquals("big-utf8", utf8Obj["hostname"]?.jsonPrimitive?.contentOrNull)
            val truncatedBlob = utf8Obj["blob"]?.jsonPrimitive?.contentOrNull.orEmpty()
            assertTrue(truncatedBlob.isNotEmpty())
            assertFalse("Truncated blob must not end with a dangling high surrogate", truncatedBlob.last().isHighSurrogate())
        }
    }
}
