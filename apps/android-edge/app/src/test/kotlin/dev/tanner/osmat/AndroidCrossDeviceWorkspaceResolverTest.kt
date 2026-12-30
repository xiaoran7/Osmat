package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
import dev.tanner.osmat.agenthub.AndroidCrossDeviceWorkspaceResolver
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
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
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import javax.crypto.spec.SecretKeySpec

class AndroidCrossDeviceWorkspaceResolverTest {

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
    fun helperRulesMatchDesktopEphemeralAndCanonicalPathNormalization() {
        // Ephemeral workspace IDs and label paths
        assertTrue(AndroidCrossDeviceWorkspaceResolver.isEphemeralRemoteWorkspace("ws-_tmp-123"))
        assertTrue(AndroidCrossDeviceWorkspaceResolver.isEphemeralRemoteWorkspace("ws-.tmp-abc"))
        assertTrue(AndroidCrossDeviceWorkspaceResolver.isEphemeralRemoteWorkspace("ws-agenthub-native-1"))
        assertTrue(AndroidCrossDeviceWorkspaceResolver.isEphemeralRemoteWorkspace("ws-temp-run"))
        assertTrue(AndroidCrossDeviceWorkspaceResolver.isEphemeralRemoteWorkspace("ws-probe-workspace-1"))
        assertTrue(AndroidCrossDeviceWorkspaceResolver.isEphemeralRemoteWorkspace("ws-outputs-9"))
        assertTrue(
            AndroidCrossDeviceWorkspaceResolver.isEphemeralRemoteWorkspace(
                "ws-user-1",
                """C:\Users\example\AppData\Local\Temp\scratch""",
            ),
        )
        assertTrue(
            AndroidCrossDeviceWorkspaceResolver.isEphemeralRemoteWorkspace(
                "ws-user-2",
                "/home/example/.claude/worktrees/exp1",
            ),
        )
        assertTrue(
            AndroidCrossDeviceWorkspaceResolver.isEphemeralRemoteWorkspace(
                "ws-user-3",
                "D:\\work\\_scratch\\demo",
            ),
        )
        assertTrue(
            AndroidCrossDeviceWorkspaceResolver.isEphemeralRemoteWorkspace(
                "ws-user-4",
                "/tmp/e2e-data/case1",
            ),
        )
        assertFalse(
            AndroidCrossDeviceWorkspaceResolver.isEphemeralRemoteWorkspace(
                "ws-osmat-main",
                """D:\Projects\Osmat\""",
            ),
        )

        // Path slash normalization and canonical keys
        assertEquals("D:/Projects/Osmat", AndroidCrossDeviceWorkspaceResolver.normalizePathSlashes("""  D:\Projects\Osmat\  """))
        assertEquals("D:/Projects/Osmat", AndroidCrossDeviceWorkspaceResolver.normalizePathSlashes("D:  Projects//Osmat///"))
        assertEquals("D:/", AndroidCrossDeviceWorkspaceResolver.normalizePathSlashes("D:\\\\"))
        assertEquals("d:/projects/osmat", AndroidCrossDeviceWorkspaceResolver.canonicalWorkspacePathKey("""D:\Projects\Osmat\"""))
        assertEquals("d:/projects/osmat", AndroidCrossDeviceWorkspaceResolver.canonicalWorkspacePathKey("d:/projects/osmat"))
        assertEquals("~/projects/osmat", AndroidCrossDeviceWorkspaceResolver.canonicalWorkspacePathKey("~/Projects/Osmat/"))
        assertEquals("/home/example/Osmat", AndroidCrossDeviceWorkspaceResolver.canonicalWorkspacePathKey("/home/example/Osmat/"))
        assertEquals("", AndroidCrossDeviceWorkspaceResolver.canonicalWorkspacePathKey("."))
        assertEquals("", AndroidCrossDeviceWorkspaceResolver.canonicalWorkspacePathKey("   "))
    }

    @Test
    fun dispatchSessionSkipsEphemeralWorkspacesMatchesWindowsPathsAndUsesTopLevelFallbacks() {
        val recordedCommands = CopyOnWriteArrayList<JsonObject>()
        val sessionsPayload = """
            {
              "cursor": 42,
              "runners": [
                {
                  "runner_id": "pc-mixed",
                  "online": true,
                  "hello": {
                    "host_generation": "hg-mixed",
                    "workspaces": ["ws-_tmp-0000000000000001", "ws-temp-0000000000000002", "ws-appdata-0000000000000003", "ws-osmat_main-0123456789abcdef"],
                    "workspace_labels": {
                      "ws-_tmp-0000000000000001": "D:/tmp/one",
                      "ws-temp-0000000000000002": "D:/tmp/two",
                      "ws-appdata-0000000000000003": "C:\\Users\\example\\AppData\\Local\\Temp\\run1",
                      "ws-osmat_main-0123456789abcdef": "d:/projects/osmat"
                    },
                    "available_agents": [{"id": "osmat", "available": true, "launchable": true}]
                  }
                },
                {
                  "runner_id": "pc-all-ephemeral",
                  "online": true,
                  "hello": {
                    "host_generation": "hg-eph",
                    "workspaces": ["ws-_tmp-0000000000000011", "ws-temp-0000000000000012"],
                    "workspace_labels": {
                      "ws-_tmp-0000000000000011": "C:\\Users\\example\\AppData\\Local\\Temp\\a",
                      "ws-temp-0000000000000012": "C:\\Users\\example\\AppData\\Local\\Temp\\b"
                    }
                  }
                },
                {
                  "id": "pc-toplevel",
                  "online": true,
                  "host_generation": "hg-top",
                  "device_name": "TopLevel-Workstation",
                  "workspaces": ["ws-temp-0000000000000021", "ws-top_proj-0123456789abcdef"],
                  "workspace_labels": {
                    "ws-temp-0000000000000021": "C:/Users/example/AppData/Local/Temp/x",
                    "ws-top_proj-0123456789abcdef": "d:/projects/osmat"
                  },
                  "available_agents": [{"id": "claude", "available": true, "launchable": true}]
                }
              ]
            }
        """.trimIndent()

        val (server, stopServer) = startMockHub { method, target, body ->
            when {
                method == "GET" && target == "/v3/remote/sessions" -> 200 to sessionsPayload
                method == "POST" && target.endsWith("/commands") -> {
                    val obj = json.parseToJsonElement(body).jsonObject
                    recordedCommands.add(obj)
                    val cmdId = obj["client_cmd_id"]?.jsonPrimitive?.contentOrNull.orEmpty()
                    202 to """{"status":"queued","client_cmd_id":"$cmdId"}"""
                }
                else -> 404 to """{"ok":false,"error":"not_found"}"""
            }
        }
        val tempDir = Files.createTempDirectory("osmat-ws-resolver-").toFile()
        try {
            val secretKey = SecretKeySpec(ByteArray(32) { 0x41 }, "AES")
            val configStore = SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
            configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-ws")
            val bridge = AndroidCrossDeviceBridge(
                context = null,
                configStore = configStore,
                agentHubClient = AgentHubGatewayClient(configStore = configStore),
                posixShell = EmbeddedPosixShell(workspaceRoot = tempDir),
                shizukuExecutor = null,
                nowPlayingController = null,
            )

            // 1. Empty workspacePath skips ephemeral workspaces and selects ws-osmat_main-0123456789abcdef
            val (okEmpty, _) = bridge.executePcTool("pc_control", buildJsonObject {
                put("runnerId", "pc-mixed")
                put("action", "dispatch_session")
                put("prompt", "check build")
            })!!
            assertTrue(okEmpty)
            assertEquals("ws-osmat_main-0123456789abcdef", recordedCommands.last()["command"]!!.jsonObject["workspace_path"]?.jsonPrimitive?.contentOrNull)

            // 2. "." workspacePath also skips ephemeral workspaces
            val (okDot, _) = bridge.executePcTool("pc_control", buildJsonObject {
                put("runnerId", "pc-mixed")
                put("action", "dispatch_session")
                put("prompt", "check lint")
                put("workspacePath", ".")
            })!!
            assertTrue(okDot)
            assertEquals("ws-osmat_main-0123456789abcdef", recordedCommands.last()["command"]!!.jsonObject["workspace_path"]?.jsonPrimitive?.contentOrNull)

            // 3. All-ephemeral runner falls back to wsIds.first()
            val (okAllEph, _) = bridge.executePcTool("pc_control", buildJsonObject {
                put("runnerId", "pc-all-ephemeral")
                put("action", "dispatch_session")
                put("prompt", "inspect temp")
            })!!
            assertTrue(okAllEph)
            assertEquals("ws-_tmp-0000000000000011", recordedCommands.last()["command"]!!.jsonObject["workspace_path"]?.jsonPrimitive?.contentOrNull)

            // 4. Explicit Windows path with backslashes, uppercase drive, and trailing separator matches hello label
            val (okWinHello, _) = bridge.executePcTool("pc_control", buildJsonObject {
                put("runnerId", "pc-mixed")
                put("action", "dispatch_session")
                put("prompt", "run tests")
                put("workspacePath", """D:\Projects\Osmat\""")
            })!!
            assertTrue(okWinHello)
            assertEquals("ws-osmat_main-0123456789abcdef", recordedCommands.last()["command"]!!.jsonObject["workspace_path"]?.jsonPrimitive?.contentOrNull)

            // 5. Explicit Windows path matches top-level workspace_labels when hello is absent
            val (okWinTop, _) = bridge.executePcTool("pc_control", buildJsonObject {
                put("runnerId", "pc-toplevel")
                put("action", "dispatch_session")
                put("prompt", "run tests")
                put("workspacePath", """D:\Projects\Osmat\""")
            })!!
            assertTrue(okWinTop)
            assertEquals("ws-top_proj-0123456789abcdef", recordedCommands.last()["command"]!!.jsonObject["workspace_path"]?.jsonPrimitive?.contentOrNull)
            assertEquals("claude", recordedCommands.last()["command"]!!.jsonObject["agent_type"]?.jsonPrimitive?.contentOrNull)

            // 6. pc_list_devices falls back to top-level runner fields when hello is absent
            val (okList, listBody) = bridge.executePcTool("pc_list_devices", buildJsonObject {})!!
            assertTrue(okList)
            val listed = json.parseToJsonElement(listBody).jsonArray
            val topRunner = listed.map { it.jsonObject }.first { it["runnerId"]?.jsonPrimitive?.contentOrNull == "pc-toplevel" }
            assertEquals(true, topRunner["online"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("TopLevel-Workstation", topRunner["device_name"]?.jsonPrimitive?.contentOrNull)
            assertEquals(listOf("ws-temp-0000000000000021", "ws-top_proj-0123456789abcdef"), topRunner["workspaces"]!!.jsonArray.map { it.jsonPrimitive.content })
            assertEquals("d:/projects/osmat", topRunner["workspace_labels"]!!.jsonObject["ws-top_proj-0123456789abcdef"]?.jsonPrimitive?.contentOrNull)
            assertEquals("claude", topRunner["available_agents"]!!.jsonArray.first().jsonObject["id"]?.jsonPrimitive?.contentOrNull)
        } finally {
            stopServer()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun pcListDevicesReturnsInvalidSessionsSnapshotOnMalformed2xxJsonWithoutThrowing() {
        var responseBody = """{"runners": [}"""
        val (server, stopServer) = startMockHub { method, target, _ ->
            if (method == "GET" && target == "/v3/remote/sessions") {
                200 to responseBody
            } else {
                404 to """{"ok":false}"""
            }
        }
        val tempDir = Files.createTempDirectory("osmat-malformed-snap-").toFile()
        try {
            val secretKey = SecretKeySpec(ByteArray(32) { 0x42 }, "AES")
            val configStore = SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
            configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-bad")
            val client = AgentHubGatewayClient(configStore = configStore)
            val bridge = AndroidCrossDeviceBridge(
                context = null,
                configStore = configStore,
                agentHubClient = client,
                posixShell = EmbeddedPosixShell(workspaceRoot = tempDir),
                shizukuExecutor = null,
                nowPlayingController = null,
            )

            // Confirm AgentHubGatewayClient.wrapJsonOrError still keeps zero-DOM fast pass-through for 2xx application/json
            assertEquals(
                responseBody,
                client.wrapJsonOrError(responseBody, ok = true, fallbackCode = "HTTP_200", contentType = "application/json"),
            )

            // 1. Container-shaped malformed 2xx application/json (passes wrapJsonOrError fast path)
            val (ok1, body1) = bridge.executePcTool("pc_list_devices", buildJsonObject {})!!
            assertFalse(ok1)
            assertEquals("INVALID_SESSIONS_SNAPSHOT", json.parseToJsonElement(body1).jsonObject["code"]?.jsonPrimitive?.contentOrNull)

            // 2. Truncated non-container 2xx body is now rejected by AgentHubResponseValidator as HTTP 502 GATEWAY_HTML_INTERSTITIAL
            responseBody = """{"runners":[{"runner_id":"pc-1""""
            val (ok2, body2) = bridge.executePcTool("pc_list_devices", buildJsonObject {})!!
            assertFalse(ok2)
            assertEquals("GATEWAY_HTML_INTERSTITIAL", json.parseToJsonElement(body2).jsonObject["code"]?.jsonPrimitive?.contentOrNull)
        } finally {
            stopServer()
            tempDir.deleteRecursively()
        }
    }
}
