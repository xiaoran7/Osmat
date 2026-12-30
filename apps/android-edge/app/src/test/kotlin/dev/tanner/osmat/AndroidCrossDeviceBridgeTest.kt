package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
import dev.tanner.osmat.keepalive.compactPcControlForPersistence
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.privilege.ShizukuBinderManager
import dev.tanner.osmat.privilege.ShizukuController
import dev.tanner.osmat.privilege.ShizukuStepExecutor
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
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
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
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
                    if (argv.firstOrNull() == "dumpsys") {
                        ShizukuBinderManager.ShizukuExecResult(
                            0,
                            stdout = "Display #0 (type BUILT_IN):\n  topResumedActivity=ActivityRecord{11a u0 com.example.safe/.MainActivity t10}",
                        )
                    } else {
                        ShizukuBinderManager.ShizukuExecResult(0, stdout = "ok")
                    }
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
            val controller = ShizukuController(isKeyguardLockedProvider = { false }).also(::armController)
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
                            "workspaces": ["ws-alpha-0123456789abcdef", "ws-beta-0123456789abcdef"],
                            "workspace_labels": {"ws-alpha-0123456789abcdef": "D:/ProjA", "ws-beta-0123456789abcdef": "D:/ProjB"}
                          }
                        },
                        {
                          "runner_id": "pc-no-gen",
                          "online": true,
                          "hello": {
                            "device_name": "MissingGenBox",
                            "workspaces": ["ws-1-0123456789abcdef"]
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
                method == "GET" && target == "/v3/remote/runners/pc-404/system" -> 404 to """{"message":"Runner pc-404 missing."}"""
                method == "GET" && target == "/v3/remote/runners/pc-404-coded/system" -> 404 to """{"code":"DEVICE_NOT_FOUND","message":"Device vanished."}"""
                method == "GET" && target == "/v3/remote/runners/pc-501/system" -> 501 to """{"error":"not_implemented","message":"Telemetry disabled."}"""
                method == "GET" && target == "/v3/remote/sessions/pc-1/hub-1/replies?after=5" ->
                    200 to """{"cursor":6,"state":"idle","replies":[{"text":"verified"}]}"""
                method == "GET" && target == "/v3/remote/sessions/pc-1/hub-1/replies?after=5&commandId=cmd-1" ->
                    200 to """{"cursor":5,"commandId":"cmd-1","status":"rejected","code":"busy","replies":[]}"""
                method == "GET" && target == "/v3/remote/sessions/pc-1/hub-1/replies?after=5&commandId=cmd-2" ->
                    200 to """{"cursor":6,"state":"idle","replies":[]}"""
                method == "GET" && target == "/v3/remote/sessions/pc-1/hub-401/replies?after=0" ->
                    401 to """{"error":"unauthorized","message":"Session expired."}"""
                method == "GET" && target == "/v3/remote/sessions/pc-1/hub-410/replies?after=0" ->
                    410 to """{"code":"SESSION_GONE","message":"Delegated session archived."}"""
                method == "GET" && target == "/v3/remote/sessions/pc-1/hub-429/replies?after=0" ->
                    429 to """{"error":"rate_limited","message":"${"M".repeat(15_000)}"}"""
                method == "GET" && target == "/v3/remote/sessions/pc-1/hub-501/replies?after=0" ->
                    501 to "plain text not json"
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
            assertEquals(true, queued["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(newCmdEnvelope["hub_session_id"], queued["hubSessionId"])
            assertEquals(newCmdEnvelope["client_cmd_id"], queued["commandId"])
            assertEquals("queued", queued["status"]?.jsonPrimitive?.content)
            assertEquals("ws-beta-0123456789abcdef", queued["workspaceId"]?.jsonPrimitive?.contentOrNull)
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
            assertEquals("ws-beta-0123456789abcdef", newCmd["workspace_path"]?.jsonPrimitive?.contentOrNull)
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
                assertEquals(false, outcome["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("indeterminate", outcome["status"]?.jsonPrimitive?.content)
                assertEquals("COMMAND_OUTCOME_UNKNOWN", outcome["code"]?.jsonPrimitive?.content)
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

            // 4. Empty or invalid workspace -> fail clearly with INVALID_WORKSPACE_ID
            val (okNoWs, bodyNoWs) = bridge.executePcTool(
                "pc_control",
                buildJsonObject { put("runnerId", "pc-no-ws"); put("action", "dispatch_session"); put("prompt", "hi") },
            )!!
            assertFalse(okNoWs)
            assertTrue(bodyNoWs.contains("INVALID_WORKSPACE_ID"))
            val (okBadWs, bodyBadWs) = bridge.executePcTool(
                "pc_control",
                buildJsonObject { put("runnerId", "pc-1"); put("action", "dispatch_session"); put("prompt", "hi"); put("workspacePath", "ws-nope") },
            )!!
            assertFalse(okBadWs)
            assertTrue(bodyBadWs.contains("INVALID_WORKSPACE_ID"))

            // 5. Telemetry endpoint uses /system, returns RUNNER_NOT_FOUND (or upstream code) on 404, and UNSUPPORTED_GATEWAY_FEATURE only on 501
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
            val sys404Obj = json.parseToJsonElement(bodySys404).jsonObject
            assertEquals(false, sys404Obj["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("RUNNER_NOT_FOUND", sys404Obj["code"]?.jsonPrimitive?.contentOrNull)
            assertEquals("Runner pc-404 missing.", sys404Obj["message"]?.jsonPrimitive?.contentOrNull)

            val (okSys404Coded, bodySys404Coded) = bridge.executePcTool(
                "pc_control",
                buildJsonObject { put("runnerId", "pc-404-coded"); put("action", "system_status") },
            )!!
            assertFalse(okSys404Coded)
            val sys404CodedObj = json.parseToJsonElement(bodySys404Coded).jsonObject
            assertEquals(false, sys404CodedObj["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("DEVICE_NOT_FOUND", sys404CodedObj["code"]?.jsonPrimitive?.contentOrNull)
            assertEquals("Device vanished.", sys404CodedObj["message"]?.jsonPrimitive?.contentOrNull)

            val (okSys501, bodySys501) = bridge.executePcTool(
                "pc_control",
                buildJsonObject { put("runnerId", "pc-501"); put("action", "system_status") },
            )!!
            assertFalse(okSys501)
            val sys501Obj = json.parseToJsonElement(bodySys501).jsonObject
            assertEquals(false, sys501Obj["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("UNSUPPORTED_GATEWAY_FEATURE", sys501Obj["code"]?.jsonPrimitive?.contentOrNull)
            assertEquals("Telemetry disabled.", sys501Obj["message"]?.jsonPrimitive?.contentOrNull)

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

            assertTrue(bridge.tryHandleLoopbackRoute("POST", "/v1/cross-device/invoke", """{"tool":"pc_control","input":{"runnerId":"pc-offline","action":"dispatch_session","prompt":"hi"}}""") { st, p -> invStatus = st; invBody = p })
            assertEquals(404, invStatus)
            assertTrue(invBody.contains("RUNNER_OFFLINE"))

            assertTrue(bridge.tryHandleLoopbackRoute("POST", "/v1/cross-device/invoke", """{"tool":"pc_control","input":{"runnerId":"pc-no-ws","action":"dispatch_session","prompt":"hi"}}""") { st, p -> invStatus = st; invBody = p })
            assertEquals(400, invStatus)
            assertTrue(invBody.contains("INVALID_WORKSPACE_ID"))

            assertTrue(bridge.tryHandleLoopbackRoute("POST", "/v1/cross-device/invoke", """{"tool":"pc_control","input":{"runnerId":"pc-no-gen","action":"dispatch_session","prompt":"hi"}}""") { st, p -> invStatus = st; invBody = p })
            assertEquals(502, invStatus)
            assertTrue(invBody.contains("MISSING_HOST_GENERATION"))

            // 7b. Non-2xx /replies normalization (ok=false, status, code, error, message, <= 12_000 chars) and invoke HTTP status parity
            for ((hubId, expectedStatus, expectedCode) in listOf(
                Triple("hub-401", 401, "unauthorized"),
                Triple("hub-410", 410, "SESSION_GONE"),
                Triple("hub-429", 429, "rate_limited"),
                Triple("hub-501", 501, "HTTP_501"),
            )) {
                assertTrue(
                    bridge.tryHandleLoopbackRoute(
                        "POST",
                        "/v1/cross-device/invoke",
                        """{"tool":"pc_control","input":{"runnerId":"pc-1","action":"read_session","hubSessionId":"$hubId","after":0}}""",
                    ) { st, p -> invStatus = st; invBody = p },
                )
                assertEquals("Expected HTTP $expectedStatus for $hubId", expectedStatus, invStatus)
                assertTrue("Normalized error must be <= 12_000 chars (was ${invBody.length})", invBody.length <= 12_000)
                val errObj = json.parseToJsonElement(invBody).jsonObject
                assertEquals(false, errObj["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(expectedStatus.toString(), errObj["status"]?.jsonPrimitive?.contentOrNull)
                assertEquals(expectedCode, errObj["code"]?.jsonPrimitive?.contentOrNull)
                assertTrue(errObj["error"]?.jsonPrimitive?.contentOrNull.orEmpty().isNotBlank())
                assertTrue(errObj["message"]?.jsonPrimitive?.contentOrNull.orEmpty().isNotBlank())
            }
            assertTrue(bridge.tryHandleLoopbackRoute("POST", "/v1/cross-device/invoke", """{"tool":"pc_control","input":{"runnerId":"pc-404","action":"system_status"}}""") { st, p -> invStatus = st; invBody = p })
            assertEquals(404, invStatus)
            assertTrue(bridge.tryHandleLoopbackRoute("POST", "/v1/cross-device/invoke", """{"tool":"pc_control","input":{"runnerId":"pc-501","action":"system_status"}}""") { st, p -> invStatus = st; invBody = p })
            assertEquals(501, invStatus)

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
        val triCases = listOf(
            Triple("pc-omit", """{"device_code":"111222333"}""", null),
            Triple("pc-null", """{"device_code":"111222333","host_running":null}""", null),
            Triple("pc-string", """{"device_code":"111222333","host_running":"true"}""", null),
            Triple("pc-false", """{"device_code":"111222333","host_running":false}""", false),
            Triple("pc-sys-omit", """{"deviceCode":"444555666"}""", null),
            Triple("pc-sys-null", """{"deviceCode":"444555666","running":null}""", null),
            Triple("pc-sys-string", """{"deviceCode":"444555666","running":"false"}""", null),
            Triple("pc-sys-false", """{"deviceCode":"444555666","running":false}""", false),
            Triple("pc-sys-true", """{"deviceCode":"444555666","running":true}""", true),
        )
        val (server, stopServer) = startMockHub { method, target, _ ->
            requests.incrementAndGet()
            val tri = triCases.firstOrNull { (rid) ->
                target == if (rid.startsWith("pc-sys-")) "/v3/remote/runners/$rid/system" else "/v3/remote/runners/$rid/remote-control/session"
            }
            when {
                method == "POST" && target == "/v3/remote/runners/pc-1/remote-control/session" -> 200 to """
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
                tri != null -> 200 to if (tri.first.startsWith("pc-sys-")) """{"system":{"remoteDesktop":{"openuu":${tri.second}}}}""" else tri.second
                else -> 404 to """{"ok":false}"""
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
            assertEquals(JsonNull, json.parseToJsonElement(rawDisabled).jsonObject["hostRunning"])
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
            // 3. Tri-state nullable hostRunning parity across /remote-control/session, /system fallback, pc_control, and loopback route
            for ((rid, _, expected) in triCases + Triple("pc-1", "", true)) {
                val (okTri, rawTri) = bridge.executePcTool("pc_control", buildJsonObject { put("runnerId", rid); put("action", "remote_control_info") })!!
                assertTrue(okTri)
                assertEquals(JsonPrimitive(expected), json.parseToJsonElement(rawTri).jsonObject["hostRunning"])
                var res = 0 to ""
                assertTrue(bridge.tryHandleLoopbackRoute("POST", "/v1/remote-control/session", """{"runnerId":"$rid"}""") { s, b -> res = s to b })
                assertEquals(200, res.first)
                assertEquals(JsonPrimitive(expected), json.parseToJsonElement(res.second).jsonObject["hostRunning"])
            }
        } finally {
            stopServer()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun submitRunnerCommandDistinguishesPreSendVsMidFlight499AndCompactionPreservesHasMore() {
        val postReachedServer = CountDownLatch(1)
        val postCount = AtomicInteger(0)
        val (server, stopServer) = startMockHub { method, target, _ ->
            when {
                method == "GET" && target == "/v3/remote/sessions" -> 200 to """
                    {
                      "cursor": 12,
                      "runners": [
                        {
                          "runner_id": "pc-abort",
                          "online": true,
                          "hello": {
                            "device_name": "AbortBox",
                            "host_generation": "hg-abort",
                            "workspaces": ["ws-1-0123456789abcdef"]
                          }
                        }
                      ],
                      "sessions": []
                    }
                """.trimIndent()
                method == "POST" && target == "/v3/remote/runners/pc-abort/commands" -> {
                    postCount.incrementAndGet()
                    postReachedServer.countDown()
                    Thread.sleep(5_000)
                    202 to """{"status":"queued"}"""
                }
                else -> 404 to """{"ok":false}"""
            }
        }
        val tempDir = Files.createTempDirectory("osmat-xdev-abort-parity-").toFile()
        val pool = Executors.newSingleThreadExecutor()
        try {
            val secretKey = SecretKeySpec(ByteArray(32) { 0x39 }, "AES")
            val configStore = SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
            configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-abort")
            val bridge = AndroidCrossDeviceBridge(
                context = null,
                configStore = configStore,
                agentHubClient = AgentHubGatewayClient(configStore = configStore),
                posixShell = EmbeddedPosixShell(workspaceRoot = tempDir),
                shizukuExecutor = null,
                nowPlayingController = null,
            )

            // 1. Pre-send 499 abort on POST -> CLIENT_ABORTED (ok=false), never indeterminate
            val preSendChecks = AtomicInteger(0)
            val (okPre, rawPre) = bridge.executePcTool(
                "pc_control",
                buildJsonObject {
                    put("runnerId", "pc-abort")
                    put("action", "dispatch_session")
                    put("hubSessionId", "hub-pre")
                    put("prompt", "cancel before send")
                },
                isCancelled = { preSendChecks.incrementAndGet() >= 3 },
            )!!
            assertFalse(okPre)
            val preObj = json.parseToJsonElement(rawPre).jsonObject
            assertEquals(false, preObj["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("CLIENT_ABORTED", preObj["code"]?.jsonPrimitive?.contentOrNull)
            assertNull(preObj["commandId"])
            assertEquals("Pre-send abort must not hit POST endpoint", 0, postCount.get())

            // 2. Mid-flight 499 disconnect on POST -> COMMAND_OUTCOME_UNKNOWN (ok=false, status=indeterminate, commandId)
            val midCancelled = AtomicBoolean(false)
            val activeHook = AtomicReference<(() -> Unit)?>(null)
            val future = pool.submit<Pair<Boolean, String>?> {
                bridge.executePcTool(
                    "pc_control",
                    buildJsonObject {
                        put("runnerId", "pc-abort")
                        put("action", "dispatch_session")
                        put("hubSessionId", "hub-mid")
                        put("prompt", "disconnect mid-flight")
                    },
                    isCancelled = { midCancelled.get() },
                    onAbortableConnection = { hook -> activeHook.set(hook) },
                )
            }
            assertTrue("Expected POST to reach server", postReachedServer.await(3, TimeUnit.SECONDS))
            midCancelled.set(true)
            activeHook.get()?.invoke()

            val (okMid, rawMid) = future.get(3, TimeUnit.SECONDS)!!
            assertFalse(okMid)
            val midObj = json.parseToJsonElement(rawMid).jsonObject
            assertEquals(false, midObj["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("indeterminate", midObj["status"]?.jsonPrimitive?.contentOrNull)
            assertEquals("COMMAND_OUTCOME_UNKNOWN", midObj["code"]?.jsonPrimitive?.contentOrNull)
            assertTrue(midObj["commandId"]?.jsonPrimitive?.contentOrNull.orEmpty().isNotBlank())

            // 3. Persistence compaction > 16,000 chars retains has_more
            val bigText = "x".repeat(20_000)
            val oversizedReplies = """{"ok":true,"runnerId":"pc-abort","hubSessionId":"hub-page","cursor":42,"has_more":true,"state":"running","replies":[{"text":"$bigText"}]}"""
            assertTrue(oversizedReplies.length > 16_000)
            val compacted = compactPcControlForPersistence(oversizedReplies, 16_000)
            assertTrue(compacted.length <= 16_000)
            val compactedObj = json.parseToJsonElement(compacted).jsonObject
            assertEquals(true, compactedObj["has_more"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(true, compactedObj["truncated"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("42", compactedObj["cursor"]?.jsonPrimitive?.contentOrNull)
        } finally {
            pool.shutdownNow()
            stopServer()
            tempDir.deleteRecursively()
        }
    }
}
