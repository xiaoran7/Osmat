package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.OnDeviceContextTools
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.PcSessionContextSupport
import dev.tanner.osmat.security.PcSessionContextSupport.AgentHubAccountScope
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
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
 * Offline synthetic regressions for legacy persisted tool messages with empty `toolName`
 * (e.g. `call_ctrl_a` paired with assistant `pc_control`), untagged unnamed tool entries,
 * and non-PC tools carrying account tags across search, recall, live sanitization, and SSE.
 *
 * Author: Tanner
 */
class AndroidEmptyToolNameAccountScopeTest {

    private val json = Json { ignoreUnknownKeys = true }
    private val loggedOut = AgentHubAccountScope.fromConfig(SecureConfigStore.AgentHubGatewayConfig())

    @Test
    fun `empty toolName pc_control fixture call_ctrl_a and tagged or unnamed tools are blocked in search, recall, and Account B SSE`() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-empty-toolname-scope-").toFile()
        val workspace = File(tempRoot, "workspace").apply { mkdirs() }
        val store = SecureConfigStore(secretKey = SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))

        val sharedKw = "CALL_CTRL_A_KW_771"
        val secretCtrlA = "SECRET_CTRL_A_EMPTY_NAME_$sharedKw"
        val untaggedUnnamedSecret = "UNTAGGED_UNNAMED_TOOL_$sharedKw"
        val taggedOtherSecret = "TAGGED_OTHER_TOOL_A_$sharedKw"
        val localFileSecret = "LOCAL_READ_FILE_VISIBLE_$sharedKw"

        val turnBodies = CopyOnWriteArrayList<String>()
        val sseEvents = CopyOnWriteArrayList<Pair<String, String>>()
        val turnCounter = AtomicInteger(0)
        val wireServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        wireServer.createContext("/v1/chat/completions") { ex ->
            turnBodies.add(ex.requestBody.bufferedReader(StandardCharsets.UTF_8).use { it.readText() })
            val turn = turnCounter.incrementAndGet()
            val sse = when (turn) {
                1 -> buildString {
                    append("""data: {"choices":[{"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_recall_b","type":"function","function":{"name":"context_checkpoint","arguments":"{\"action\":\"recall\",\"query\":\"$sharedKw\"}"}}]}}]}""")
                    append("\n\n")
                    append("""data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}""")
                    append("\n\ndata: [DONE]\n\n")
                }
                else -> buildString {
                    append("""data: {"choices":[{"delta":{"role":"assistant","content":"Recall complete under Account B."}}]}""")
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
            val scopeA = AgentHubAccountScope.fromConfig(store.saveAgentHubConfig(baseUrl = hubBaseUrl, token = "tok-acct-a"))
            val scopeB = AgentHubAccountScope.fromConfig(store.saveAgentHubConfig(baseUrl = hubBaseUrl, token = "tok-acct-b"))

            val taggedControlA = PcSessionContextSupport.tagPcControlOutputForAccount(
                """{"ok":true,"runnerId":"pc-a","hubSessionId":"hub-a-1","cursor":5,"message":"$secretCtrlA"}""",
                scopeA,
            )
            val taggedOtherA = PcSessionContextSupport.tagPcControlOutputForAccount(
                """{"ok":true,"detail":"$taggedOtherSecret"}""",
                scopeA,
            )

            val ctrlAMsg = SecureConfigStore.StoredSessionMessage("tool", taggedControlA, entryId = "t_ctrl_a", toolCallId = "call_ctrl_a", toolName = "")
            val unnamedUntaggedMsg = SecureConfigStore.StoredSessionMessage("tool", """{"ok":true,"detail":"$untaggedUnnamedSecret"}""", entryId = "t_orphan", toolCallId = "call_orphan", toolName = "")
            val taggedOtherMsg = SecureConfigStore.StoredSessionMessage("tool", taggedOtherA, entryId = "t_other_a", toolCallId = "call_other_a", toolName = "custom_tool")
            val localMsg = SecureConfigStore.StoredSessionMessage("tool", """{"ok":true,"text":"$localFileSecret"}""", entryId = "t_local", toolCallId = "call_local", toolName = "read_file")

            val messages = listOf(
                SecureConfigStore.StoredSessionMessage("user", "Inspect history", entryId = "u1"),
                SecureConfigStore.StoredSessionMessage(
                    role = "assistant",
                    content = "",
                    entryId = "a1",
                    toolCalls = listOf(
                        SecureConfigStore.StoredToolCall("call_ctrl_a", "pc_control", """{"action":"read_session"}"""),
                        SecureConfigStore.StoredToolCall("call_other_a", "custom_tool", "{}"),
                        SecureConfigStore.StoredToolCall("call_local", "read_file", """{"path":"notes.md"}"""),
                    ),
                ),
                ctrlAMsg,
                unnamedUntaggedMsg,
                taggedOtherMsg,
                localMsg,
                SecureConfigStore.StoredSessionMessage("assistant", "Checked.", entryId = "a2"),
            )
            val callIndex = PcSessionContextSupport.buildToolCallNameIndex(messages)

            // 1) Direct visibility helpers: Account B & Logged Out block call_ctrl_a (with or without callIndex), tagged custom tool, and unnamed untagged tool
            for (scope in listOf(scopeB, loggedOut)) {
                assertFalse(PcSessionContextSupport.isToolMessageVisibleForAccount(ctrlAMsg, scope, callIndex))
                assertFalse(PcSessionContextSupport.isToolMessageVisibleForAccount(ctrlAMsg, scope))
                assertEquals(null, PcSessionContextSupport.visibleToolContentForAccount(ctrlAMsg, scope, callIndex))
                assertEquals(null, PcSessionContextSupport.visibleToolContentForAccount(ctrlAMsg, scope))
                assertFalse(PcSessionContextSupport.isToolMessageVisibleForAccount(unnamedUntaggedMsg, scope, callIndex))
                assertFalse(PcSessionContextSupport.isToolMessageVisibleForAccount(taggedOtherMsg, scope, callIndex))
                assertTrue(PcSessionContextSupport.isToolMessageVisibleForAccount(localMsg, scope, callIndex))
            }
            assertTrue(PcSessionContextSupport.isToolMessageVisibleForAccount(ctrlAMsg, scopeA, callIndex))
            assertFalse("Untagged unnamed tool must fail-closed even under Account A", PcSessionContextSupport.isToolMessageVisibleForAccount(unnamedUntaggedMsg, scopeA, callIndex))

            // 2) Live sanitizeConversationForAccount also redacts unnamed and mismatched account-tagged ToolResults
            val liveMsgs = listOf(
                PhoneDirectWireClient.AgentMessage.User("check"),
                PhoneDirectWireClient.AgentMessage.ToolResult("call_orphan", """{"ok":true,"detail":"$untaggedUnnamedSecret"}""", false, ""),
                PhoneDirectWireClient.AgentMessage.ToolResult("call_other_a", taggedOtherA, false, "custom_tool"),
                PhoneDirectWireClient.AgentMessage.ToolResult("call_local", """{"ok":true,"text":"$localFileSecret"}""", false, "read_file"),
            )
            val sanitizedLiveB = OnDeviceAgentHelpers.sanitizeConversationForAccount(liveMsgs, scopeB)
                .filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>()
                .associateBy { it.toolCallId }
            assertTrue(sanitizedLiveB["call_orphan"]!!.content.contains("CROSS_ACCOUNT_REDACTED"))
            assertFalse(sanitizedLiveB["call_orphan"]!!.content.contains(untaggedUnnamedSecret))
            assertTrue(sanitizedLiveB["call_other_a"]!!.content.contains("CROSS_ACCOUNT_REDACTED"))
            assertFalse(sanitizedLiveB["call_other_a"]!!.content.contains(taggedOtherSecret))
            assertTrue(sanitizedLiveB["call_local"]!!.content.contains(localFileSecret))

            val sessionId = "sess-empty-toolname-ctrl-a"
            store.upsertSession(SecureConfigStore.StoredSessionRecord(id = sessionId, title = "Legacy Empty ToolName", messages = messages))

            // 3) searchSessions under Account B & Logged Out must not match/leak call_ctrl_a, tagged custom tool, or unnamed untagged tool
            for (scope in listOf(scopeB, loggedOut)) {
                val hits = store.searchSessions(sharedKw, activeAccount = scope)
                assertEquals("Only local read_file should match under $scope", 1, hits.size)
                assertTrue(hits[0].snippet.contains(localFileSecret))
                assertTrue(hits.none { it.snippet.contains(secretCtrlA) || it.snippet.contains(untaggedUnnamedSecret) || it.snippet.contains(taggedOtherSecret) })
                assertTrue("Direct query for call_ctrl_a must return empty under $scope", store.searchSessions(secretCtrlA, activeAccount = scope).isEmpty())
            }
            val hitsA = store.searchSessions(secretCtrlA, activeAccount = scopeA)
            assertTrue("Account A search should still match its own call_ctrl_a", hitsA.any { it.snippet.contains(secretCtrlA) })
            assertTrue("Account A search must still exclude untagged unnamed tool", store.searchSessions(untaggedUnnamedSecret, activeAccount = scopeA).isEmpty())

            // 4) Direct OnDeviceContextTools recall under Account B / Logged Out / Account A
            val ctxTools = OnDeviceContextTools(catalog = emptyList(), minimal = false, keepRecentTurns = 2)
            val recallCall = PhoneDirectWireClient.AgentToolCall(
                id = "call_direct_recall",
                name = "context_checkpoint",
                argumentsJson = """{"action":"recall","query":"$sharedKw"}""",
                arguments = buildJsonObject {
                    put("action", "recall")
                    put("query", sharedKw)
                },
            )
            for (scope in listOf(scopeB, loggedOut)) {
                val (_, ok, out) = ctxTools.execute(recallCall, 100, 4096, PhoneDirectWireClient.AgentTokenUsage(), activeAgentHubAccount = scope) { messages }
                assertTrue(ok)
                assertFalse("Recall must not leak call_ctrl_a under $scope", out.contains(secretCtrlA))
                assertFalse("Recall must not leak unnamed untagged tool under $scope", out.contains(untaggedUnnamedSecret))
                assertFalse("Recall must not leak tagged custom tool under $scope", out.contains(taggedOtherSecret))
                assertTrue("Recall must preserve local read_file under $scope", out.contains(localFileSecret))
            }
            val (_, okA, outA) = ctxTools.execute(recallCall, 100, 4096, PhoneDirectWireClient.AgentTokenUsage(), activeAgentHubAccount = scopeA) { messages }
            assertTrue(okA)
            val recallArrA = json.parseToJsonElement(outA).jsonArray
            val ctrlAItem = recallArrA.map { it.jsonObject }.firstOrNull { it["text"]?.jsonPrimitive?.contentOrNull?.contains(secretCtrlA) == true }
            assertTrue(
                "Account A recall should find call_ctrl_a and tag it with resolved toolName + account scope",
                ctrlAItem != null &&
                    ctrlAItem["toolName"]?.jsonPrimitive?.contentOrNull == "pc_control" &&
                    ctrlAItem[PcSessionContextSupport.PC_SESSION_ORIGIN_KEY]?.jsonPrimitive?.contentOrNull == scopeA.origin &&
                    ctrlAItem[PcSessionContextSupport.PC_SESSION_AUTH_FP_KEY]?.jsonPrimitive?.contentOrNull == scopeA.authFingerprint,
            )

            // 5) End-to-end OnDeviceAgentRunner under Account B executing recall: SSE & next wire turn must not contain Account A's call_ctrl_a content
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
                    runId = "run-empty-toolname-recall-b",
                    sessionId = sessionId,
                    prompt = "Recall $sharedKw",
                    apiBaseUrl = "http://127.0.0.1:${wireServer.address.port}",
                    apiKey = "test-key",
                    wireProtocol = "chat_completions",
                    modelId = "gpt-4o",
                    maxTurns = 3,
                    enableApprovals = false,
                ),
                onSseEvent = { event, dataJson -> sseEvents.add(event to dataJson) },
            )
            assertTrue("Runner should succeed under Account B: ${summary.errorMessage}", summary.ok)
            assertEquals(2, turnBodies.size)
            val sseCombined = sseEvents.joinToString("\n") { "${it.first}:${it.second}" }
            assertFalse("SSE stream under Account B must never leak Account A call_ctrl_a content", sseCombined.contains(secretCtrlA))
            assertFalse("SSE stream under Account B must never leak unnamed untagged tool content", sseCombined.contains(untaggedUnnamedSecret))
            assertFalse("SSE stream under Account B must never leak tagged custom tool content", sseCombined.contains(taggedOtherSecret))
            assertTrue("SSE tool_end should still include local read_file recall hit", sseCombined.contains(localFileSecret))
            assertFalse("Turn 2 wire body under Account B must never leak call_ctrl_a content", turnBodies[1].contains(secretCtrlA))
            assertTrue("Turn 2 wire body under Account B should preserve local read_file hit", turnBodies[1].contains(localFileSecret))
        } finally {
            wireServer.stop(0)
            tempRoot.deleteRecursively()
        }
    }
}
