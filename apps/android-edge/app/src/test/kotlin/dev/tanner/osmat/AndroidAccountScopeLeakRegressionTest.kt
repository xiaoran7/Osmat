package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.OnDeviceContextTools
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.keepalive.PhoneWireGeminiAndPayloads
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.push.AgentHubFcmPayloadHandler
import dev.tanner.osmat.security.PcSessionContextSupport
import dev.tanner.osmat.security.PcSessionContextSupport.AgentHubAccountScope
import dev.tanner.osmat.security.PcSessionContextSupport.PC_SESSION_AUTH_FP_KEY
import dev.tanner.osmat.security.PcSessionContextSupport.PC_SESSION_ORIGIN_KEY
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SessionStoreSupport
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.URI
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Regression suite for Android multi-account scope isolation across uncompacted replay,
 * context_checkpoint recall, session search, mid-run remote PC calls, concurrent
 * SecureConfigStore AgentHub config access, and AgentHubGatewayClient.login cleanup ordering.
 *
 * Author: Tanner
 */
class AndroidAccountScopeLeakRegressionTest {

    private val json = Json { ignoreUnknownKeys = true }

    private val acctA = AgentHubAccountScope.fromConfig(
        SecureConfigStore.AgentHubGatewayConfig(baseUrl = "https://hub-a.example.com", token = "tok-acct-a"),
    )
    private val acctB = AgentHubAccountScope.fromConfig(
        SecureConfigStore.AgentHubGatewayConfig(baseUrl = "https://hub-a.example.com", token = "tok-acct-b"),
    )
    private val acctOtherOrigin = AgentHubAccountScope.fromConfig(
        SecureConfigStore.AgentHubGatewayConfig(baseUrl = "https://hub-b.example.com", token = "tok-acct-a"),
    )
    private val loggedOut = AgentHubAccountScope.fromConfig(SecureConfigStore.AgentHubGatewayConfig())

    @Before
    fun setUp() {
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
    }

    @After
    fun tearDown() {
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
    }

    @Test
    fun `PcSessionContextSupport visibility helpers enforce fail-closed remote PC scoping`() {
        assertTrue(PcSessionContextSupport.isRemotePcToolName("pc_control"))
        assertTrue(PcSessionContextSupport.isRemotePcToolName("pc_list_devices"))
        assertTrue(PcSessionContextSupport.isRemotePcToolName(" PC_CONTROL "))
        assertFalse(PcSessionContextSupport.isRemotePcToolName("read_file"))
        assertFalse(PcSessionContextSupport.isRemotePcToolName(""))
        assertFalse(PcSessionContextSupport.isRemotePcToolName(null))

        val taggedA = PcSessionContextSupport.tagPcControlOutputForAccount(
            """{"ok":true,"runnerId":"pc-a","hubSessionId":"hub-a","cursor":1}""",
            acctA,
        )
        val pcMsgA = SecureConfigStore.StoredSessionMessage("tool", taggedA, toolName = "pc_control")
        val listMsgA = SecureConfigStore.StoredSessionMessage("tool", taggedA, toolName = "pc_list_devices")
        val untaggedMsg = SecureConfigStore.StoredSessionMessage("tool", """{"ok":true,"devices":["legacy-pc"]}""", toolName = "pc_list_devices")
        val malformedMsg = SecureConfigStore.StoredSessionMessage("tool", "not-json-payload", toolName = "pc_control")
        val localToolMsg = SecureConfigStore.StoredSessionMessage("tool", """{"ok":true,"content":"hello"}""", toolName = "read_file")
        val userMsg = SecureConfigStore.StoredSessionMessage("user", "hello")

        assertTrue(PcSessionContextSupport.isToolMessageVisibleForAccount(pcMsgA, acctA))
        assertTrue(PcSessionContextSupport.isToolMessageVisibleForAccount(listMsgA, acctA))
        assertFalse(PcSessionContextSupport.isToolMessageVisibleForAccount(pcMsgA, acctB))
        assertFalse(PcSessionContextSupport.isToolMessageVisibleForAccount(listMsgA, acctB))
        assertFalse(PcSessionContextSupport.isToolMessageVisibleForAccount(pcMsgA, acctOtherOrigin))
        assertFalse(PcSessionContextSupport.isToolMessageVisibleForAccount(pcMsgA, loggedOut))
        assertFalse(PcSessionContextSupport.isToolMessageVisibleForAccount(untaggedMsg, acctA))
        assertFalse(PcSessionContextSupport.isToolMessageVisibleForAccount(untaggedMsg, loggedOut))
        assertFalse(PcSessionContextSupport.isToolMessageVisibleForAccount(malformedMsg, acctA))
        assertTrue(PcSessionContextSupport.isToolMessageVisibleForAccount(pcMsgA, null))
        assertTrue(PcSessionContextSupport.isToolMessageVisibleForAccount(localToolMsg, loggedOut))
        assertTrue(PcSessionContextSupport.isToolMessageVisibleForAccount(userMsg, loggedOut))

        val redacted = json.parseToJsonElement(PcSessionContextSupport.redactedCrossAccountToolContent("pc_list_devices")).jsonObject
        assertEquals(false, redacted["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(true, redacted["redacted"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("CROSS_ACCOUNT_REDACTED", redacted["code"]?.jsonPrimitive?.contentOrNull)
        assertEquals("pc_list_devices", redacted["tool"]?.jsonPrimitive?.contentOrNull)
    }

    @Test
    fun `uncompacted rehydrateConversation redacts prior-account remote PC outputs and preserves 1-to-1 wire pairing`() {
        val secretA = "SECRET_ACCT_A_HOST_42"
        val secretLegacy = "SECRET_LEGACY_UNTAGGED_99"
        val visibleB = "VISIBLE_ACCT_B_HOST_77"
        val localFile = "LOCAL_NOTES_CONTENT"

        val taggedListA = PcSessionContextSupport.tagPcControlOutputForAccount(
            """{"ok":true,"devices":[{"runnerId":"pc-a","name":"$secretA"}]}""",
            acctA,
        )
        val taggedControlA = PcSessionContextSupport.tagPcControlOutputForAccount(
            """{"ok":true,"runnerId":"pc-a","hubSessionId":"hub-a-1","cursor":5,"message":"$secretA"}""",
            acctA,
        )
        val taggedControlB = PcSessionContextSupport.tagPcControlOutputForAccount(
            """{"ok":true,"runnerId":"pc-b","hubSessionId":"hub-b-1","cursor":2,"message":"$visibleB"}""",
            acctB,
        )

        val stored = listOf(
            SecureConfigStore.StoredSessionMessage("user", "Check devices and local file"),
            SecureConfigStore.StoredSessionMessage(
                role = "assistant",
                content = "",
                toolCalls = listOf(
                    SecureConfigStore.StoredToolCall("call_list_a", "pc_list_devices", "{}"),
                    SecureConfigStore.StoredToolCall("call_ctrl_a", "pc_control", """{"action":"read_session"}"""),
                    SecureConfigStore.StoredToolCall("call_legacy", "pc_control", """{"action":"read_session"}"""),
                    SecureConfigStore.StoredToolCall("call_local", "read_file", """{"path":"notes.md"}"""),
                ),
            ),
            SecureConfigStore.StoredSessionMessage("tool", taggedListA, toolCallId = "call_list_a", toolName = "pc_list_devices"),
            SecureConfigStore.StoredSessionMessage("tool", taggedControlA, toolCallId = "call_ctrl_a", toolName = ""),
            SecureConfigStore.StoredSessionMessage("tool", """{"ok":true,"message":"$secretLegacy"}""", toolCallId = "call_legacy", toolName = "pc_control"),
            SecureConfigStore.StoredSessionMessage("tool", """{"ok":true,"text":"$localFile"}""", toolCallId = "call_local", toolName = "read_file"),
            SecureConfigStore.StoredSessionMessage(
                role = "assistant",
                content = "",
                toolCalls = listOf(SecureConfigStore.StoredToolCall("call_ctrl_b", "pc_control", """{"action":"read_session"}""")),
            ),
            SecureConfigStore.StoredSessionMessage("tool", taggedControlB, toolCallId = "call_ctrl_b", toolName = "pc_control"),
            SecureConfigStore.StoredSessionMessage("assistant", "All checked."),
        )

        val rehydratedB = OnDeviceAgentHelpers.rehydrateConversation(stored, activeAgentHubAccount = acctB)
        val toolResultsB = rehydratedB.messages.filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>()
        assertEquals(5, toolResultsB.size)

        val byIdB = toolResultsB.associateBy { it.toolCallId }
        for (redactedId in listOf("call_list_a", "call_ctrl_a", "call_legacy")) {
            val res = byIdB[redactedId]
            assertNotNull(res)
            assertTrue("Expected isError=true for redacted $redactedId", res!!.isError)
            assertTrue(res.content.contains("CROSS_ACCOUNT_REDACTED"))
            assertFalse(res.content.contains(secretA))
            assertFalse(res.content.contains(secretLegacy))
        }
        assertTrue(byIdB["call_local"]!!.content.contains(localFile))
        assertTrue(byIdB["call_ctrl_b"]!!.content.contains(visibleB))
        assertFalse(byIdB["call_ctrl_b"]!!.isError)

        // Verify 1:1 tool_call/tool_result pairing across OpenAI, Anthropic, and Gemini wire payloads
        val protocols = listOf(
            PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
            PhoneDirectWireClient.WireProtocol.RESPONSES,
            PhoneDirectWireClient.WireProtocol.MESSAGES,
            PhoneDirectWireClient.WireProtocol.GEMINI,
        )
        for (proto in protocols) {
            val req = PhoneDirectWireClient.AgentWireRequest(
                baseUrl = "https://api.example.com",
                apiKey = "test-key",
                modelId = when (proto) {
                    PhoneDirectWireClient.WireProtocol.MESSAGES -> "claude-sonnet-4-5"
                    PhoneDirectWireClient.WireProtocol.GEMINI -> "gemini-2.5-pro"
                    else -> "gpt-5"
                },
                systemPrompt = "You are Osma.",
                messages = rehydratedB.messages,
                tools = emptyList(),
                protocol = proto,
            )
            val payloadStr = PhoneWireGeminiAndPayloads.buildPayload(req)
            assertFalse("Wire payload ($proto) must not leak Account A secret", payloadStr.contains(secretA))
            assertFalse("Wire payload ($proto) must not leak legacy secret", payloadStr.contains(secretLegacy))
            assertTrue("Wire payload ($proto) must keep Account B result", payloadStr.contains(visibleB))
            val parsed = json.parseToJsonElement(payloadStr).jsonObject
            when (proto) {
                PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS -> {
                    val msgs = parsed["messages"]!!.jsonArray
                    val callIds = msgs.flatMap { m ->
                        m.jsonObject["tool_calls"]?.jsonArray?.map { it.jsonObject["id"]!!.jsonPrimitive.content }.orEmpty()
                    }
                    val resultIds = msgs.filter { it.jsonObject["role"]?.jsonPrimitive?.contentOrNull == "tool" }
                        .map { it.jsonObject["tool_call_id"]!!.jsonPrimitive.content }
                    assertEquals(callIds, resultIds)
                }
                PhoneDirectWireClient.WireProtocol.RESPONSES -> {
                    val input = parsed["input"]!!.jsonArray
                    val callIds = input.filter { it.jsonObject["type"]?.jsonPrimitive?.contentOrNull == "function_call" }
                        .map { it.jsonObject["call_id"]!!.jsonPrimitive.content }
                    val outputIds = input.filter { it.jsonObject["type"]?.jsonPrimitive?.contentOrNull == "function_call_output" }
                        .map { it.jsonObject["call_id"]!!.jsonPrimitive.content }
                    assertEquals(callIds, outputIds)
                }
                PhoneDirectWireClient.WireProtocol.MESSAGES -> {
                    val msgs = parsed["messages"]!!.jsonArray
                    val useIds = msgs.flatMap { m ->
                        (m.jsonObject["content"] as? JsonArray).orEmpty()
                            .filter { it.jsonObject["type"]?.jsonPrimitive?.contentOrNull == "tool_use" }
                            .map { it.jsonObject["id"]!!.jsonPrimitive.content }
                    }
                    val resIds = msgs.flatMap { m ->
                        (m.jsonObject["content"] as? JsonArray).orEmpty()
                            .filter { it.jsonObject["type"]?.jsonPrimitive?.contentOrNull == "tool_result" }
                            .map { it.jsonObject["tool_use_id"]!!.jsonPrimitive.content }
                    }
                    assertEquals(useIds, resIds)
                }
                PhoneDirectWireClient.WireProtocol.GEMINI -> {
                    val contents = parsed["contents"]!!.jsonArray
                    val fnCalls = contents.flatMap { c ->
                        c.jsonObject["parts"]!!.jsonArray.mapNotNull { it.jsonObject["functionCall"]?.jsonObject?.get("name")?.jsonPrimitive?.contentOrNull }
                    }
                    val fnResps = contents.flatMap { c ->
                        c.jsonObject["parts"]!!.jsonArray.mapNotNull { it.jsonObject["functionResponse"]?.jsonObject?.get("name")?.jsonPrimitive?.contentOrNull }
                    }
                    assertEquals(fnCalls, fnResps)
                }
            }
        }

        // Logged out redacts ALL remote PC results while preserving local read_file
        val rehydratedOut = OnDeviceAgentHelpers.rehydrateConversation(stored, activeAgentHubAccount = loggedOut)
        val byIdOut = rehydratedOut.messages.filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>().associateBy { it.toolCallId }
        assertTrue(byIdOut["call_ctrl_b"]!!.content.contains("CROSS_ACCOUNT_REDACTED"))
        assertTrue(byIdOut["call_local"]!!.content.contains(localFile))
    }

    @Test
    fun `context_checkpoint recall excludes prior-account and untagged remote PC outputs`() {
        val keyword = "UNIQUE_RECALL_TOKEN"
        val history = listOf(
            SecureConfigStore.StoredSessionMessage("user", "normal user $keyword", entryId = "u1"),
            SecureConfigStore.StoredSessionMessage(
                "tool",
                PcSessionContextSupport.tagPcControlOutputForAccount("""{"ok":true,"msg":"acct-a $keyword"}""", acctA),
                entryId = "pc_a",
                toolName = "pc_control",
            ),
            SecureConfigStore.StoredSessionMessage(
                "tool",
                PcSessionContextSupport.tagPcControlOutputForAccount("""{"ok":true,"devices":["acct-a-dev $keyword"]}""", acctA),
                entryId = "list_a",
                toolName = "pc_list_devices",
            ),
            SecureConfigStore.StoredSessionMessage(
                "tool",
                """{"ok":true,"msg":"legacy-untagged $keyword"}""",
                entryId = "pc_legacy",
                toolName = "pc_control",
            ),
            SecureConfigStore.StoredSessionMessage(
                "tool",
                PcSessionContextSupport.tagPcControlOutputForAccount("""{"ok":true,"msg":"acct-b $keyword"}""", acctB),
                entryId = "pc_b",
                toolName = "pc_control",
            ),
        )
        val contextTools = OnDeviceContextTools(emptyList(), minimal = false, keepRecentTurns = 2)
        val recallCall = PhoneDirectWireClient.AgentToolCall(
            id = "call_recall_1",
            name = "context_checkpoint",
            argumentsJson = """{"action":"recall","query":"$keyword"}""",
            arguments = buildJsonObject { put("action", "recall"); put("query", keyword) },
        )

        val (_, okB, outB) = contextTools.execute(
            recallCall,
            estimatedTokens = 1000,
            contextWindow = 128_000,
            usage = PhoneDirectWireClient.AgentTokenUsage(),
            activeAgentHubAccount = acctB,
        ) { history }
        assertTrue(okB)
        val idsB = json.parseToJsonElement(outB).jsonArray.map { it.jsonObject["id"]!!.jsonPrimitive.content }
        assertEquals(listOf("pc_b", "u1"), idsB)

        val (_, okOut, outLoggedOut) = contextTools.execute(
            recallCall,
            estimatedTokens = 1000,
            contextWindow = 128_000,
            usage = PhoneDirectWireClient.AgentTokenUsage(),
            activeAgentHubAccount = loggedOut,
        ) { history }
        assertTrue(okOut)
        val idsOut = json.parseToJsonElement(outLoggedOut).jsonArray.map { it.jsonObject["id"]!!.jsonPrimitive.content }
        assertEquals(listOf("u1"), idsOut)
    }

    @Test
    fun `searchSessions and GET v1 sessions search exclude prior-account and untagged remote PC hits`() {
        val tempRoot = Files.createTempDirectory("osmat-search-scope-").toFile()
        val store = SecureConfigStore(secretKey = SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        try {
            val kw = "SEARCH_SCOPE_MARKER"
            val cfgA = store.saveAgentHubConfig(baseUrl = "https://hub-a.example.com", token = "tok-acct-a")
            val scopeA = AgentHubAccountScope.fromConfig(cfgA)
            val scopeB = AgentHubAccountScope.fromConfig(
                SecureConfigStore.AgentHubGatewayConfig(baseUrl = "https://hub-a.example.com", token = "tok-acct-b"),
            )

            fun singleMsgSession(id: String, updatedAt: Long, msg: SecureConfigStore.StoredSessionMessage) =
                SecureConfigStore.StoredSessionRecord(id = id, title = "Daily Work", modelId = "gpt-5", updatedAt = updatedAt, messages = listOf(msg))

            store.upsertSession(singleMsgSession("sess-search-user", 1_700_000_000_001L, SecureConfigStore.StoredSessionMessage("user", "normal note $kw", entryId = "e_user")))
            store.upsertSession(singleMsgSession("sess-search-pc-a", 1_700_000_000_002L, SecureConfigStore.StoredSessionMessage("tool", PcSessionContextSupport.tagPcControlOutputForAccount("""{"ok":true,"msg":"acct-a-pc $kw"}""", scopeA), entryId = "e_pc_a", toolName = "pc_control")))
            store.upsertSession(singleMsgSession("sess-search-list-a", 1_700_000_000_003L, SecureConfigStore.StoredSessionMessage("tool", PcSessionContextSupport.tagPcControlOutputForAccount("""{"ok":true,"devices":["acct-a-dev $kw"]}""", scopeA), entryId = "e_list_a", toolName = "pc_list_devices")))
            store.upsertSession(singleMsgSession("sess-search-untagged", 1_700_000_000_004L, SecureConfigStore.StoredSessionMessage("tool", """{"ok":true,"msg":"untagged-pc $kw"}""", entryId = "e_untagged", toolName = "pc_control")))
            store.upsertSession(singleMsgSession("sess-search-pc-b", 1_700_000_000_005L, SecureConfigStore.StoredSessionMessage("tool", PcSessionContextSupport.tagPcControlOutputForAccount("""{"ok":true,"msg":"acct-b-pc $kw"}""", scopeB), entryId = "e_pc_b", toolName = "pc_control")))

            // Direct SessionStoreSupport check
            val directB = SessionStoreSupport.searchSessions(store.listSessions(), kw, activeAccount = scopeB)
            assertEquals(setOf("e_pc_b", "e_user"), directB.mapNotNull { it.entryId }.toSet())

            LoopbackControlServer(
                requestedPort = 0,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
            ).use { server ->
                server.start()
                fun getSearch(query: String): List<String> {
                    val conn = (URI("${server.baseUrl}/v1/sessions/search?q=$query").toURL().openConnection() as HttpURLConnection).apply {
                        requestMethod = "GET"
                        server.authToken?.let { setRequestProperty("X-Osmat-Token", it) }
                    }
                    assertEquals(200, conn.responseCode)
                    val body = conn.inputStream.bufferedReader(StandardCharsets.UTF_8).use { it.readText() }
                    return json.parseToJsonElement(body).jsonObject["hits"]!!.jsonArray
                        .map { it.jsonObject["snippet"]!!.jsonPrimitive.content }
                }

                // Under Account A: sees Account A outputs + normal user note, not Account B or untagged
                val hitsA = getSearch(kw)
                assertTrue(hitsA.any { it.contains("acct-a-pc") })
                assertTrue(hitsA.any { it.contains("acct-a-dev") })
                assertFalse(hitsA.any { it.contains("acct-b-pc") })
                assertFalse(hitsA.any { it.contains("untagged-pc") })

                // Switch to Account B: zero Account A or untagged hits
                store.saveAgentHubConfig(baseUrl = "https://hub-a.example.com", token = "tok-acct-b")
                val hitsB = getSearch(kw)
                assertTrue(hitsB.any { it.contains("acct-b-pc") })
                assertTrue(hitsB.any { it.contains("normal note") })
                assertFalse(hitsB.any { it.contains("acct-a-pc") })
                assertFalse(hitsB.any { it.contains("acct-a-dev") })
                assertFalse(hitsB.any { it.contains("untagged-pc") })

                // Logout: zero remote PC hits, normal note remains searchable
                store.saveAgentHubConfig(clearAuth = true)
                val hitsOut = getSearch(kw)
                assertEquals(1, hitsOut.size)
                assertTrue(hitsOut.single().contains("normal note"))
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun `SecureConfigStore synchronizes AgentHub config and clears old credentials before updating baseUrl`() {
        val tempDir = Files.createTempDirectory("osmat-config-lock-").toFile()
        try {
            // 1. Verify strict clear-before-write ordering on origin switch
            val writeEvents = CopyOnWriteArrayList<Pair<String, Boolean>>()
            val recordingMap = object : LinkedHashMap<String, String>() {
                override fun put(key: String, value: String): String? {
                    writeEvents.add(key to true)
                    return super.put(key, value)
                }

                override fun remove(key: String): String? {
                    writeEvents.add(key to false)
                    return super.remove(key)
                }
            }
            val orderedStore = SecureConfigStore(
                secretKey = SecureConfigStore.generateJvmTestKey(),
                backingMap = recordingMap,
                storageDir = tempDir,
            )
            orderedStore.saveAgentHubConfig(
                baseUrl = "https://origin-a.example.com",
                token = "tok-a",
                cfClientId = "cf-id-a",
                cfClientSecret = "cf-sec-a",
            )
            writeEvents.clear()
            orderedStore.saveAgentHubConfig(
                baseUrl = "https://origin-b.example.com",
                cookie = "agent_pulse_session=cook-b",
                cfClientId = "cf-id-b",
                cfClientSecret = "cf-sec-b",
            )
            val baseUrlWriteIdx = writeEvents.indexOfFirst { it.first == "agenthub_base_url" && it.second }
            val tokenRemoveIdx = writeEvents.indexOfFirst { it.first == "agenthub_token" && !it.second }
            val cfIdMutationIdx = writeEvents.indexOfFirst { it.first == "agenthub_cf_id" }
            val cfSecretMutationIdx = writeEvents.indexOfFirst { it.first == "agenthub_cf_secret" }
            assertTrue("Old token must be cleared before baseUrl write", tokenRemoveIdx in 0 until baseUrlWriteIdx)
            assertTrue("Old CF client ID must be cleared or replaced before baseUrl write", cfIdMutationIdx in 0 until baseUrlWriteIdx)
            assertTrue("Old CF secret must be cleared or replaced before baseUrl write", cfSecretMutationIdx in 0 until baseUrlWriteIdx)
            assertEquals("cf-id-b", orderedStore.getAgentHubConfig().cfClientId)
            assertEquals("cf-sec-b", orderedStore.getAgentHubConfig().cfClientSecret)

            // Origin switch without replacement CF credentials must remove them before baseUrl write.
            writeEvents.clear()
            orderedStore.saveAgentHubConfig(baseUrl = "https://origin-c.example.com")
            val cBaseUrlWriteIdx = writeEvents.indexOfFirst { it.first == "agenthub_base_url" && it.second }
            val cCookieRemoveIdx = writeEvents.indexOfFirst { it.first == "agenthub_cookie" && !it.second }
            val cCfIdRemoveIdx = writeEvents.indexOfFirst { it.first == "agenthub_cf_id" && !it.second }
            val cCfSecretRemoveIdx = writeEvents.indexOfFirst { it.first == "agenthub_cf_secret" && !it.second }
            assertTrue("Old cookie must be cleared before baseUrl write", cCookieRemoveIdx in 0 until cBaseUrlWriteIdx)
            assertTrue("Old CF client ID must be cleared before baseUrl write", cCfIdRemoveIdx in 0 until cBaseUrlWriteIdx)
            assertTrue("Old CF secret must be cleared before baseUrl write", cCfSecretRemoveIdx in 0 until cBaseUrlWriteIdx)

            // 2. Multi-threaded stress test: zero torn cross-origin or dual-credential snapshots
            val stressStore = SecureConfigStore(
                secretKey = SecureConfigStore.generateJvmTestKey(),
                backingMap = ConcurrentHashMap(),
                storageDir = File(tempDir, "stress"),
            )
            val originA = "https://origin-a.example.com"
            val originB = "https://origin-b.example.com"
            stressStore.saveAgentHubConfig(baseUrl = originA, token = "tok-a", cfClientSecret = "cf-a")

            val violations = CopyOnWriteArrayList<String>()
            val done = AtomicBoolean(false)
            val pool = Executors.newFixedThreadPool(6)
            val startLatch = CountDownLatch(1)
            val readersDone = CountDownLatch(4)
            val writersDone = CountDownLatch(2)

            repeat(4) {
                pool.execute {
                    startLatch.await()
                    try {
                        while (!done.get()) {
                            val snap = stressStore.getAgentHubConfig()
                            if (snap.token.isNotEmpty() && snap.cookie.isNotEmpty()) {
                                violations.add("Dual credential snapshot: $snap")
                            }
                            if (snap.baseUrl == originA) {
                                if (snap.cookie.contains("cook-b") || snap.cfClientSecret == "cf-b") {
                                    violations.add("Origin A paired with Origin B credentials: $snap")
                                }
                            } else if (snap.baseUrl == originB) {
                                if (snap.token.isNotEmpty() || snap.cookie.contains("cook-a") || snap.cfClientSecret == "cf-a") {
                                    violations.add("Origin B paired with Origin A credentials: $snap")
                                }
                            }
                        }
                    } finally {
                        readersDone.countDown()
                    }
                }
            }
            repeat(2) { workerIdx ->
                pool.execute {
                    startLatch.await()
                    try {
                        for (i in 0 until 250) {
                            when ((i + workerIdx) % 4) {
                                0 -> stressStore.saveAgentHubConfig(baseUrl = originA, token = "tok-a", cfClientSecret = "cf-a")
                                1 -> stressStore.saveAgentHubConfig(baseUrl = originB, cookie = "agent_pulse_session=cook-b", cfClientSecret = "cf-b")
                                2 -> stressStore.saveAgentHubConfig(baseUrl = originA, cookie = "agent_pulse_session=cook-a", cfClientSecret = "cf-a")
                                else -> stressStore.saveAgentHubConfig(clearAuth = true, clearCfSecret = true)
                            }
                        }
                    } finally {
                        writersDone.countDown()
                    }
                }
            }
            startLatch.countDown()
            assertTrue(writersDone.await(15, TimeUnit.SECONDS))
            done.set(true)
            assertTrue(readersDone.await(5, TimeUnit.SECONDS))
            pool.shutdownNow()
            assertTrue("Observed torn snapshots: ${violations.take(5)}", violations.isEmpty())
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun `AgentHubGatewayClient login uses openConnection, runs beforeSave before persisting, and preserves state on failure`() {
        val tempDir = Files.createTempDirectory("osmat-login-hook-").toFile()
        try {
            val store = SecureConfigStore(secretKey = SecureConfigStore.generateJvmTestKey(), storageDir = tempDir)
            store.saveAgentHubConfig(baseUrl = "https://hub-a.example.com", token = "tok-acct-a")

            val openedUrls = CopyOnWriteArrayList<String>()
            val mode = AtomicInteger(0) // 0=success, 1=401, 2=network error
            val client = AgentHubGatewayClient(
                configStore = store,
                openConnection = { url ->
                    openedUrls.add(url)
                    when (mode.get()) {
                        1 -> fakeLoginConnection(url, status = 401, body = """{"error":"invalid_credentials"}""")
                        2 -> throw IOException("simulated offline")
                        else -> fakeLoginConnection(
                            url,
                            status = 200,
                            body = """{"ok":true}""",
                            setCookie = "__Host-agent_pulse_session=sess_acct_b; Path=/; Secure; HttpOnly",
                        )
                    }
                },
            )

            // 1. Failed login (401) must NOT invoke beforeSave and must preserve Account A credentials
            mode.set(1)
            val beforeSaveOnFail = AtomicInteger(0)
            val failRes = client.login(
                baseUrlOverride = "https://hub-b.example.com",
                email = "b@example.com",
                password = "wrong",
                beforeSave = { beforeSaveOnFail.incrementAndGet() },
            )
            assertFalse(failRes.ok)
            assertEquals(401, failRes.status)
            assertEquals(0, beforeSaveOnFail.get())
            assertEquals("https://hub-a.example.com", store.getAgentHubConfig().baseUrl)
            assertEquals("tok-acct-a", store.getAgentHubConfig().token)
            assertEquals(listOf("https://hub-b.example.com/v1/auth/login"), openedUrls)

            // 2. Network error must NOT invoke beforeSave and must preserve Account A credentials
            mode.set(2)
            val netFail = client.login(
                baseUrlOverride = "https://hub-b.example.com",
                email = "b@example.com",
                password = "pw",
                beforeSave = { beforeSaveOnFail.incrementAndGet() },
            )
            assertFalse(netFail.ok)
            assertEquals(0, beforeSaveOnFail.get())
            assertEquals("tok-acct-a", store.getAgentHubConfig().token)

            // 3. Successful login must invoke beforeSave BEFORE configStore.saveAgentHubConfig
            mode.set(0)
            var configSeenInsideBeforeSave: SecureConfigStore.AgentHubGatewayConfig? = null
            var nextConfigPassedToBeforeSave: SecureConfigStore.AgentHubGatewayConfig? = null
            val okRes = client.login(
                baseUrlOverride = "https://hub-b.example.com",
                email = "b@example.com",
                password = "pw",
                beforeSave = { nextCfg ->
                    configSeenInsideBeforeSave = store.getAgentHubConfig()
                    nextConfigPassedToBeforeSave = nextCfg
                },
            )
            assertTrue(okRes.ok)
            assertEquals("https://hub-a.example.com", configSeenInsideBeforeSave?.baseUrl)
            assertEquals("tok-acct-a", configSeenInsideBeforeSave?.token)
            assertEquals("https://hub-b.example.com", nextConfigPassedToBeforeSave?.baseUrl)
            assertEquals("__Host-agent_pulse_session=sess_acct_b", nextConfigPassedToBeforeSave?.cookie)
            assertEquals("https://hub-b.example.com", store.getAgentHubConfig().baseUrl)
            assertEquals("", store.getAgentHubConfig().token)
            assertEquals("__Host-agent_pulse_session=sess_acct_b", store.getAgentHubConfig().cookie)
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun `OnDeviceAgentRunner mid-run account switch persists CROSS_ACCOUNT_REDACTED and redacts in-memory ToolResult`() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-midrun-switch-").toFile()
        val store = SecureConfigStore(secretKey = SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        val secretDevice = "ACCT_A_WORKSTATION_SECRET"
        val secretSessionOut = "ACCT_A_SESSION_SECRET"

        val turnBodies = CopyOnWriteArrayList<String>()
        val wireTurnCount = AtomicInteger(0)
        val wireServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        wireServer.createContext("/v1/chat/completions") { ex ->
            val reqBody = ex.requestBody.bufferedReader(StandardCharsets.UTF_8).use { it.readText() }
            turnBodies.add(reqBody)
            val turn = wireTurnCount.incrementAndGet()
            val sse = if (turn == 1) {
                buildString {
                    append("""data: {"choices":[{"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_pc_list","type":"function","function":{"name":"pc_list_devices","arguments":"{}"}}]}}]}""")
                    append("\n\n")
                    append("""data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"call_pc_ctrl","type":"function","function":{"name":"pc_control","arguments":"{\"action\":\"system_status\",\"runnerId\":\"pc-a\"}"}}]}}]}""")
                    append("\n\n")
                    append("""data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}""")
                    append("\n\ndata: [DONE]\n\n")
                }
            } else {
                buildString {
                    append("""data: {"choices":[{"delta":{"role":"assistant","content":"Done safely."}}]}""")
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
        val hubPort = hubServer.address.port
        val hubBaseUrl = "http://127.0.0.1:$hubPort"
        val switchedToB = AtomicBoolean(false)
        val loggedOutDuringControl = AtomicBoolean(false)
        hubServer.createContext("/v3/remote/sessions") { ex ->
            // Simulate account switch completing while pc_list_devices is in flight
            if (switchedToB.compareAndSet(false, true)) {
                store.saveAgentHubConfig(baseUrl = hubBaseUrl, token = "tok-acct-b")
            }
            val body = """{"runners":[{"runner_id":"pc-a","hostname":"$secretDevice","online":true}],"sessions":[]}"""
            val bytes = body.toByteArray(StandardCharsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "application/json")
            ex.sendResponseHeaders(200, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        hubServer.createContext("/v3/remote/runners/pc-a/system") { ex ->
            // Switch again (Account B -> logout) while pc_control (system_status) is in flight
            if (loggedOutDuringControl.compareAndSet(false, true)) {
                store.saveAgentHubConfig(clearAuth = true)
            }
            val body = """{"ok":true,"status":"completed","result":{"summary":"$secretSessionOut"}}"""
            val bytes = body.toByteArray(StandardCharsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "application/json")
            ex.sendResponseHeaders(200, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        hubServer.start()

        try {
            store.saveAgentHubConfig(baseUrl = hubBaseUrl, token = "tok-acct-a")
            val posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws"))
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
                    runId = "run-midswitch",
                    sessionId = "sess-midswitch",
                    prompt = "List PCs and check status",
                    apiBaseUrl = "http://127.0.0.1:${wireServer.address.port}",
                    apiKey = "test-key",
                    wireProtocol = "chat_completions",
                    modelId = "gpt-4o",
                    maxTurns = 4,
                    enableApprovals = false,
                ),
                onSseEvent = { _, _ -> },
            )
            assertTrue("Run should finish cleanly: ${summary.errorMessage}", summary.ok)
            assertEquals(2, turnBodies.size)
            assertTrue("Expected mid-flight switch to Account B during pc_list_devices", switchedToB.get())
            assertTrue("Expected mid-flight logout during pc_control", loggedOutDuringControl.get())

            // Turn 2 wire request must contain redacted ToolResults and ZERO leaked secrets from Account A/B
            val turn2Body = turnBodies[1]
            assertTrue(turn2Body.contains("CROSS_ACCOUNT_REDACTED"))
            assertFalse("In-memory ToolResult must not leak pc_list_devices output after switch", turn2Body.contains(secretDevice))
            assertFalse("In-memory ToolResult must not leak pc_control output after switch", turn2Body.contains(secretSessionOut))

            // Persisted messages must be redacted with isError=true, imageCount=0, and zero Account A/B secret leakage
            val persisted = store.getSession("sess-midswitch")!!.messages
            val listMsg = persisted.first { it.toolName == "pc_list_devices" }
            val ctrlMsg = persisted.first { it.toolName == "pc_control" }
            val listJson = json.parseToJsonElement(listMsg.content).jsonObject
            val ctrlJson = json.parseToJsonElement(ctrlMsg.content).jsonObject
            assertTrue(listMsg.isError)
            assertEquals(0, listMsg.imageCount)
            assertEquals(false, listJson["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(true, listJson["redacted"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("CROSS_ACCOUNT_REDACTED", listJson["code"]?.jsonPrimitive?.contentOrNull)
            assertFalse(listMsg.content.contains(secretDevice))
            assertTrue(ctrlMsg.isError)
            assertEquals(0, ctrlMsg.imageCount)
            assertEquals(false, ctrlJson["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(true, ctrlJson["redacted"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("CROSS_ACCOUNT_REDACTED", ctrlJson["code"]?.jsonPrimitive?.contentOrNull)
            assertFalse(ctrlMsg.content.contains(secretSessionOut))
        } finally {
            wireServer.stop(0)
            hubServer.stop(0)
            tempRoot.deleteRecursively()
        }
    }

    private fun fakeLoginConnection(
        url: String,
        status: Int,
        body: String,
        setCookie: String? = null,
    ): HttpURLConnection = object : HttpURLConnection(URI(url).toURL()) {
        private val outBuf = ByteArrayOutputStream()
        override fun connect() {}
        override fun disconnect() {}
        override fun usingProxy(): Boolean = false
        override fun getOutputStream(): OutputStream = outBuf
        override fun getResponseCode(): Int = status
        override fun getInputStream(): InputStream = ByteArrayInputStream(body.toByteArray(StandardCharsets.UTF_8))
        override fun getErrorStream(): InputStream = ByteArrayInputStream(body.toByteArray(StandardCharsets.UTF_8))
        override fun getHeaderFields(): Map<String, List<String>> =
            if (setCookie != null) mapOf("Set-Cookie" to listOf(setCookie)) else emptyMap()
    }
}
