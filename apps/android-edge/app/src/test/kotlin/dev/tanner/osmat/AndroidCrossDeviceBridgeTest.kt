package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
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

            // 1. 408 / 429 / 503 preserve commandId with COMMAND_OUTCOME_UNKNOWN & status=indeterminate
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

            // 2. Synchronous 200 { status: "accepted" } succeeds (with or without client_cmd_id)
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

            // 3. Explicit agent lowercase normalization + launchable fallback when osmat is absent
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

            // 4. cancel_session and interrupt dispatch { action: "interrupt" } and require hubSessionId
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

            // 5. Caller cancellation (isCancelled) aborts read_session with 499 CLIENT_ABORTED
            // and preserves commandId as indeterminate when cancelling POST /commands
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
                // First 2 checks happen during GET /v3/remote/sessions; flip cancelled before POST /commands
                isCancelled = { cancelChecks.incrementAndGet() >= 3 },
            )!!
            assertFalse(okMidAbort)
            val obj499 = json.parseToJsonElement(rawMidAbort).jsonObject
            assertEquals("COMMAND_OUTCOME_UNKNOWN", obj499["code"]?.jsonPrimitive?.contentOrNull)
            assertEquals("indeterminate", obj499["status"]?.jsonPrimitive?.contentOrNull)
            assertEquals("hub-499", obj499["hubSessionId"]?.jsonPrimitive?.contentOrNull)
            assertTrue(obj499["commandId"]?.jsonPrimitive?.contentOrNull.orEmpty().isNotBlank())

            // 6. OnDeviceAgentRunner repeat-call threshold widens only for pc_control(read_session)
            assertEquals(
                9,
                dev.tanner.osmat.keepalive.OnDeviceAgentRunner.resolveRepeatCallBlockThreshold(
                    "pc_control",
                    buildJsonObject { put("action", "read_session"); put("runnerId", "pc-rec") },
                ),
            )
            assertEquals(
                3,
                dev.tanner.osmat.keepalive.OnDeviceAgentRunner.resolveRepeatCallBlockThreshold(
                    "pc_control",
                    buildJsonObject { put("action", "dispatch_session"); put("runnerId", "pc-rec") },
                ),
            )
            assertEquals(
                3,
                dev.tanner.osmat.keepalive.OnDeviceAgentRunner.resolveRepeatCallBlockThreshold(
                    "list_files",
                    buildJsonObject {},
                ),
            )
        } finally {
            stopServer()
            tempDir.deleteRecursively()
        }
    }
}
