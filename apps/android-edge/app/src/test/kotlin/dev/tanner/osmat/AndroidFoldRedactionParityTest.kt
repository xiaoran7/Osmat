package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
import dev.tanner.osmat.agenthub.AndroidCrossDeviceResponseSupport
import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.keepalive.OnDeviceCompactionSupport
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.PcSessionContextSupport
import dev.tanner.osmat.security.PcSessionContextSupport.AgentHubAccountScope
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SecureConfigStore.StoredSessionMessage
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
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
 * Regression tests for Android folded JSON metadata preservation, same-account survival vs
 * cross-account redaction, and JSON-safe bounded error / system_status serialization.
 *
 * Author: Tanner
 */
class AndroidFoldRedactionParityTest {

    private val json = Json { ignoreUnknownKeys = true }
    private val acctA = AgentHubAccountScope(origin = "https://hub-a.example", authFingerprint = "fp-acct-a")
    private val acctB = AgentHubAccountScope(origin = "https://hub-b.example", authFingerprint = "fp-acct-b")
    private val loggedOut = AgentHubAccountScope(origin = "", authFingerprint = "")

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
    fun foldedPcControlPreservesMetadataAndAccountTagsSurvivesSameAccountAndRedactsOnSwitch() {
        val rawPcPayload = buildJsonObject {
            put("runnerId", "pc-alpha")
            put("hubSessionId", "hub-42")
            put("cursor", 88L)
            put("commandId", "cmd-99")
            put("status", "queued")
            put("state", "running")
            put("code", "PENDING_RUNNER")
            put("has_more", true)
            put("reset", true)
            put("local", true)
            put("output", "VERBOSE_REMOTE_PC_LINE ".repeat(80))
            put(PcSessionContextSupport.PC_SESSION_ORIGIN_KEY, acctA.origin)
            put(PcSessionContextSupport.PC_SESSION_AUTH_FP_KEY, acctA.authFingerprint)
        }.toString()

        val rawListDevices = buildJsonObject {
            put(
                "devices",
                buildJsonArray {
                    add(
                        buildJsonObject {
                            put("runnerId", "pc-alpha")
                            put("online", true)
                            put("device_name", "ALPHA_WORKSTATION_" + "X".repeat(360))
                        },
                    )
                },
            )
            put(PcSessionContextSupport.PC_SESSION_ORIGIN_KEY, acctA.origin)
            put(PcSessionContextSupport.PC_SESSION_AUTH_FP_KEY, acctA.authFingerprint)
        }.toString()

        val rawCheckpointRecall = buildJsonArray {
            add(
                buildJsonObject {
                    put("id", "rec-1")
                    put("role", "tool")
                    put("toolName", "pc_control")
                    put("text", "RECALLED_PC_OUTPUT ".repeat(40))
                    put(PcSessionContextSupport.PC_SESSION_ORIGIN_KEY, acctA.origin)
                    put(PcSessionContextSupport.PC_SESSION_AUTH_FP_KEY, acctA.authFingerprint)
                },
            )
        }.toString()

        val messages = listOf(
            PhoneDirectWireClient.AgentMessage.User("Continue remote PC build"),
            PhoneDirectWireClient.AgentMessage.Assistant(
                "Checking remote PC",
                toolCalls = listOf(
                    PhoneDirectWireClient.AgentToolCall("tc_pc", "pc_control", "{}", JsonObject(emptyMap())),
                    PhoneDirectWireClient.AgentToolCall("tc_list", "pc_list_devices", "{}", JsonObject(emptyMap())),
                    PhoneDirectWireClient.AgentToolCall("tc_cp", "context_checkpoint", "{}", JsonObject(emptyMap())),
                ),
            ),
            PhoneDirectWireClient.AgentMessage.ToolResult("tc_pc", rawPcPayload, toolName = "pc_control"),
            PhoneDirectWireClient.AgentMessage.ToolResult("tc_list", rawListDevices, toolName = "pc_list_devices"),
            PhoneDirectWireClient.AgentMessage.ToolResult("tc_cp", rawCheckpointRecall, toolName = "context_checkpoint"),
            PhoneDirectWireClient.AgentMessage.Assistant(
                "Folding old outputs",
                toolCalls = listOf(PhoneDirectWireClient.AgentToolCall("tc_recent", "read_file", "{}", JsonObject(emptyMap()))),
            ),
            PhoneDirectWireClient.AgentMessage.ToolResult("tc_recent", "ok", toolName = "read_file"),
        )

        val staged = OnDeviceCompactionSupport.stageCompaction(
            systemPrompt = "sys",
            messages = messages,
            preserveRecentTurns = 1,
            aggressive = false,
            focus = "Fold remote PC logs",
        )
        assertTrue(staged.canCommit)
        assertEquals(3, staged.foldedCount)

        val foldedById = staged.projected
            .filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>()
            .associateBy { it.toolCallId }

        // 1. pc_control folded payload is valid JSON with all metadata & account tags preserved
        val foldedPcObj = json.parseToJsonElement(foldedById["tc_pc"]!!.content).jsonObject
        assertEquals(true, foldedPcObj["folded"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("pc_control", foldedPcObj["tool"]?.jsonPrimitive?.contentOrNull)
        assertEquals("pc-alpha", foldedPcObj["runnerId"]?.jsonPrimitive?.contentOrNull)
        assertEquals("hub-42", foldedPcObj["hubSessionId"]?.jsonPrimitive?.contentOrNull)
        assertEquals(88L, foldedPcObj["cursor"]?.jsonPrimitive?.longOrNull)
        assertEquals("cmd-99", foldedPcObj["commandId"]?.jsonPrimitive?.contentOrNull)
        assertEquals("queued", foldedPcObj["status"]?.jsonPrimitive?.contentOrNull)
        assertEquals("running", foldedPcObj["state"]?.jsonPrimitive?.contentOrNull)
        assertEquals("PENDING_RUNNER", foldedPcObj["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, foldedPcObj["has_more"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(true, foldedPcObj["reset"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(true, foldedPcObj["local"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(acctA.origin, foldedPcObj[PcSessionContextSupport.PC_SESSION_ORIGIN_KEY]?.jsonPrimitive?.contentOrNull)
        assertEquals(acctA.authFingerprint, foldedPcObj[PcSessionContextSupport.PC_SESSION_AUTH_FP_KEY]?.jsonPrimitive?.contentOrNull)

        // 2. pc_list_devices and context_checkpoint folded payloads are valid JSON with account tags
        val foldedListObj = json.parseToJsonElement(foldedById["tc_list"]!!.content).jsonObject
        assertEquals(true, foldedListObj["folded"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("pc_list_devices", foldedListObj["tool"]?.jsonPrimitive?.contentOrNull)
        assertEquals(acctA.origin, foldedListObj[PcSessionContextSupport.PC_SESSION_ORIGIN_KEY]?.jsonPrimitive?.contentOrNull)

        val foldedCpObj = json.parseToJsonElement(foldedById["tc_cp"]!!.content).jsonObject
        assertEquals(true, foldedCpObj["folded"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("context_checkpoint", foldedCpObj["tool"]?.jsonPrimitive?.contentOrNull)
        assertEquals(acctA.origin, foldedCpObj[PcSessionContextSupport.PC_SESSION_ORIGIN_KEY]?.jsonPrimitive?.contentOrNull)

        // 3. Repeat fold pass is strictly idempotent (recognizes "folded":true JSON marker)
        val repeatPass = OnDeviceCompactionSupport.stageCompaction(
            systemPrompt = "sys",
            messages = staged.projected,
            preserveRecentTurns = 1,
            aggressive = false,
            focus = "Repeat fold",
        )
        assertEquals(0, repeatPass.foldedCount)
        assertFalse(repeatPass.canCommit)

        // 4. Same-account sanitizeLiveConversation preserves all 3 folded results with ZERO false redactions
        val sameAccount = OnDeviceAgentHelpers.sanitizeConversationForAccount(staged.projected, acctA)
            .filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>()
            .associateBy { it.toolCallId }
        for (id in listOf("tc_pc", "tc_list", "tc_cp")) {
            assertFalse("Same-account folded $id must not be error", sameAccount[id]!!.isError)
            assertFalse("Same-account folded $id must not be redacted", sameAccount[id]!!.content.contains("CROSS_ACCOUNT_REDACTED"))
        }

        // 5. Account switch and sign-out redact all 3 folded results
        for (otherAccount in listOf(acctB, loggedOut)) {
            val switched = OnDeviceAgentHelpers.sanitizeConversationForAccount(staged.projected, otherAccount)
                .filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>()
                .associateBy { it.toolCallId }
            for (id in listOf("tc_pc", "tc_list", "tc_cp")) {
                assertTrue("Switched account must mark $id as error", switched[id]!!.isError)
                assertTrue("Switched account must redact $id", switched[id]!!.content.contains("CROSS_ACCOUNT_REDACTED"))
                assertFalse(switched[id]!!.content.contains("pc-alpha"))
            }
        }

        // 6. mergePcSessions reads folded pc_control JSON directly for session carryover
        val storedFolded = listOf(
            StoredSessionMessage(role = "tool", content = foldedById["tc_pc"]!!.content, toolName = "pc_control"),
        )
        assertTrue(PcSessionContextSupport.hasFoldablePcControl(storedFolded, 0, storedFolded.size, activeAccount = acctA))
        val merged = PcSessionContextSupport.mergePcSessions(emptyList(), storedFolded, activeAccount = acctA)
        assertTrue(merged.sawPcControl)
        val session = merged.sessions.single()
        assertEquals("pc-alpha", session["runnerId"]?.jsonPrimitive?.contentOrNull)
        assertEquals("hub-42", session["hubSessionId"]?.jsonPrimitive?.contentOrNull)
        assertEquals(88L, session["after"]?.jsonPrimitive?.longOrNull)
        assertEquals("cmd-99", session["commandId"]?.jsonPrimitive?.contentOrNull)
        assertEquals("queued", session["status"]?.jsonPrimitive?.contentOrNull)
        assertEquals("running", session["state"]?.jsonPrimitive?.contentOrNull)
        assertEquals("PENDING_RUNNER", session["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, session["has_more"]?.jsonPrimitive?.booleanOrNull)
    }

    @Test
    fun legacyFoldedContextCheckpointSurvivesWithoutTagMismatchWhileUntaggedRemotePcFailsClosed() {
        val legacyCheckpoint = PcSessionContextSupport.sanitizeContextCheckpointContentForAccount(
            rawContent = "[Folded context_checkpoint, 520 chars: folded earlier recall]",
            isError = false,
            activeAccount = acctA,
        )
        assertFalse("Legacy folded context_checkpoint without account tags should not be redacted", legacyCheckpoint.redacted)
        assertFalse(legacyCheckpoint.isError)

        val legacyCheckpointWithTagText = PcSessionContextSupport.sanitizeContextCheckpointContentForAccount(
            rawContent = "[Folded context_checkpoint, 520 chars: agentHubOrigin=https://hub-b.example]",
            isError = false,
            activeAccount = acctA,
        )
        assertTrue("Legacy non-JSON text mentioning account tag keys must fail closed", legacyCheckpointWithTagText.redacted)
        assertTrue(legacyCheckpointWithTagText.content.contains("CROSS_ACCOUNT_REDACTED"))

        val legacyPc = StoredSessionMessage(
            role = "tool",
            content = "[Folded pc_control, 900 chars]",
            toolName = "pc_control",
        )
        assertFalse(
            "Legacy non-JSON pc_control must remain fail-closed",
            PcSessionContextSupport.isToolMessageVisibleForAccount(legacyPc, acctA),
        )

        val untaggedFoldedPc = StoredSessionMessage(
            role = "tool",
            content = """{"folded":true,"tool":"pc_control","runnerId":"pc-1","hubSessionId":"hub-1","cursor":5}""",
            toolName = "pc_control",
        )
        assertFalse(
            "Untagged folded pc_control JSON must fail closed",
            PcSessionContextSupport.isToolMessageVisibleForAccount(untaggedFoldedPc, acctA),
        )
    }

    @Test
    fun foldingSkipsNonShrinkingStructuredOutputUnlessImagesAreRemoved() {
        val compactPc = buildJsonObject {
            put("runnerId", "pc-1")
            put("hubSessionId", "hub-1")
            put("cursor", 1L)
            put("commandId", "cmd-long-identifier-1234567890")
            put("status", "accepted")
            put("state", "running")
            put("code", "OK_STATUS")
            put("has_more", false)
            put(PcSessionContextSupport.PC_SESSION_ORIGIN_KEY, acctA.origin)
            put(PcSessionContextSupport.PC_SESSION_AUTH_FP_KEY, acctA.authFingerprint)
        }.toString()
        assertTrue("Fixture should exceed 240 chars threshold", compactPc.length > 240)

        val noImgMsgs = listOf(
            PhoneDirectWireClient.AgentMessage.User("Run"),
            PhoneDirectWireClient.AgentMessage.Assistant(
                "",
                toolCalls = listOf(PhoneDirectWireClient.AgentToolCall("tc_1", "pc_control", "{}", JsonObject(emptyMap()))),
            ),
            PhoneDirectWireClient.AgentMessage.ToolResult("tc_1", compactPc, toolName = "pc_control"),
            PhoneDirectWireClient.AgentMessage.Assistant("Next"),
            PhoneDirectWireClient.AgentMessage.User("Follow up"),
        )
        val noImgStaged = OnDeviceCompactionSupport.stageCompaction(
            systemPrompt = "sys",
            messages = noImgMsgs,
            preserveRecentTurns = 1,
            aggressive = false,
            focus = "This focus note makes the folded JSON longer than the already compact payload",
        )
        assertEquals(0, noImgStaged.foldedCount)
        assertEquals(compactPc, (noImgStaged.projected[2] as PhoneDirectWireClient.AgentMessage.ToolResult).content)

        val withImgMsgs = noImgMsgs.toMutableList().apply {
            this[2] = (this[2] as PhoneDirectWireClient.AgentMessage.ToolResult).copy(
                images = listOf(PhoneDirectWireClient.WireImageAttachment("image/png", "AAAA".repeat(200))),
            )
        }
        val withImgStaged = OnDeviceCompactionSupport.stageCompaction(
            systemPrompt = "sys",
            messages = withImgMsgs,
            preserveRecentTurns = 1,
            aggressive = false,
            focus = "Drop screenshot",
        )
        assertEquals(1, withImgStaged.foldedCount)
        val foldedWithImg = withImgStaged.projected[2] as PhoneDirectWireClient.AgentMessage.ToolResult
        assertTrue(foldedWithImg.images.isEmpty())
        assertEquals(true, json.parseToJsonElement(foldedWithImg.content).jsonObject["folded"]?.jsonPrimitive?.booleanOrNull)
    }

    @Test
    fun oversizedGatewayErrorsAndSystemStatusAlwaysReturnValidTaggableJsonWithin12000Chars() {
        val hugeMessage = "E".repeat(15_000)
        val hugeErrorJson = buildJsonObject {
            put("ok", false)
            put("code", "UPSTREAM_OVERFLOW")
            put("message", hugeMessage)
        }.toString()
        val hugeSystemJson = buildJsonObject {
            put(
                "system",
                buildJsonObject {
                    put("hostname", "pc-telemetry-host")
                    put("cpuPct", 42)
                    put("blob", "S".repeat(16_000))
                },
            )
        }.toString()
        assertTrue(hugeErrorJson.length > 12_000)
        assertTrue(hugeSystemJson.length > 12_000)

        // Direct bounded system_status check for both JSON object and non-JSON raw body
        val boundedSys = AndroidCrossDeviceResponseSupport.serializeBoundedSystemStatus(json, hugeSystemJson)
        assertTrue("Bounded system_status must stay <= 12,000 chars", boundedSys.length <= 12_000)
        val sysObj = json.parseToJsonElement(boundedSys).jsonObject
        assertEquals(true, sysObj["truncated"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("pc-telemetry-host", sysObj["hostname"]?.jsonPrimitive?.contentOrNull)
        val taggedSys = PcSessionContextSupport.tagPcControlOutputForAccount(boundedSys, acctA)
        assertNotNull(PcSessionContextSupport.extractAccountScopeFromJson(taggedSys))

        val boundedRaw = AndroidCrossDeviceResponseSupport.serializeBoundedSystemStatus(json, "RAW_TEXT_".repeat(2_000))
        assertTrue("Bounded non-JSON system_status must stay <= 12,000 chars", boundedRaw.length <= 12_000)
        val rawObj = json.parseToJsonElement(boundedRaw).jsonObject
        assertEquals(true, rawObj["truncated"]?.jsonPrimitive?.booleanOrNull)
        assertNotNull(PcSessionContextSupport.extractAccountScopeFromJson(PcSessionContextSupport.tagPcControlOutputForAccount(boundedRaw, acctA)))

        var sessionsErrorMode = true
        val (server, stopServer) = startMockHub { method, target, _ ->
            when {
                method == "GET" && target == "/v3/remote/sessions" && sessionsErrorMode -> 403 to hugeErrorJson
                method == "GET" && target == "/v3/remote/sessions" -> 200 to """
                    {
                      "cursor": 9,
                      "runners": [
                        {
                          "runner_id": "pc-1",
                          "online": true,
                          "hello": {
                            "device_name": "TelemetryBox",
                            "host_generation": "hg-9",
                            "workspaces": ["ws-main-0123456789abcdef"]
                          }
                        }
                      ],
                      "sessions": []
                    }
                """.trimIndent()
                method == "GET" && target == "/v3/remote/runners/pc-1/system" -> 200 to hugeSystemJson
                method == "POST" && target == "/v3/remote/runners/pc-1/commands" -> 400 to hugeErrorJson
                else -> 404 to """{"ok":false,"code":"NOT_FOUND"}"""
            }
        }

        val tempDir = Files.createTempDirectory("osmat-oversized-json-").toFile()
        try {
            val secretKey = SecretKeySpec(ByteArray(32) { 0x42 }, "AES")
            val configStore = SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
            configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-oversized")
            val bridge = AndroidCrossDeviceBridge(
                context = null,
                configStore = configStore,
                agentHubClient = AgentHubGatewayClient(configStore = configStore),
                posixShell = EmbeddedPosixShell(workspaceRoot = tempDir),
                shizukuExecutor = null,
                nowPlayingController = null,
            )

            // 1. pc_list_devices oversized error -> valid JSON <= 12,000 chars + taggable
            val (okList, listBody) = bridge.executePcTool("pc_list_devices", buildJsonObject {})!!
            assertFalse(okList)
            assertTrue(listBody.length <= 12_000)
            assertEquals("UPSTREAM_OVERFLOW", json.parseToJsonElement(listBody).jsonObject["code"]?.jsonPrimitive?.contentOrNull)
            assertEquals(acctA, PcSessionContextSupport.extractAccountScopeFromJson(PcSessionContextSupport.tagPcControlOutputForAccount(listBody, acctA)))

            // 2. resolveOnlineRunnerTarget oversized error (via dispatch_session) -> valid JSON <= 12,000 chars + taggable
            val (okResolve, resolveBody) = bridge.executePcTool(
                "pc_control",
                buildJsonObject {
                    put("runnerId", "pc-1")
                    put("action", "dispatch_session")
                    put("prompt", "hello")
                },
            )!!
            assertFalse(okResolve)
            assertTrue(resolveBody.length <= 12_000)
            assertEquals("UPSTREAM_OVERFLOW", json.parseToJsonElement(resolveBody).jsonObject["code"]?.jsonPrimitive?.contentOrNull)
            assertEquals(acctA, PcSessionContextSupport.extractAccountScopeFromJson(PcSessionContextSupport.tagPcControlOutputForAccount(resolveBody, acctA)))

            // 3. submitRunnerCommand oversized 400 error -> valid JSON <= 12,000 chars + taggable
            sessionsErrorMode = false
            val (okSubmit, submitBody) = bridge.executePcTool(
                "pc_control",
                buildJsonObject {
                    put("runnerId", "pc-1")
                    put("action", "dispatch_session")
                    put("prompt", "hello")
                },
            )!!
            assertFalse(okSubmit)
            assertTrue(submitBody.length <= 12_000)
            assertEquals("UPSTREAM_OVERFLOW", json.parseToJsonElement(submitBody).jsonObject["code"]?.jsonPrimitive?.contentOrNull)
            assertEquals(acctA, PcSessionContextSupport.extractAccountScopeFromJson(PcSessionContextSupport.tagPcControlOutputForAccount(submitBody, acctA)))

            // 4. system_status oversized 200 payload -> valid JSON <= 12,000 chars + taggable
            val (okStatus, statusBody) = bridge.executePcTool(
                "pc_control",
                buildJsonObject {
                    put("runnerId", "pc-1")
                    put("action", "system_status")
                },
            )!!
            assertTrue(okStatus)
            assertTrue(statusBody.length <= 12_000)
            val parsedStatus = json.parseToJsonElement(statusBody).jsonObject
            assertEquals(true, parsedStatus["truncated"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("pc-telemetry-host", parsedStatus["hostname"]?.jsonPrimitive?.contentOrNull)
            assertEquals(acctA, PcSessionContextSupport.extractAccountScopeFromJson(PcSessionContextSupport.tagPcControlOutputForAccount(statusBody, acctA)))
            assertNull(parsedStatus["nonexistent"])
        } finally {
            stopServer()
            tempDir.deleteRecursively()
        }
    }
}
