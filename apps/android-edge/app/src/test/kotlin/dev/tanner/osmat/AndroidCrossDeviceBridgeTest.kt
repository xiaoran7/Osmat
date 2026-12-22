package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
import dev.tanner.osmat.keepalive.LoopbackHttpCodec
import dev.tanner.osmat.keepalive.LoopbackV2Routes
import dev.tanner.osmat.keepalive.RemoteWork
import dev.tanner.osmat.keepalive.RemoteWorkMonitor
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.privilege.ShizukuBinderManager
import dev.tanner.osmat.privilege.ShizukuController
import dev.tanner.osmat.privilege.ShizukuStepExecutor
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.runBlocking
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
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import javax.crypto.spec.SecretKeySpec

class AndroidCrossDeviceBridgeTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun armController(controller: ShizukuController) {
        val kp = KeyPairGenerator.getInstance("EC").apply {
            initialize(ECGenParameterSpec("secp256r1"))
        }.generateKeyPair()
        val ch = controller.issueArmChallenge()
        val sig = Signature.getInstance("SHA256withECDSA").run {
            initSign(kp.private)
            update(ch.challengeBytes)
            sign()
        }
        assertTrue(controller.armWithVerifiedSignature(sig, ch.challengeBytes, kp.public))
    }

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
    fun defaultsAllowRemoteDeviceControlFalseAndEnforcesTogglesUnlockAndArmGates() {
        val tempDir = Files.createTempDirectory("osmat-android-xdev-").toFile()
        try {
            var locked = false
            val controller = ShizukuController(isKeyguardLockedProvider = { locked })
            val backend = object : ShizukuStepExecutor.StepBackend {
                override fun refreshStatus() = ShizukuBinderManager.ShizukuStatusSnapshot(
                    installed = true, binderAlive = true, version = 13, uid = 2000,
                    privilegeMode = "adb_shell", permissionGranted = true, serviceBound = true,
                    armed = controller.isArmed, armMode = controller.armMode, keyguardLocked = locked,
                    virtualDisplayId = null, lastError = null,
                )
                override suspend fun dumpUiXml(displayId: Int) = ShizukuBinderManager.ShizukuXmlDumpResult(
                    xml = """<hierarchy><node text="首页" package="com.example.safe" clickable="true" enabled="true" bounds="[0,0][200,200]" /></hierarchy>""",
                )
                override suspend fun captureScreenshotBytes(displayId: Int) = ByteArray(0)
                override suspend fun exec(argv: List<String>, timeoutMs: Long, idempotent: Boolean) =
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                override suspend fun setClipboardText(text: String) = true
                override fun resolveLaunchComponent(query: String) = null
                override fun displaySize(displayId: Int) = 1080 to 2400
            }
            val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)
            val secretKey = SecretKeySpec(ByteArray(32) { 0x33 }, "AES")
            val configStore = SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
            val ahClient = AgentHubGatewayClient(configStore = configStore)
            val shell = EmbeddedPosixShell(workspaceRoot = tempDir)
            val bridge = AndroidCrossDeviceBridge(
                context = null,
                configStore = configStore,
                agentHubClient = ahClient,
                posixShell = shell,
                shizukuExecutor = executor,
                nowPlayingController = null,
            )

            // Default: allowRemoteDeviceControl MUST be false (strict manual opt-in!)
            assertFalse(bridge.getConfig().allowRemoteDeviceControl)
            val defaultBlocked = bridge.executeIncomingPhoneCommand("observe", buildJsonObject {})
            assertEquals(false, defaultBlocked["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("REMOTE_DEVICE_CONTROL_DISABLED", defaultBlocked["code"]?.jsonPrimitive?.content)

            // PC control tools default ON
            val enabledSpecs = bridge.buildPcControlToolSpecs()
            assertEquals(listOf("pc_list_devices", "pc_control"), enabledSpecs.map { it.name })

            // Disable PC control tools -> omitted from specs and blocked
            bridge.updateConfig(buildJsonObject { put("enablePcControlTools", false) })
            assertTrue(bridge.buildPcControlToolSpecs().isEmpty())
            val pcBlocked = bridge.executePcTool("pc_list_devices", buildJsonObject {})
            assertFalse(pcBlocked!!.first)
            assertTrue(pcBlocked.second.contains("CROSS_DEVICE_TOOL_DISABLED"))

            // Opt in allowRemoteDeviceControl = true -> locked phone still rejects observe & termux_exec
            bridge.updateConfig(buildJsonObject { put("allowRemoteDeviceControl", true) })
            locked = true
            val lockedObs = bridge.executeIncomingPhoneCommand("observe", buildJsonObject {})
            assertEquals("USER_UNLOCK_REQUIRED", lockedObs["code"]?.jsonPrimitive?.content)
            val lockedTermux = bridge.executeIncomingPhoneCommand("termux_exec", buildJsonObject { put("command", "echo hi") })
            assertEquals("USER_UNLOCK_REQUIRED", lockedTermux["code"]?.jsonPrimitive?.content)

            // Unlocked but disarmed -> termux_exec MUST fail closed with SHIZUKU_ARM_REQUIRED
            locked = false
            val unarmedTermux = bridge.executeIncomingPhoneCommand("termux_exec", buildJsonObject { put("command", "echo hi") })
            assertEquals(false, unarmedTermux["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("SHIZUKU_ARM_REQUIRED", unarmedTermux["code"]?.jsonPrimitive?.content)

            // Unlocked + armed -> observe succeeds and termux_exec clears all security gates into EmbeddedPosixShell
            armController(controller)
            val unlockedObs = bridge.executeIncomingPhoneCommand("observe", buildJsonObject {})
            assertEquals(true, unlockedObs["ok"]?.jsonPrimitive?.booleanOrNull)
            val armedTermux = bridge.executeIncomingPhoneCommand("termux_exec", buildJsonObject { put("command", "echo ok_armed") })
            assertEquals(EmbeddedPosixShell.ENGINE_EMBEDDED_TERMUX, armedTermux["engine"]?.jsonPrimitive?.contentOrNull)
            assertFalse(armedTermux["code"]?.jsonPrimitive?.contentOrNull in setOf("REMOTE_DEVICE_CONTROL_DISABLED", "USER_UNLOCK_REQUIRED", "SHIZUKU_ARM_REQUIRED"))
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun cashierHardFenceStripsScreenshotAndRedactsScreenInExecutorAndBridge() = runBlocking {
        val tempDir = Files.createTempDirectory("osmat-fence-redact-").toFile()
        try {
            val screenshotCalls = AtomicInteger(0)
            val controller = ShizukuController(isKeyguardLockedProvider = { false })
            val paymentXml = """
                <hierarchy>
                  <node text="立即支付 ¥9999.00" class="android.widget.Button" package="com.jingdong.app.mall" clickable="true" enabled="true" bounds="[100,1800][980,1920]" />
                  <node text="输入6位支付密码" password="true" class="android.widget.EditText" package="com.jingdong.app.mall" enabled="true" bounds="[100,900][980,1020]" />
                </hierarchy>
            """.trimIndent()
            val backend = object : ShizukuStepExecutor.StepBackend {
                override fun refreshStatus() = ShizukuBinderManager.ShizukuStatusSnapshot(
                    installed = true, binderAlive = true, version = 13, uid = 2000,
                    privilegeMode = "adb_shell", permissionGranted = true, serviceBound = true,
                    armed = controller.isArmed, armMode = controller.armMode, keyguardLocked = false,
                    virtualDisplayId = null, lastError = null,
                )
                override suspend fun dumpUiXml(displayId: Int) = ShizukuBinderManager.ShizukuXmlDumpResult(xml = paymentXml)
                override suspend fun captureScreenshotBytes(displayId: Int): ByteArray {
                    screenshotCalls.incrementAndGet()
                    return byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0x11, 0x22)
                }
                override suspend fun exec(argv: List<String>, timeoutMs: Long, idempotent: Boolean) =
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "")
                override suspend fun setClipboardText(text: String) = true
                override fun resolveLaunchComponent(query: String) = null
                override fun displaySize(displayId: Int) = 1080 to 2400
            }
            val executor = ShizukuStepExecutor(context = null, backend = backend, controller = controller, settleDelayMs = 0L)
            val obs = executor.observeScreen(includeScreenshot = true)
            assertEquals(false, obs["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("CASHIER_HARD_FENCE_BLOCKED", obs["code"]?.jsonPrimitive?.contentOrNull)
            assertEquals(true, obs["fenceBlocked"]?.jsonPrimitive?.booleanOrNull)
            assertTrue(obs["fenceReason"]?.jsonPrimitive?.contentOrNull.orEmpty().isNotBlank())
            assertEquals("com.jingdong.app.mall", obs["activePackage"]?.jsonPrimitive?.contentOrNull)
            assertNull("CashierHardFence must strip screenshotBase64", obs["screenshotBase64"])
            assertNull("CashierHardFence must strip screenshotSha256", obs["screenshotSha256"])
            assertEquals("Screenshot must never be captured on fenced screen", 0, screenshotCalls.get())
            val screen = obs["screen"]!!.jsonObject
            assertEquals(0, screen["elements"]!!.jsonArray.size)
            assertEquals(ShizukuStepExecutor.REDACTED_FENCE_PREVIEW, screen["textPreview"]?.jsonPrimitive?.contentOrNull)
            assertFalse("Sensitive payment text must not leak", screen.toString().contains("9999"))

            // Also verify via AndroidCrossDeviceBridge incoming observe command
            val secretKey = SecretKeySpec(ByteArray(32) { 0x34 }, "AES")
            val configStore = SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
            val bridge = AndroidCrossDeviceBridge(
                context = null,
                configStore = configStore,
                agentHubClient = AgentHubGatewayClient(configStore = configStore),
                posixShell = EmbeddedPosixShell(workspaceRoot = tempDir),
                shizukuExecutor = executor,
                nowPlayingController = null,
            )
            bridge.updateConfig(buildJsonObject { put("allowRemoteDeviceControl", true) })
            val remoteObs = bridge.executeIncomingPhoneCommand("observe", buildJsonObject { put("includeScreenshot", true) })
            assertEquals(false, remoteObs["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(true, remoteObs["fenceBlocked"]?.jsonPrimitive?.booleanOrNull)
            assertNull(remoteObs["screenshotBase64"])
            assertEquals(0, remoteObs["screen"]!!.jsonObject["elements"]!!.jsonArray.size)
            assertEquals(ShizukuStepExecutor.REDACTED_FENCE_PREVIEW, remoteObs["screen"]!!.jsonObject["textPreview"]?.jsonPrimitive?.contentOrNull)
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun pcControlProtocolParityPeersLoopbackInvokeAndNullPollSafety() {
        val recordedCommands = CopyOnWriteArrayList<JsonObject>()
        val recordedPaths = CopyOnWriteArrayList<String>()
        val recordedMobileResults = CopyOnWriteArrayList<JsonObject>()

        val (server, stopServer) = startMockHub { method, target, body ->
            recordedPaths.add("$method $target")
            when {
                method == "GET" && target == "/v3/remote/sessions" -> 200 to """
                    {
                      "runners": [
                        {
                          "runner_id": "pc-1",
                          "online": true,
                          "hello": {
                            "device_name": "Workstation-Alpha",
                            "host_generation": "hg-99",
                            "workspaces": ["ws-alpha", "ws-beta"],
                            "workspace_labels": {"ws-alpha": "D:/ProjA", "ws-beta": "D:/ProjB"}
                          }
                        },
                        {
                          "runner_id": "pc-no-gen",
                          "online": true,
                          "hello": {
                            "device_name": "MissingGenBox",
                            "workspaces": ["ws-1"]
                          }
                        },
                        {
                          "runner_id": "pc-no-ws",
                          "online": true,
                          "hello": {
                            "device_name": "EmptyWsBox",
                            "host_generation": "hg-2",
                            "workspaces": []
                          }
                        }
                      ],
                      "sessions": []
                    }
                """.trimIndent()
                method == "GET" && target == "/v3/remote/mobile-nodes" -> 200 to """
                    {"nodes":[{"node_id":"phone-9","device_name":"Pixel 9","online":true,"capabilities":["observe","media"]}]}
                """.trimIndent()
                method == "GET" && target == "/v3/remote/runners/pc-1/system" -> 200 to """
                    {"ok":true,"system":{"cpu":{"usagePercent":17},"mem":{"usedGb":8}}}
                """.trimIndent()
                method == "GET" && target == "/v3/remote/runners/pc-404/system" -> 404 to """{"error":"not_found"}"""
                method == "GET" && target == "/v3/remote/sessions/pc-1/hub-1/replies?after=5" ->
                    200 to """{"cursor":6,"state":"idle","replies":[{"text":"verified"}]}"""
                method == "GET" && target == "/v3/remote/sessions/pc-1/hub-1/replies?after=5&commandId=cmd-1" ->
                    200 to """{"cursor":5,"commandId":"cmd-1","status":"rejected","code":"busy","replies":[]}"""
                method == "GET" && target == "/v3/remote/sessions/pc-1/hub-1/replies?after=5&commandId=cmd-2" ->
                    200 to """{"cursor":6,"state":"idle","replies":[]}"""
                method == "POST" && target == "/v3/remote/runners/pc-1/commands" -> {
                    val command = json.parseToJsonElement(body).jsonObject
                    recordedCommands.add(command)
                    when (command["hub_session_id"]?.jsonPrimitive?.content) {
                        "unknown" -> 202 to """{"status":"queued","client_cmd_id":"wrong"}"""
                        "timeout" -> 504 to """{"error":"gateway_timeout"}"""
                        else -> 202 to """{"status":"queued","client_cmd_id":${command["client_cmd_id"]}}"""
                    }
                }
                method == "POST" && target.endsWith("/result") -> {
                    recordedMobileResults.add(json.parseToJsonElement(body).jsonObject)
                    200 to """{"ok":true}"""
                }
                else -> 404 to """{"ok":false,"error":"not_found"}"""
            }
        }

        val tempDir = Files.createTempDirectory("osmat-xdev-proto-").toFile()
        try {
            val secretKey = SecretKeySpec(ByteArray(32) { 0x35 }, "AES")
            val configStore = SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
            configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-xdev")
            val bridge = AndroidCrossDeviceBridge(
                context = null,
                configStore = configStore,
                agentHubClient = AgentHubGatewayClient(configStore = configStore),
                posixShell = EmbeddedPosixShell(workspaceRoot = tempDir),
                shizukuExecutor = null,
                nowPlayingController = null,
            )

            // 1. New session dispatch_session -> connect + mode=create + resolved ws-* ID + initial_prompt.text
            val (okNew, receipt) = bridge.executePcTool(
                "pc_control",
                buildJsonObject {
                    put("runnerId", "pc-1")
                    put("action", "dispatch_session")
                    put("prompt", "run unit tests")
                    put("workspacePath", "D:/ProjB")
                    put("agent", "codex")
                },
            )!!
            assertTrue(okNew)
            val newCmdEnvelope = recordedCommands[0]
            val queued = json.parseToJsonElement(receipt).jsonObject
            assertEquals(newCmdEnvelope["hub_session_id"], queued["hubSessionId"])
            assertEquals(newCmdEnvelope["client_cmd_id"], queued["commandId"])
            assertEquals("queued", queued["status"]?.jsonPrimitive?.content)
            assertFalse("accepted" in queued)
            fun readCommand(commandId: String) = bridge.executePcTool("pc_control", buildJsonObject {
                put("runnerId", "pc-1")
                put("action", "read_session")
                put("hubSessionId", "hub-1")
                put("commandId", commandId)
                put("after", 5)
            })!!
            assertTrue(readCommand("cmd-1").second.contains("rejected"))
            assertFalse(readCommand("cmd-2").first)
            val (readOk, reply) = bridge.executePcTool("pc_control", buildJsonObject {
                put("runnerId", "pc-1")
                put("action", "read_session")
                put("hubSessionId", "hub-1")
                put("after", 5)
            })!!
            assertTrue(readOk && reply.contains("verified"))
            assertEquals(1, recordedCommands.size)
            assertEquals("hg-99", newCmdEnvelope["host_generation"]?.jsonPrimitive?.contentOrNull)
            val newCmd = newCmdEnvelope["command"]!!.jsonObject
            assertEquals("connect", newCmd["action"]?.jsonPrimitive?.contentOrNull)
            assertEquals("create", newCmd["mode"]?.jsonPrimitive?.contentOrNull)
            assertEquals("ws-beta", newCmd["workspace_path"]?.jsonPrimitive?.contentOrNull)
            assertEquals("codex", newCmd["agent_type"]?.jsonPrimitive?.contentOrNull)
            assertEquals("run unit tests", newCmd["initial_prompt"]!!.jsonObject["text"]?.jsonPrimitive?.contentOrNull)

            // 2. Existing hubSessionId -> send_prompt with text + acquire_control=true
            val (okCont, _) = bridge.executePcTool(
                "pc_control",
                buildJsonObject {
                    put("runnerId", "pc-1")
                    put("action", "dispatch_session")
                    put("hubSessionId", "hub-existing-1")
                    put("prompt", "summarize diff")
                },
            )!!
            assertTrue(okCont)
            val contEnvelope = recordedCommands[1]
            assertEquals("hub-existing-1", contEnvelope["hub_session_id"]?.jsonPrimitive?.contentOrNull)
            val contCmd = contEnvelope["command"]!!.jsonObject
            assertEquals("send_prompt", contCmd["action"]?.jsonPrimitive?.contentOrNull)
            assertEquals("summarize diff", contCmd["text"]?.jsonPrimitive?.contentOrNull)
            assertEquals(true, contCmd["acquire_control"]?.jsonPrimitive?.booleanOrNull)
            for (hub in listOf("unknown", "timeout")) {
                val unknown = bridge.executePcTool("pc_control", buildJsonObject {
                    put("runnerId", "pc-1")
                    put("action", "dispatch_session")
                    put("hubSessionId", hub)
                    put("prompt", "check")
                })!!
                assertFalse(unknown.first)
                val outcome = json.parseToJsonElement(unknown.second).jsonObject
                assertEquals("indeterminate", outcome["status"]?.jsonPrimitive?.content)
                assertEquals(recordedCommands.last()["client_cmd_id"], outcome["commandId"])
            }
            assertEquals(4, recordedCommands.size)

            // 3. Missing host_generation -> FAIL CLOSED with MISSING_HOST_GENERATION (never gen-1)
            val (okNoGen, bodyNoGen) = bridge.executePcTool(
                "pc_control",
                buildJsonObject {
                    put("runnerId", "pc-no-gen")
                    put("action", "dispatch_session")
                    put("prompt", "hello")
                },
            )!!
            assertFalse(okNoGen)
            assertTrue(bodyNoGen.contains("MISSING_HOST_GENERATION"))

            // 4. Empty workspaces -> fail clearly with NO_AUTHORIZED_WORKSPACE; invalid workspace -> INVALID_WORKSPACE
            val (okNoWs, bodyNoWs) = bridge.executePcTool(
                "pc_control",
                buildJsonObject { put("runnerId", "pc-no-ws"); put("action", "dispatch_session"); put("prompt", "hi") },
            )!!
            assertFalse(okNoWs)
            assertTrue(bodyNoWs.contains("NO_AUTHORIZED_WORKSPACE"))

            val (okBadWs, bodyBadWs) = bridge.executePcTool(
                "pc_control",
                buildJsonObject { put("runnerId", "pc-1"); put("action", "dispatch_session"); put("prompt", "hi"); put("workspacePath", "ws-nope") },
            )!!
            assertFalse(okBadWs)
            assertTrue(bodyBadWs.contains("INVALID_WORKSPACE"))

            // 5. Telemetry endpoint uses /system (NOT /system-status), unwraps system, and returns UNSUPPORTED_GATEWAY_FEATURE on 404
            val (okSys, bodySys) = bridge.executePcTool(
                "pc_control",
                buildJsonObject { put("runnerId", "pc-1"); put("action", "system_status") },
            )!!
            assertTrue(okSys)
            assertTrue(bodySys.contains("\"usagePercent\":17"))
            assertTrue(recordedPaths.any { it == "GET /v3/remote/runners/pc-1/system" })
            assertFalse(recordedPaths.any { it.contains("system-status") })

            val (okSys404, bodySys404) = bridge.executePcTool(
                "pc_control",
                buildJsonObject { put("runnerId", "pc-404"); put("action", "system_status") },
            )!!
            assertFalse(okSys404)
            assertTrue(bodySys404.contains("UNSUPPORTED_GATEWAY_FEATURE"))

            // 6. GET /v1/cross-device/peers reads hello.device_name AND queries /v3/remote/mobile-nodes
            var peersStatus = 0
            var peersBody = ""
            assertTrue(bridge.tryHandleLoopbackRoute("GET", "/v1/cross-device/peers", "") { st, p -> peersStatus = st; peersBody = p })
            assertEquals(200, peersStatus)
            val peersObj = json.parseToJsonElement(peersBody).jsonObject
            assertEquals("Workstation-Alpha", peersObj["pcs"]!!.jsonArray.first().jsonObject["name"]?.jsonPrimitive?.contentOrNull)
            assertEquals("phone-9", peersObj["phones"]!!.jsonArray.first().jsonObject["id"]?.jsonPrimitive?.contentOrNull)

            // 7. POST /v1/cross-device/invoke parity (200 ok, 400 bad params, 403 disabled)
            var invStatus = 0
            var invBody = ""
            assertTrue(bridge.tryHandleLoopbackRoute("POST", "/v1/cross-device/invoke", """{"tool":"pc_list_devices","input":{}}""") { st, p -> invStatus = st; invBody = p })
            assertEquals(200, invStatus)
            assertTrue(invBody.contains("pc-1"))

            assertTrue(bridge.tryHandleLoopbackRoute("POST", "/v1/cross-device/invoke", """{"tool":"pc_control","input":{"action":"system_status"}}""") { st, p -> invStatus = st; invBody = p })
            assertEquals(400, invStatus)
            assertTrue(invBody.contains("MISSING_RUNNER_ID"))

            assertTrue(bridge.tryHandleLoopbackRoute("POST", "/v1/cross-device/invoke", """{"tool":""}""") { st, p -> invStatus = st; invBody = p })
            assertEquals(400, invStatus)

            bridge.updateConfig(buildJsonObject { put("enablePcControlTools", false) })
            assertTrue(bridge.tryHandleLoopbackRoute("POST", "/v1/cross-device/invoke", """{"tool":"pc_list_devices","input":{}}""") { st, p -> invStatus = st; invBody = p })
            assertEquals(403, invStatus)
            assertTrue(invBody.contains("CROSS_DEVICE_TOOL_DISABLED"))

            // 8. JSON {"command": null} poll safety & structured error result POST
            assertFalse(bridge.handlePollBody("""{"command": null}""", "phone-1", inline = true))
            assertTrue(bridge.handlePollBody("""{"command":{"command_id":"cmd-99","action":""}}""", "phone-1", inline = true))
            assertEquals(1, recordedMobileResults.size)
            assertEquals("cmd-99", recordedMobileResults[0]["command_id"]?.jsonPrimitive?.contentOrNull)
            assertEquals("ACTION_REQUIRED", recordedMobileResults[0]["result"]!!.jsonObject["code"]?.jsonPrimitive?.contentOrNull)
        } finally {
            stopServer()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun remoteControlResolverSanitizesUrlsBlocksThirdPartyAndRespectsReuseToggle() {
        val requests = AtomicInteger(0)
        val (server, stopServer) = startMockHub { method, target, _ ->
            requests.incrementAndGet()
            if (method == "POST" && target == "/v3/remote/runners/pc-1/remote-control/session") {
                200 to """
                    {
                      "device_code": "123-456-789",
                      "tailnet_coord_url": "http://user:pass@100.64.0.42:8080/coord?secret=1#hash",
                      "tailnet_relay_url": "http://100.evil.com:9000/spoof",
                      "public_coord_url": "https://relay.openuu.org/blocked",
                      "public_relay_url": "wss://tok:sec@rc.example.com/relay?x=1#frag",
                      "coord_url": "https://rc.example.com/coord?a=b#c",
                      "relay_url": "https://relay.iroh.network/bad",
                      "host_running": true
                    }
                """.trimIndent()
            } else {
                404 to """{"ok":false}"""
            }
        }
        val tempDir = Files.createTempDirectory("osmat-rc-sanitize-").toFile()
        try {
            val secretKey = SecretKeySpec(ByteArray(32) { 0x36 }, "AES")
            val configStore = SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
            configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-rc")
            val bridge = AndroidCrossDeviceBridge(
                context = null,
                configStore = configStore,
                agentHubClient = AgentHubGatewayClient(configStore = configStore),
                posixShell = EmbeddedPosixShell(workspaceRoot = tempDir),
                shizukuExecutor = null,
                nowPlayingController = null,
            )

            // 1. Short-circuit to manual plan when reuseRunnerForRemoteControl = false
            bridge.updateConfig(buildJsonObject { put("reuseRunnerForRemoteControl", false) })
            val (okDisabled, rawDisabled) = bridge.executePcTool(
                "pc_control",
                buildJsonObject { put("runnerId", "pc-1"); put("action", "remote_control_info") },
            )!!
            assertFalse("pc_control(remote_control_info) must return ok=false when manual/unresolved", okDisabled)
            assertEquals("manual", json.parseToJsonElement(rawDisabled).jsonObject["source"]?.jsonPrimitive?.contentOrNull)
            assertEquals("Must not hit network when reuseRunnerForRemoteControl=false", 0, requests.get())

            // 2. Enable reuseRunnerForRemoteControl = true -> verify strict URL sanitization
            bridge.updateConfig(buildJsonObject { put("reuseRunnerForRemoteControl", true) })
            val (okEnabled, rawEnabled) = bridge.executePcTool(
                "pc_control",
                buildJsonObject { put("runnerId", "pc-1"); put("action", "remote_control_info") },
            )!!
            assertTrue(okEnabled)
            val plan = json.parseToJsonElement(rawEnabled).jsonObject
            assertEquals("123456789", plan["deviceCode"]?.jsonPrimitive?.contentOrNull)
            assertEquals("http://100.64.0.42:8080/coord", plan["tailnetCoordUrl"]?.jsonPrimitive?.contentOrNull)
            assertEquals("Spoofed 100.evil.com must be rejected", "", plan["tailnetRelayUrl"]?.jsonPrimitive?.contentOrNull)
            assertEquals("Blocked openuu.org skipped; clean coord_url kept", "https://rc.example.com/coord", plan["publicCoordUrl"]?.jsonPrimitive?.contentOrNull)
            assertEquals("wss://rc.example.com/relay", plan["publicRelayUrl"]?.jsonPrimitive?.contentOrNull)
        } finally {
            stopServer()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun sameOriginLoginReplacesCredentialsAtomicallyAndTearsDownAccountScopedState() {
        val observedAuth = CopyOnWriteArrayList<Pair<String?, String?>>()
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val alive = AtomicBoolean(true)
        val thread = Thread {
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
                        val lines = headerBuf.toString().split("\r\n")
                        val parts = lines.firstOrNull().orEmpty().split(' ')
                        val method = parts.getOrNull(0).orEmpty()
                        val target = parts.getOrNull(1).orEmpty()
                        val headers = lines.drop(1).mapNotNull { line ->
                            val idx = line.indexOf(':')
                            if (idx <= 0) null else line.substring(0, idx).trim().lowercase() to line.substring(idx + 1).trim()
                        }.toMap()
                        val contentLen = headers["content-length"]?.toIntOrNull() ?: 0
                        val bodyBytes = ByteArray(contentLen)
                        var off = 0
                        while (off < contentLen) {
                            val n = ins.read(bodyBytes, off, contentLen - off)
                            if (n <= 0) break
                            off += n
                        }
                        val body = String(bodyBytes, StandardCharsets.UTF_8)
                        val (status, extraHdr, respBody) = when {
                            method == "POST" && target == "/v1/auth/login" && body.contains("acct-a@example.test") ->
                                Triple(200, "", """{"ok":true,"token":"tok-account-A","user":{"id":"usr-a","email":"acct-a@example.test"}}""")
                            method == "POST" && target == "/v1/auth/login" ->
                                Triple(200, "Set-Cookie: agent_pulse_session=cookie-account-B; Path=/; HttpOnly\r\n", """{"ok":true,"user":{"id":"usr-b","email":"acct-b@example.test"}}""")
                            method == "GET" && target == "/v3/remote/sessions" -> {
                                observedAuth.add(headers["authorization"] to headers["cookie"])
                                Triple(200, "", """{"ok":true,"runners":[],"sessions":[]}""")
                            }
                            else -> Triple(404, "", """{"ok":false}""")
                        }
                        val bytes = respBody.toByteArray(StandardCharsets.UTF_8)
                        val hdr = "HTTP/1.1 $status OK\r\nContent-Type: application/json; charset=utf-8\r\n" +
                            extraHdr + "Content-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
                        s.getOutputStream().apply { write(hdr.toByteArray(StandardCharsets.UTF_8)); write(bytes); flush() }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        val tempDir = Files.createTempDirectory("osmat-android-acct-iso-").toFile()
        try {
            val secretKey = SecretKeySpec(ByteArray(32) { 0x37 }, "AES")
            val configStore = SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
            val ahClient = AgentHubGatewayClient(configStore = configStore)
            val shell = EmbeddedPosixShell(workspaceRoot = tempDir)
            val shizukuManager = ShizukuBinderManager(context = null)
            val noopBackend = object : ShizukuStepExecutor.StepBackend {
                override fun refreshStatus() = shizukuManager.refreshState()
                override suspend fun dumpUiXml(displayId: Int) = ShizukuBinderManager.ShizukuXmlDumpResult(xml = "<hierarchy/>")
                override suspend fun captureScreenshotBytes(displayId: Int) = ByteArray(0)
                override suspend fun exec(argv: List<String>, timeoutMs: Long, idempotent: Boolean) =
                    ShizukuBinderManager.ShizukuExecResult(0, stdout = "")
                override suspend fun setClipboardText(text: String) = true
                override fun resolveLaunchComponent(query: String) = null
                override fun displaySize(displayId: Int) = 1080 to 2400
            }
            val shizukuExecutor = ShizukuStepExecutor(context = null, backend = noopBackend, controller = shizukuManager.controller, settleDelayMs = 0L)
            val bridge = AndroidCrossDeviceBridge(null, configStore, ahClient, shell, shizukuExecutor, null)
            val monitor = RemoteWorkMonitor(onChange = {}, onFinish = {})
            val routes = LoopbackV2Routes(
                context = null, json = json, configStore = configStore, posixShell = shell,
                shizukuManager = shizukuManager, shizukuExecutor = shizukuExecutor,
                nowPlayingController = null, agentHubClient = ahClient,
                crossDeviceBridge = bridge, onAccountStateReset = { monitor.clearWatching() },
            )
            val gwUrl = "http://127.0.0.1:${server.localPort}"

            fun invokeRoute(method: String, path: String, body: String): String {
                val out = java.io.ByteArrayOutputStream()
                val req = LoopbackHttpCodec.ParsedHttpRequest(method, path, emptyMap(), emptyMap(), body)
                val handled = routes.tryHandle(java.net.Socket(), req, emptyMap(), out, "127.0.0.1", 4391, false)
                assertTrue("Expected route $method $path to be handled", handled)
                return out.toString(StandardCharsets.UTF_8.name())
            }

            // 1. Login as Account A (Bearer token)
            invokeRoute("POST", "/v1/agenthub/login", """{"baseUrl":"$gwUrl","email":"acct-a@example.test","password":"pw-a"}""")
            assertEquals("tok-account-A", configStore.getAgentHubConfig().token)
            assertEquals("", configStore.getAgentHubConfig().cookie)
            assertEquals("usr-a", configStore.getAgentHubConfig().accountId)

            // Seed Account A remote work watch + StoredContext.pcSessions
            monitor.update(RemoteWork(runnerId = "pc-a", hubSessionId = "hub-a", startedAtMs = 1_000L, state = "running", start = true))
            assertTrue(monitor.visibleWork().isNotEmpty())
            configStore.upsertSession(
                SecureConfigStore.StoredSessionRecord(
                    id = "s-1", title = "Delegation",
                    messages = listOf(
                        SecureConfigStore.StoredSessionMessage(
                            role = "compaction", content = "summary",
                            checkpointContext = SecureConfigStore.StoredContext(
                                initialRequest = "check",
                                pcSessions = listOf(
                                    buildJsonObject { put("runnerId", "pc-a"); put("hubSessionId", "hub-a"); put("after", 4); put("accountScope", "usr-a") },
                                    buildJsonObject { put("runnerId", "pc-b"); put("hubSessionId", "hub-b"); put("after", 2); put("accountScope", "usr-b") },
                                ),
                            ),
                        ),
                    ),
                ),
            )
            val genBeforeSwitch = bridge.relayResetGeneration()

            // 2. Same-origin login as Account B (Cookie) -> replaces token atomically, clears watch, prunes Account A pcSessions, resets relay
            invokeRoute("POST", "/v1/agenthub/login", """{"baseUrl":"$gwUrl","email":"acct-b@example.test","password":"pw-b"}""")
            val cfgB = configStore.getAgentHubConfig()
            assertEquals("", cfgB.token)
            assertEquals("agent_pulse_session=cookie-account-B", cfgB.cookie)
            assertEquals("usr-b", cfgB.accountId)
            assertTrue("RemoteWorkMonitor.watching must clear on account switch", monitor.visibleWork().isEmpty())
            assertTrue("MobileNodeRelayWorker generation must advance on account switch", bridge.relayResetGeneration() > genBeforeSwitch)
            val remainingPc = configStore.getSession("s-1")!!.messages.first().checkpointContext!!.pcSessions
            assertEquals(1, remainingPc.size)
            assertEquals("hub-b", remainingPc.first()["hubSessionId"]?.jsonPrimitive?.contentOrNull)

            // Subsequent request sends ONLY Cookie, zero leaked Bearer token
            assertTrue(ahClient.proxyJson("GET", "/v3/remote/sessions", null).ok)
            assertEquals(null to "agent_pulse_session=cookie-account-B", observedAuth.last())

            // 3. Logout clears credentials, remaining pcSessions, and advances relay reset generation
            val genBeforeLogout = bridge.relayResetGeneration()
            invokeRoute("POST", "/v1/agenthub/logout", "")
            val cfgAfterLogout = configStore.getAgentHubConfig()
            assertEquals("", cfgAfterLogout.token)
            assertEquals("", cfgAfterLogout.cookie)
            assertEquals("", cfgAfterLogout.accountId)
            assertTrue(configStore.getSession("s-1")!!.messages.first().checkpointContext!!.pcSessions.isEmpty())
            assertTrue(bridge.relayResetGeneration() > genBeforeLogout)
        } finally {
            alive.set(false)
            runCatching { server.close() }
            thread.join(1_000)
            tempDir.deleteRecursively()
        }
    }
}
