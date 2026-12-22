package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
import dev.tanner.osmat.keepalive.compactPcControlForPersistence
import dev.tanner.osmat.keepalive.sessionContext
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
    fun readSessionEnrichesIdsRejectsRegressiveCursorMaps400AndCompactsLargeJsonMonotonically() {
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

            // 2. Regressive cursor (3 < 18) fails closed with CURSOR_REGRESSION
            val (regOk, regBody) = bridge.executePcTool("pc_control", buildJsonObject {
                put("runnerId", "pc-1")
                put("action", "read_session")
                put("hubSessionId", "hub-regress")
                put("after", 18)
            })!!
            assertFalse(regOk)
            assertEquals("CURSOR_REGRESSION", json.parseToJsonElement(regBody).jsonObject["code"]?.jsonPrimitive?.contentOrNull)

            // 3. Malformed gateway cursor fails closed with INVALID_SESSION_CURSOR
            val (badOk, badBody) = bridge.executePcTool("pc_control", buildJsonObject {
                put("runnerId", "pc-1")
                put("action", "read_session")
                put("hubSessionId", "hub-bad")
                put("after", 5)
            })!!
            assertFalse(badOk)
            assertEquals("INVALID_SESSION_CURSOR", json.parseToJsonElement(badBody).jsonObject["code"]?.jsonPrimitive?.contentOrNull)

            // 4. Loopback /v1/cross-device/invoke maps INVALID_SESSION_CURSOR -> HTTP 400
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

            // 5. >16,000-char pc_control JSON compaction keeps valid JSON & metadata, and sessionContext merges monotonically
            val hugeText = "A".repeat(20_000)
            val hugePayload = buildJsonObject {
                put("ok", true)
                put("runnerId", "pc-1")
                put("hubSessionId", "hub-ok")
                put("cursor", 18)
                put("state", "running")
                put("replies", JsonArray(listOf(buildJsonObject { put("cursor", 18); put("text", hugeText) })))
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

            val historyUnresolved = listOf(
                SecureConfigStore.StoredSessionMessage("user", "delegate"),
                SecureConfigStore.StoredSessionMessage(
                    "tool",
                    """{"runnerId":"pc-1","hubSessionId":"hub-ok","commandId":"cmd-9","cursor":10,"status":"queued"}""",
                    toolName = "pc_control",
                ),
                // Legacy read_session without runnerId/hubSessionId is skipped safely
                SecureConfigStore.StoredSessionMessage("tool", """{"cursor":15,"state":"running"}""", toolName = "pc_control"),
                SecureConfigStore.StoredSessionMessage("tool", compacted, toolName = "pc_control"),
                // Out-of-order lower cursor does not regress max(cursor)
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

            // After resolved status arrives, a subsequent read_session omitting commandId clears it; local=true clears immediately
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
}
