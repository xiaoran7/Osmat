package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.OnDeviceContextTools
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.keepalive.PhoneWireGeminiAndPayloads
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.PcSessionContextSupport
import dev.tanner.osmat.security.PcSessionContextSupport.AgentHubAccountScope
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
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
import java.io.File
import java.net.InetSocketAddress
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger

/**
 * Synthetic offline regression tests verifying that live in-memory conversations in
 * [OnDeviceAgentRunner] re-validate remote PC results (including attached screenshots)
 * and checkpoint PC session headers before every wire turn when the active AgentHub
 * account changes or logs out *after* a remote tool call has already completed.
 *
 * Author: Tanner
 */
class AndroidLiveConversationAccountScopeTest {

    private val json = Json { ignoreUnknownKeys = true }

    private val acctA = AgentHubAccountScope.fromConfig(
        SecureConfigStore.AgentHubGatewayConfig(baseUrl = "https://hub-a.example.com", token = "tok-acct-a"),
    )
    private val acctB = AgentHubAccountScope.fromConfig(
        SecureConfigStore.AgentHubGatewayConfig(baseUrl = "https://hub-a.example.com", token = "tok-acct-b"),
    )
    private val loggedOut = AgentHubAccountScope.fromConfig(SecureConfigStore.AgentHubGatewayConfig())

    @Test
    fun `sanitizeConversationForAccount redacts completed remote PC results, strips images, filters checkpoints, and preserves 1-to-1 wire pairing`() {
        val secretTextA = "ACCT_A_LIVE_PC_RESULT_991"
        val secretImageB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
        val localText = "LOCAL_WORKSPACE_FILE_OK"
        val acctACheckpointLine = PcSessionContextSupport.tagPcControlOutputForAccount(
            """{"runnerId":"pc-a","hubSessionId":"hub-a-1","after":9}""",
            acctA,
        )
        val acctBCheckpointLine = PcSessionContextSupport.tagPcControlOutputForAccount(
            """{"runnerId":"pc-b","hubSessionId":"hub-b-2","after":4}""",
            acctB,
        )
        val checkpointContent = buildString {
            appendLine("[Context Checkpoint Summary]")
            appendLine("Initial request: Inspect remote PC")
            appendLine("pc_control read_session: $acctACheckpointLine")
            appendLine("pc_control read_session: $acctBCheckpointLine")
            append("Earlier turns compacted.")
        }
        val messages = listOf(
            PhoneDirectWireClient.AgentMessage.User(content = checkpointContent, checkpointSummary = "Earlier turns compacted."),
            PhoneDirectWireClient.AgentMessage.Assistant(
                content = "",
                toolCalls = listOf(
                    PhoneDirectWireClient.AgentToolCall("call_pc_done", "pc_control", """{"action":"screenshot"}""", buildJsonObject {}),
                    PhoneDirectWireClient.AgentToolCall("call_local", "read_file", """{"path":"notes.txt"}""", buildJsonObject {}),
                ),
            ),
            PhoneDirectWireClient.AgentMessage.ToolResult(
                toolCallId = "call_pc_done",
                content = """{"ok":true,"summary":"$secretTextA","screenshotAttached":true}""",
                isError = false,
                toolName = "pc_control",
                images = listOf(PhoneDirectWireClient.WireImageAttachment("image/png", secretImageB64, "pc_control-screen.png")),
            ),
            PhoneDirectWireClient.AgentMessage.ToolResult(
                toolCallId = "call_local",
                content = """{"ok":true,"text":"$localText"}""",
                isError = false,
                toolName = "read_file",
            ),
        )
        val owners = mapOf<String, AgentHubAccountScope?>("call_pc_done" to acctA)

        // Under Account A: remote PC result, image, and Account A checkpoint line remain visible
        val underA = OnDeviceAgentHelpers.sanitizeConversationForAccount(messages, acctA, owners)
        val pcResA = underA.filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>().first { it.toolCallId == "call_pc_done" }
        assertTrue(pcResA.content.contains(secretTextA))
        assertEquals(1, pcResA.images.size)

        // Under Account B: remote PC result is redacted, screenshot is stripped, Account A checkpoint line is removed, local result stays intact
        val underB = OnDeviceAgentHelpers.sanitizeConversationForAccount(messages, acctB, owners)
        val checkpointB = underB.first() as PhoneDirectWireClient.AgentMessage.User
        assertFalse(checkpointB.content.contains("hub-a-1"))
        assertTrue(checkpointB.content.contains("hub-b-2"))

        val resultsB = underB.filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>().associateBy { it.toolCallId }
        val pcResB = resultsB["call_pc_done"]!!
        assertTrue(pcResB.isError)
        assertTrue(pcResB.content.contains("CROSS_ACCOUNT_REDACTED"))
        assertFalse(pcResB.content.contains(secretTextA))
        assertTrue("Attached screenshot from Account A must be stripped", pcResB.images.isEmpty())
        assertTrue(resultsB["call_local"]!!.content.contains(localText))

        // Verify 1:1 tool_call/tool_result pairing across all 4 wire protocols
        val protocols = listOf(
            PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
            PhoneDirectWireClient.WireProtocol.RESPONSES,
            PhoneDirectWireClient.WireProtocol.MESSAGES,
            PhoneDirectWireClient.WireProtocol.GEMINI,
        )
        for (proto in protocols) {
            val payload = PhoneWireGeminiAndPayloads.buildPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "https://api.example.com",
                    apiKey = "test-key",
                    modelId = when (proto) {
                        PhoneDirectWireClient.WireProtocol.MESSAGES -> "claude-sonnet-4-5"
                        PhoneDirectWireClient.WireProtocol.GEMINI -> "gemini-2.5-pro"
                        else -> "gpt-5"
                    },
                    systemPrompt = "You are Osma.",
                    messages = underB,
                    tools = emptyList(),
                    protocol = proto,
                ),
            )
            assertFalse("Wire payload ($proto) must not leak Account A text", payload.contains(secretTextA))
            assertFalse("Wire payload ($proto) must not leak Account A screenshot", payload.contains(secretImageB64))
            assertFalse("Wire payload ($proto) must not leak Account A checkpoint session", payload.contains("hub-a-1"))
            assertTrue("Wire payload ($proto) must preserve local tool output", payload.contains(localText))
            val parsed = json.parseToJsonElement(payload).jsonObject
            when (proto) {
                PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS -> {
                    val msgs = parsed["messages"]!!.jsonArray
                    val callIds = msgs.flatMap { m -> m.jsonObject["tool_calls"]?.jsonArray?.map { it.jsonObject["id"]!!.jsonPrimitive.content }.orEmpty() }
                    val resIds = msgs.filter { it.jsonObject["role"]?.jsonPrimitive?.contentOrNull == "tool" }.map { it.jsonObject["tool_call_id"]!!.jsonPrimitive.content }
                    assertEquals(callIds, resIds)
                }
                PhoneDirectWireClient.WireProtocol.RESPONSES -> {
                    val input = parsed["input"]!!.jsonArray
                    val callIds = input.filter { it.jsonObject["type"]?.jsonPrimitive?.contentOrNull == "function_call" }.map { it.jsonObject["call_id"]!!.jsonPrimitive.content }
                    val resIds = input.filter { it.jsonObject["type"]?.jsonPrimitive?.contentOrNull == "function_call_output" }.map { it.jsonObject["call_id"]!!.jsonPrimitive.content }
                    assertEquals(callIds, resIds)
                }
                PhoneDirectWireClient.WireProtocol.MESSAGES -> {
                    val msgs = parsed["messages"]!!.jsonArray
                    val useIds = msgs.flatMap { m -> (m.jsonObject["content"] as? JsonArray).orEmpty().filter { it.jsonObject["type"]?.jsonPrimitive?.contentOrNull == "tool_use" }.map { it.jsonObject["id"]!!.jsonPrimitive.content } }
                    val resIds = msgs.flatMap { m -> (m.jsonObject["content"] as? JsonArray).orEmpty().filter { it.jsonObject["type"]?.jsonPrimitive?.contentOrNull == "tool_result" }.map { it.jsonObject["tool_use_id"]!!.jsonPrimitive.content } }
                    assertEquals(useIds, resIds)
                }
                PhoneDirectWireClient.WireProtocol.GEMINI -> {
                    val contents = parsed["contents"]!!.jsonArray
                    val calls = contents.flatMap { c -> c.jsonObject["parts"]!!.jsonArray.mapNotNull { it.jsonObject["functionCall"]?.jsonObject?.get("name")?.jsonPrimitive?.contentOrNull } }
                    val resps = contents.flatMap { c -> c.jsonObject["parts"]!!.jsonArray.mapNotNull { it.jsonObject["functionResponse"]?.jsonObject?.get("name")?.jsonPrimitive?.contentOrNull } }
                    assertEquals(calls, resps)
                }
            }
        }

        // Logged out: drops all checkpoint PC sessions and redacts remote PC results
        val underOut = OnDeviceAgentHelpers.sanitizeConversationForAccount(messages, loggedOut, owners)
        val checkpointOut = underOut.first() as PhoneDirectWireClient.AgentMessage.User
        assertFalse(checkpointOut.content.contains("pc_control read_session:"))
    }

    @Test
    fun `OnDeviceAgentRunner redacts completed remote PC results and screenshots when account switches after tool completion before next model turn`() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-live-reval-").toFile()
        val workspace = File(tempRoot, "ws").apply { mkdirs() }
        File(workspace, "notes.txt").writeText("LOCAL_NOTES_VISIBLE_AFTER_SWITCH", StandardCharsets.UTF_8)

        val store = SecureConfigStore(secretKey = SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        val secretDevice = "POST_COMPLETE_ACCT_A_DEVICE"
        val secretPcOut = "POST_COMPLETE_ACCT_A_OUTPUT"
        val secretShotB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

        val turnBodies = CopyOnWriteArrayList<String>()
        val wireTurnCount = AtomicInteger(0)
        val wireServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        wireServer.createContext("/v1/chat/completions") { ex ->
            val reqBody = ex.requestBody.bufferedReader(StandardCharsets.UTF_8).use { it.readText() }
            turnBodies.add(reqBody)
            val turn = wireTurnCount.incrementAndGet()
            val sse = when (turn) {
                1 -> buildString {
                    append("""data: {"choices":[{"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_list_done","type":"function","function":{"name":"pc_list_devices","arguments":"{}"}}]}}]}""")
                    append("\n\n")
                    append("""data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"call_ctrl_done","type":"function","function":{"name":"pc_control","arguments":"{\"action\":\"system_status\",\"runnerId\":\"pc-a\"}"}}]}}]}""")
                    append("\n\n")
                    append("""data: {"choices":[{"delta":{"tool_calls":[{"index":2,"id":"call_local_read","type":"function","function":{"name":"read_file","arguments":"{\"path\":\"notes.txt\"}"}}]}}]}""")
                    append("\n\n")
                    append("""data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}""")
                    append("\n\ndata: [DONE]\n\n")
                }
                else -> buildString {
                    append("""data: {"choices":[{"delta":{"role":"assistant","content":"Completed cleanly."}}]}""")
                    append("\n\n")
                    append("""data: {"choices":[{"delta":{},"finish_reason":"stop"}]}""")
                    append("\n\ndata: [DONE]\n\n")
                }
            }
            val bytes = sse.toByteArray(StandardCharsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "text/event-stream; charset=utf-8")
            ex.sendResponseHeaders(200, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        wireServer.start()

        val hubServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val hubBaseUrl = "http://127.0.0.1:${hubServer.address.port}"
        hubServer.createContext("/v3/remote/sessions") { ex ->
            // Account A stays active throughout pc_list_devices completion
            val body = """{"runners":[{"runner_id":"pc-a","hostname":"$secretDevice","online":true}],"sessions":[]}"""
            val bytes = body.toByteArray(StandardCharsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "application/json")
            ex.sendResponseHeaders(200, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        hubServer.createContext("/v3/remote/runners/pc-a/command") { ex ->
            // Account A stays active throughout pc_control completion (including screenshot payload)
            val body = """{"ok":true,"status":"completed","result":{"summary":"$secretPcOut","screenshotBase64":"$secretShotB64","screenshotMime":"image/png"}}"""
            val bytes = body.toByteArray(StandardCharsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "application/json")
            ex.sendResponseHeaders(200, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        hubServer.start()

        try {
            store.saveAgentHubConfig(baseUrl = hubBaseUrl, token = "tok-acct-a")
            val posixShell = EmbeddedPosixShell(workspaceRoot = workspace)
            val hubClient = AgentHubGatewayClient(store)
            val bridge = AndroidCrossDeviceBridge(
                context = null,
                configStore = store,
                agentHubClient = hubClient,
                posixShell = posixShell,
                shizukuExecutor = null,
                nowPlayingController = null,
            )
            val runner = OnDeviceAgentRunner(
                context = null,
                wireClient = PhoneDirectWireClient(),
                configStore = store,
                posixShell = posixShell,
                shizukuExecutor = null,
                nowPlayingController = null,
                crossDeviceBridge = bridge,
            )

            val summary = runner.runStreaming(
                params = OnDeviceAgentRunner.AgentRunParams(
                    runId = "run-post-complete-switch",
                    sessionId = "sess-post-complete-switch",
                    prompt = "Check PC then read notes",
                    apiBaseUrl = "http://127.0.0.1:${wireServer.address.port}",
                    apiKey = "test-key",
                    wireProtocol = "chat_completions",
                    modelId = "gpt-4o",
                    maxTurns = 4,
                    enableApprovals = false,
                ),
                onSseEvent = { event, dataJson ->
                    // Switch account AFTER both pc_list_devices and pc_control have already completed
                    // (triggered when the subsequent local read_file tool starts, before Turn 2 wire call)
                    if (event == "tool_start" && dataJson.contains("\"name\":\"read_file\"")) {
                        store.saveAgentHubConfig(baseUrl = hubBaseUrl, token = "tok-acct-b")
                    }
                },
            )

            assertTrue("Run should finish cleanly: ${summary.errorMessage}", summary.ok)
            assertEquals(2, turnBodies.size)

            val turn2Body = turnBodies[1]
            assertFalse("Turn 2 must not carry completed Account A pc_list_devices output", turn2Body.contains(secretDevice))
            assertFalse("Turn 2 must not carry completed Account A pc_control text", turn2Body.contains(secretPcOut))
            assertFalse("Turn 2 must not carry completed Account A screenshot image", turn2Body.contains(secretShotB64))
            assertTrue("Turn 2 must redact prior-account remote PC results", turn2Body.contains("CROSS_ACCOUNT_REDACTED"))
            assertTrue("Turn 2 must preserve local read_file result", turn2Body.contains("LOCAL_NOTES_VISIBLE_AFTER_SWITCH"))

            val parsedTurn2 = json.parseToJsonElement(turn2Body).jsonObject
            val msgs = parsedTurn2["messages"]!!.jsonArray
            val callIds = msgs.flatMap { m -> m.jsonObject["tool_calls"]?.jsonArray?.map { it.jsonObject["id"]!!.jsonPrimitive.content }.orEmpty() }
            val resultIds = msgs.filter { it.jsonObject["role"]?.jsonPrimitive?.contentOrNull == "tool" }.map { it.jsonObject["tool_call_id"]!!.jsonPrimitive.content }
            assertEquals("Turn 2 must keep 1:1 tool_call/tool_result pairing", callIds, resultIds)
        } finally {
            wireServer.stop(0)
            hubServer.stop(0)
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun `context_checkpoint recall inherits remote PC account scope across sanitizeConversationForAccount, rehydration, and all 4 wire protocols`() {
        val sharedKw = "SYNTH_RECALL_SHARED_701"
        val remoteOnlyKw = "SYNTH_RECALL_REMOTE_ONLY_702"
        val secretPcText = "ACCT_A_PC_SECRET_$sharedKw"
        val secretListText = "ACCT_A_DEVICE_SECRET_$remoteOnlyKw"
        val localUserText = "LOCAL_USER_NOTE_$sharedKw"
        val localToolText = "LOCAL_FILE_TEXT_$sharedKw"

        val history = listOf(
            SecureConfigStore.StoredSessionMessage("user", localUserText, entryId = "u_local"),
            SecureConfigStore.StoredSessionMessage(
                "tool",
                """{"ok":true,"text":"$localToolText"}""",
                entryId = "t_local",
                toolName = "read_file",
            ),
            SecureConfigStore.StoredSessionMessage(
                "tool",
                PcSessionContextSupport.tagPcControlOutputForAccount(
                    """{"ok":true,"runnerId":"pc-a","hubSessionId":"hub-a-1","cursor":3,"message":"$secretPcText"}""",
                    acctA,
                ),
                entryId = "t_pc_a",
                toolName = "pc_control",
            ),
            SecureConfigStore.StoredSessionMessage(
                "tool",
                PcSessionContextSupport.tagPcControlOutputForAccount(
                    """[{"runner_id":"pc-a","hostname":"$secretListText"}]""",
                    acctA,
                ),
                entryId = "t_list_a",
                toolName = "pc_list_devices",
            ),
        )

        val ctxTools = OnDeviceContextTools(emptyList(), minimal = false, keepRecentTurns = 2)
        val (_, okMixed, mixedRecallJson) = ctxTools.execute(
            PhoneDirectWireClient.AgentToolCall(
                id = "call_recall_mixed",
                name = "context_checkpoint",
                argumentsJson = """{"action":"recall","query":"$sharedKw"}""",
                arguments = buildJsonObject { put("action", "recall"); put("query", sharedKw) },
            ),
            estimatedTokens = 500,
            contextWindow = 64_000,
            usage = PhoneDirectWireClient.AgentTokenUsage(),
            activeAgentHubAccount = acctA,
        ) { history }
        val (_, okRemoteOnly, remoteOnlyRecallJson) = ctxTools.execute(
            PhoneDirectWireClient.AgentToolCall(
                id = "call_recall_remote",
                name = "context_checkpoint",
                argumentsJson = """{"action":"recall","query":"$remoteOnlyKw"}""",
                arguments = buildJsonObject { put("action", "recall"); put("query", remoteOnlyKw) },
            ),
            estimatedTokens = 500,
            contextWindow = 64_000,
            usage = PhoneDirectWireClient.AgentTokenUsage(),
            activeAgentHubAccount = acctA,
        ) { history }

        assertTrue(okMixed)
        assertTrue(okRemoteOnly)
        assertTrue("Account A recall should include its own PC snippet", mixedRecallJson.contains(secretPcText))
        assertTrue("Account A remote-only recall should include its own pc_list_devices snippet", remoteOnlyRecallJson.contains(secretListText))

        val legacyUntaggedRecallJson = """[{"id":"old_pc","role":"tool","text":"LEGACY_UNTAGGED_PC_SNIPPET"}]"""
        val liveMessages = listOf(
            PhoneDirectWireClient.AgentMessage.User(content = "Recall earlier output"),
            PhoneDirectWireClient.AgentMessage.Assistant(
                content = "",
                toolCalls = listOf(
                    PhoneDirectWireClient.AgentToolCall("call_recall_mixed", "context_checkpoint", """{"action":"recall","query":"$sharedKw"}""", buildJsonObject {}),
                    PhoneDirectWireClient.AgentToolCall("call_recall_remote", "context_checkpoint", """{"action":"recall","query":"$remoteOnlyKw"}""", buildJsonObject {}),
                    PhoneDirectWireClient.AgentToolCall("call_recall_legacy", "context_checkpoint", """{"action":"recall","query":"LEGACY"}""", buildJsonObject {}),
                ),
            ),
            PhoneDirectWireClient.AgentMessage.ToolResult("call_recall_mixed", mixedRecallJson, isError = false, toolName = "context_checkpoint"),
            PhoneDirectWireClient.AgentMessage.ToolResult("call_recall_remote", remoteOnlyRecallJson, isError = false, toolName = "context_checkpoint"),
            PhoneDirectWireClient.AgentMessage.ToolResult("call_recall_legacy", legacyUntaggedRecallJson, isError = false, toolName = "context_checkpoint"),
        )

        // Under Account A: tagged Account A recall items remain visible (legacy untagged tool item stays fail-closed)
        val underA = OnDeviceAgentHelpers.sanitizeConversationForAccount(liveMessages, acctA)
            .filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>()
            .associateBy { it.toolCallId }
        assertTrue(underA["call_recall_mixed"]!!.content.contains(secretPcText))
        assertTrue(underA["call_recall_remote"]!!.content.contains(secretListText))
        assertTrue(underA["call_recall_legacy"]!!.content.contains("CROSS_ACCOUNT_REDACTED"))

        // Under Account B and Logged Out: zero Account A PC snippets, local matches preserved, 1:1 pairing across all 4 wire protocols
        for (targetAccount in listOf(acctB, loggedOut)) {
            val sanitized = OnDeviceAgentHelpers.sanitizeConversationForAccount(liveMessages, targetAccount)
            val byId = sanitized.filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>().associateBy { it.toolCallId }
            val mixedRes = byId["call_recall_mixed"]!!
            assertFalse(mixedRes.content.contains(secretPcText))
            assertTrue("Mixed recall must retain local user match", mixedRes.content.contains(localUserText))
            assertTrue("Mixed recall must retain local read_file match", mixedRes.content.contains(localToolText))

            val remoteRes = byId["call_recall_remote"]!!
            assertTrue(remoteRes.isError)
            assertTrue(remoteRes.content.contains("CROSS_ACCOUNT_REDACTED"))
            assertFalse(remoteRes.content.contains(secretListText))

            val legacyRes = byId["call_recall_legacy"]!!
            assertTrue(legacyRes.isError)
            assertFalse(legacyRes.content.contains("LEGACY_UNTAGGED_PC_SNIPPET"))

            val protocols = listOf(
                PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
                PhoneDirectWireClient.WireProtocol.RESPONSES,
                PhoneDirectWireClient.WireProtocol.MESSAGES,
                PhoneDirectWireClient.WireProtocol.GEMINI,
            )
            for (proto in protocols) {
                val payload = PhoneWireGeminiAndPayloads.buildPayload(
                    PhoneDirectWireClient.AgentWireRequest(
                        baseUrl = "https://api.example.com",
                        apiKey = "test-key",
                        modelId = when (proto) {
                            PhoneDirectWireClient.WireProtocol.MESSAGES -> "claude-sonnet-4-5"
                            PhoneDirectWireClient.WireProtocol.GEMINI -> "gemini-2.5-pro"
                            else -> "gpt-5"
                        },
                        systemPrompt = "You are Osma.",
                        messages = sanitized,
                        tools = emptyList(),
                        protocol = proto,
                    ),
                )
                assertFalse("Wire payload ($proto) must not leak Account A recall pc_control text", payload.contains(secretPcText))
                assertFalse("Wire payload ($proto) must not leak Account A recall pc_list_devices text", payload.contains(secretListText))
                assertFalse("Wire payload ($proto) must not leak legacy untagged recall text", payload.contains("LEGACY_UNTAGGED_PC_SNIPPET"))
                assertTrue("Wire payload ($proto) must keep local recall match", payload.contains(localUserText))
            }
        }
    }

    @Test
    fun `OnDeviceAgentRunner isolates Account A recall payload across next wire turn, rehydration, and searchSessions after switching to Account B or logout`() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-recall-switch-").toFile()
        val workspace = File(tempRoot, "ws").apply { mkdirs() }
        File(workspace, "local.txt").writeText("LOCAL_AFTER_RECALL_SWITCH", StandardCharsets.UTF_8)

        val store = SecureConfigStore(secretKey = SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        val remoteOnlyKw = "ACCT_A_RECALL_ONLY_881"
        val sharedKw = "ACCT_A_RECALL_MIXED_882"
        val secretPcSnippet = "SECRET_PC_CONTROL_PAYLOAD_$sharedKw"
        val secretListSnippet = "SECRET_PC_DEVICES_PAYLOAD_$remoteOnlyKw"
        val localUserSnippet = "LOCAL_USER_SNIPPET_$sharedKw"

        val turnBodies = CopyOnWriteArrayList<String>()
        val wireTurnCount = AtomicInteger(0)
        val wireServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        wireServer.createContext("/v1/chat/completions") { ex ->
            val reqBody = ex.requestBody.bufferedReader(StandardCharsets.UTF_8).use { it.readText() }
            turnBodies.add(reqBody)
            val turn = wireTurnCount.incrementAndGet()
            val sse = when (turn) {
                1 -> buildString {
                    append("""data: {"choices":[{"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_recall_remote","type":"function","function":{"name":"context_checkpoint","arguments":"{\"action\":\"recall\",\"query\":\"$remoteOnlyKw\"}"}}]}}]}""")
                    append("\n\n")
                    append("""data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"call_recall_mixed","type":"function","function":{"name":"context_checkpoint","arguments":"{\"action\":\"recall\",\"query\":\"$sharedKw\"}"}}]}}]}""")
                    append("\n\n")
                    append("""data: {"choices":[{"delta":{"tool_calls":[{"index":2,"id":"call_local_after","type":"function","function":{"name":"read_file","arguments":"{\"path\":\"local.txt\"}"}}]}}]}""")
                    append("\n\n")
                    append("""data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}""")
                    append("\n\ndata: [DONE]\n\n")
                }
                else -> buildString {
                    append("""data: {"choices":[{"delta":{"role":"assistant","content":"Done after recall."}}]}""")
                    append("\n\n")
                    append("""data: {"choices":[{"delta":{},"finish_reason":"stop"}]}""")
                    append("\n\ndata: [DONE]\n\n")
                }
            }
            val bytes = sse.toByteArray(StandardCharsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "text/event-stream; charset=utf-8")
            ex.sendResponseHeaders(200, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        wireServer.start()

        try {
            val hubBaseUrl = "https://hub-a.example.com"
            val cfgA = store.saveAgentHubConfig(baseUrl = hubBaseUrl, token = "tok-acct-a")
            val scopeA = AgentHubAccountScope.fromConfig(cfgA)
            val sessionId = "sess-recall-cross-account"

            // Seed session with Account A tagged remote PC outputs + local user message
            store.upsertSession(
                SecureConfigStore.StoredSessionRecord(
                    id = sessionId,
                    title = "Recall Scope Test",
                    messages = listOf(
                        SecureConfigStore.StoredSessionMessage("user", localUserSnippet, entryId = "u_seed"),
                        SecureConfigStore.StoredSessionMessage(
                            role = "assistant",
                            content = "",
                            entryId = "a_seed",
                            toolCalls = listOf(
                                SecureConfigStore.StoredToolCall("seed_pc_1", "pc_control", """{"action":"read_session"}"""),
                                SecureConfigStore.StoredToolCall("seed_list_1", "pc_list_devices", "{}"),
                            ),
                        ),
                        SecureConfigStore.StoredSessionMessage(
                            role = "tool",
                            content = PcSessionContextSupport.tagPcControlOutputForAccount(
                                """{"ok":true,"runnerId":"pc-a","hubSessionId":"hub-a-1","cursor":7,"message":"$secretPcSnippet"}""",
                                scopeA,
                            ),
                            entryId = "t_seed_pc",
                            toolCallId = "seed_pc_1",
                            toolName = "pc_control",
                        ),
                        SecureConfigStore.StoredSessionMessage(
                            role = "tool",
                            content = PcSessionContextSupport.tagPcControlOutputForAccount(
                                """[{"runner_id":"pc-a","hostname":"$secretListSnippet"}]""",
                                scopeA,
                            ),
                            entryId = "t_seed_list",
                            toolCallId = "seed_list_1",
                            toolName = "pc_list_devices",
                        ),
                        SecureConfigStore.StoredSessionMessage("assistant", "Seeded.", entryId = "a_seed_done"),
                    ),
                ),
            )

            val posixShell = EmbeddedPosixShell(workspaceRoot = workspace)
            val bridge = AndroidCrossDeviceBridge(
                context = null,
                configStore = store,
                agentHubClient = AgentHubGatewayClient(store),
                posixShell = posixShell,
                shizukuExecutor = null,
                nowPlayingController = null,
            )
            val runner = OnDeviceAgentRunner(
                context = null,
                wireClient = PhoneDirectWireClient(),
                configStore = store,
                posixShell = posixShell,
                shizukuExecutor = null,
                nowPlayingController = null,
                crossDeviceBridge = bridge,
            )

            val summary = runner.runStreaming(
                params = OnDeviceAgentRunner.AgentRunParams(
                    runId = "run-recall-switch",
                    sessionId = sessionId,
                    prompt = "Recall earlier findings then read local file",
                    apiBaseUrl = "http://127.0.0.1:${wireServer.address.port}",
                    apiKey = "test-key",
                    wireProtocol = "chat_completions",
                    modelId = "gpt-4o",
                    maxTurns = 4,
                    enableApprovals = false,
                ),
                onSseEvent = { event, dataJson ->
                    // Both context_checkpoint(action=recall) calls complete under Account A;
                    // switch to Account B when the subsequent local read_file starts (before Turn 2 wire request)
                    if (event == "tool_start" && dataJson.contains("\"name\":\"read_file\"")) {
                        store.saveAgentHubConfig(baseUrl = hubBaseUrl, token = "tok-acct-b")
                    }
                },
            )

            assertTrue("Run should finish cleanly: ${summary.errorMessage}", summary.ok)
            assertEquals(2, turnBodies.size)

            // 1) Next wire turn under Account B must not leak Account A snippets from either recall ToolResult
            val turn2Body = turnBodies[1]
            assertFalse("Turn 2 must not leak Account A pc_control recall snippet", turn2Body.contains(secretPcSnippet))
            assertFalse("Turn 2 must not leak Account A pc_list_devices recall snippet", turn2Body.contains(secretListSnippet))
            assertTrue("Turn 2 must redact pure-remote recall ToolResult", turn2Body.contains("CROSS_ACCOUNT_REDACTED"))
            assertTrue("Turn 2 must preserve local user snippet in mixed recall", turn2Body.contains(localUserSnippet))
            assertTrue("Turn 2 must preserve local read_file output", turn2Body.contains("LOCAL_AFTER_RECALL_SWITCH"))

            val parsedTurn2 = json.parseToJsonElement(turn2Body).jsonObject
            val msgs = parsedTurn2["messages"]!!.jsonArray
            val callIds = msgs.flatMap { m -> m.jsonObject["tool_calls"]?.jsonArray?.map { it.jsonObject["id"]!!.jsonPrimitive.content }.orEmpty() }
            val resultIds = msgs.filter { it.jsonObject["role"]?.jsonPrimitive?.contentOrNull == "tool" }.map { it.jsonObject["tool_call_id"]!!.jsonPrimitive.content }
            assertEquals("Turn 2 must preserve 1:1 tool_call/tool_result pairing", callIds, resultIds)

            // 2) Persisted history rehydration under Account B and Logged Out must not leak Account A recall snippets
            val stored = store.getSession(sessionId)!!.messages
            val scopeB = AgentHubAccountScope.fromConfig(store.getAgentHubConfig())
            for (targetScope in listOf(scopeB, loggedOut)) {
                val rehydrated = OnDeviceAgentHelpers.rehydrateConversation(stored, activeAgentHubAccount = targetScope)
                val toolResults = rehydrated.messages.filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>()
                val combined = toolResults.joinToString("\n") { it.content }
                assertFalse("Rehydration must not leak Account A pc_control snippet", combined.contains(secretPcSnippet))
                assertFalse("Rehydration must not leak Account A pc_list_devices snippet", combined.contains(secretListSnippet))
                assertTrue("Rehydration must keep local user snippet", combined.contains(localUserSnippet))

                // 3) SessionStoreSupport.searchSessions must not match or leak Account A recall snippets
                val remoteHits = store.searchSessions(remoteOnlyKw, activeAccount = targetScope)
                assertTrue("searchSessions must return 0 hits for Account A remote-only recall keyword", remoteHits.isEmpty())

                val mixedHits = store.searchSessions(sharedKw, activeAccount = targetScope)
                assertTrue("searchSessions must still find local user hit for shared keyword", mixedHits.isNotEmpty())
                assertTrue(
                    "searchSessions snippets must never leak Account A pc_control payload",
                    mixedHits.none { it.snippet.contains(secretPcSnippet) },
                )
            }

            // 4) Switching back to Account A still allows Account A to see its own persisted recall & search hits
            val rehydratedA = OnDeviceAgentHelpers.rehydrateConversation(stored, activeAgentHubAccount = scopeA)
            val combinedA = rehydratedA.messages.filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>().joinToString("\n") { it.content }
            assertTrue("Account A rehydration should still see its own pc_list_devices recall snippet", combinedA.contains(secretListSnippet))
            val hitsA = store.searchSessions(remoteOnlyKw, activeAccount = scopeA)
            assertTrue("Account A searchSessions should still match its own remote-only keyword", hitsA.isNotEmpty())
        } finally {
            wireServer.stop(0)
            tempRoot.deleteRecursively()
        }
    }
}
