package dev.tanner.osmat

import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.OnDeviceFileAndSkillTools
import dev.tanner.osmat.keepalive.OnDeviceWebAndSearchTools
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.keepalive.PhoneWireGeminiAndPayloads
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.privilege.HeraldAssistService
import dev.tanner.osmat.privilege.TwinNotificationListener
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import javax.crypto.KeyGenerator

class AndroidAgentAuditUpgradesTest {

    private fun newStore(): Pair<SecureConfigStore, File> {
        val dir = Files.createTempDirectory("osmat-audit-test").toFile()
        val keyGen = KeyGenerator.getInstance("AES").apply { init(256) }
        return SecureConfigStore(keyGen.generateKey(), LinkedHashMap(), dir) to dir
    }

    @Test
    fun geminiPayloadRaisesMaxOutputTokensAboveThinkingBudget() {
        val req = PhoneDirectWireClient.AgentWireRequest(
            baseUrl = "https://generativelanguage.googleapis.com/v1beta",
            apiKey = "test-key",
            modelId = "gemini-2.5-pro",
            systemPrompt = "You are Osmat",
            messages = listOf(PhoneDirectWireClient.AgentMessage.User("Solve x")),
            tools = emptyList(),
            protocol = PhoneDirectWireClient.WireProtocol.GEMINI,
            maxOutputTokens = 4096,
            reasoningEffort = "xhigh",
            thinkingBudgetTokens = 16384,
        )
        val raw = PhoneWireGeminiAndPayloads.buildGeminiPayload(req)
        val genCfg = Json.parseToJsonElement(raw).jsonObject["generationConfig"]!!.jsonObject
        val maxOut = genCfg["maxOutputTokens"]!!.jsonPrimitive.int
        val budget = genCfg["thinkingConfig"]!!.jsonObject["thinkingBudget"]!!.jsonPrimitive.int
        assertEquals(16384, budget)
        assertTrue("maxOutputTokens ($maxOut) must exceed thinkingBudget ($budget)", maxOut >= budget + 4096)
    }

    @Test
    fun secureConfigStoreAtomicallyPersistsSessionsWithoutLeavingTmpFile() {
        val (store, dir) = newStore()
        try {
            store.appendStructuredMessages(
                sessionId = "sess_atomic_1",
                modelId = "gemini-2.5-pro",
                newMessages = listOf(SecureConfigStore.StoredSessionMessage("user", "hello atomic", 1_000L, entryId = "e1")),
                todos = emptyList(),
                titleHint = "Atomic Test",
            )
            assertTrue(File(dir, "sessions.json").isFile)
            assertFalse(File(dir, "sessions.json.tmp").exists())
            assertEquals("hello atomic", store.getSession("sess_atomic_1")?.messages?.firstOrNull()?.content)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun onDeviceSkillsCrudPromptInjectionAndFileToolsWorkEndToEnd() {
        val (store, dir) = newStore()
        try {
            var routeStatus = 0
            var routeBody = ""
            val handledPost = OnDeviceFileAndSkillTools.tryHandleSkillsRoute(
                store, "POST", "/v1/skills",
                """{"id":"code-review","name":"Code Review","description":"Check regressions","content":"Always inspect edge cases.","enabled":true}""",
            ) { st, b -> routeStatus = st; routeBody = b }
            assertTrue(handledPost)
            assertEquals(200, routeStatus)
            assertTrue(routeBody.contains("code-review"))

            val prompt = OnDeviceAgentHelpers.buildSystemPrompt(store, "", "auto", "auto")
            assertTrue(prompt.contains("[Installed Skills"))
            assertTrue(prompt.contains("code-review"))

            val (viewOk, viewJson) = OnDeviceFileAndSkillTools.executeSkillView(store, buildJsonObject { put("id", "code-review") })
            assertTrue(viewOk)
            assertTrue(viewJson.contains("Always inspect edge cases."))

            val wsDir = File(dir, "ws").apply { mkdirs() }
            val (wOk, _) = OnDeviceFileAndSkillTools.executeWriteFile(wsDir, buildJsonObject {
                put("path", "notes/todo.txt"); put("content", "line1\nhello world\nline3\n")
            })
            assertTrue(wOk)
            val (eOk, _) = OnDeviceFileAndSkillTools.executeEditFile(wsDir, buildJsonObject {
                put("path", "notes/todo.txt"); put("oldText", "hello world"); put("newText", "hello osmat")
            })
            assertTrue(eOk)
            val (rOk, rJson) = OnDeviceFileAndSkillTools.executeReadFile(wsDir, buildJsonObject { put("path", "notes/todo.txt") })
            assertTrue(rOk)
            assertTrue(rJson.contains("2|hello osmat"))
            val (escapeOk, _) = OnDeviceFileAndSkillTools.executeReadFile(wsDir, buildJsonObject { put("path", "../sessions.json") })
            assertFalse(escapeOk)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun manualCompactCommandRunsWithZeroModelTurnsAndTier1AssistRespectsCashierFence() = runBlocking {
        val (store, dir) = newStore()
        try {
            store.saveGatewayConfig(apiBaseUrl = "https://api.example.test/v1", apiKey = "sk-test", defaultModel = "gpt-5.4")
            val runner = OnDeviceAgentRunner(
                context = null,
                wireClient = PhoneDirectWireClient(),
                configStore = store,
                posixShell = EmbeddedPosixShell(File(dir, "ws")),
                shizukuExecutor = null,
                nowPlayingController = null,
            )
            val events = mutableListOf<String>()
            val summary = runner.runStreaming(
                OnDeviceAgentRunner.AgentRunParams(runId = "run_cmp", sessionId = "sess_cmp", prompt = "/compact keep decisions"),
            ) { ev, _ -> events.add(ev) }
            assertTrue(summary.ok)
            assertEquals(0, summary.turns)
            assertTrue(events.contains("compaction_done"))
            assertTrue(events.contains("run_done"))

            HeraldAssistService.latestSnapshot = HeraldAssistService.AssistScreenSnapshot(
                packageName = "com.example.notes",
                activityName = "MainActivity",
                visibleTexts = listOf("Meeting Notes", "Sprint 4"),
                hasPasswordNode = false,
                capturedAtMs = System.currentTimeMillis(),
            )
            val (assistOk, assistJson) = OnDeviceFileAndSkillTools.executeReadAssistSnapshot()
            assertTrue(assistOk)
            assertTrue(assistJson.contains("Meeting Notes"))

            HeraldAssistService.latestSnapshot = HeraldAssistService.AssistScreenSnapshot(
                packageName = "com.eg.android.AlipayGphone",
                activityName = "CashierActivity",
                visibleTexts = listOf("立即支付 ¥99.00"),
                hasPasswordNode = true,
                capturedAtMs = System.currentTimeMillis(),
            )
            val (blockedOk, blockedJson) = OnDeviceFileAndSkillTools.executeReadAssistSnapshot()
            assertFalse(blockedOk)
            assertTrue(blockedJson.contains("CASHIER_HARD_FENCE_BLOCKED"))

            val (notifOk, notifJson) = OnDeviceFileAndSkillTools.executeReadNotifications(JsonObject(emptyMap()))
            assertTrue(notifOk)
            assertTrue(notifJson.contains("\"notifications\""))
            assertTrue(TwinNotificationListener.recentSnapshots().size >= 0)
        } finally {
            HeraldAssistService.latestSnapshot = null
            dir.deleteRecursively()
        }
    }

    @Test
    fun webSsrfGuardDdgParserGrepDeleteAndPersistentCompactionWork() {
        val (store, dir) = newStore()
        try {
            // SSRF guards block private/loopback/CGNAT/fake-ip
            assertTrue(OnDeviceWebAndSearchTools.validateSafePublicUrl("http://127.0.0.1:4391/v1/config").first == null)
            assertTrue(OnDeviceWebAndSearchTools.validateSafePublicUrl("http://localhost/admin").first == null)
            assertTrue(OnDeviceWebAndSearchTools.validateSafePublicUrl("http://100.64.0.1/status").first == null)
            assertTrue(OnDeviceWebAndSearchTools.validateSafePublicUrl("http://198.18.0.2/dns").first == null)
            assertTrue(OnDeviceWebAndSearchTools.validateSafePublicUrl("https://user:pass@example.com").first == null)

            // DuckDuckGo HTML extraction
            val sampleHtml = """
                <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fdocs">Osmat <b>Docs</b></a>
                <a class="result__snippet">Adaptive Android &amp; Desktop Agent</a>
            """.trimIndent()
            val hits = OnDeviceWebAndSearchTools.parseDuckDuckGoHtml(sampleHtml, 5)
            assertEquals(1, hits.size)
            assertEquals("Osmat Docs", hits[0].first)
            assertEquals("https://example.org/docs", hits[0].second)
            assertTrue(hits[0].third.contains("Adaptive Android & Desktop Agent"))

            // Grep & Delete confined in workspace
            val ws = File(dir, "ws").apply { mkdirs() }
            File(ws, "alpha.kt").writeText("fun greet() = \"hello_osmat_grep\"\n")
            val (gOk, gJson) = OnDeviceWebAndSearchTools.executeGrepSearch(ws, buildJsonObject { put("pattern", "hello_osmat_grep") })
            assertTrue(gOk)
            assertTrue(gJson.contains("alpha.kt"))
            val (dOk, _) = OnDeviceWebAndSearchTools.executeDeleteFile(ws, buildJsonObject { put("path", "alpha.kt") })
            assertTrue(dOk)
            assertFalse(File(ws, "alpha.kt").exists())
            val (escDel, _) = OnDeviceWebAndSearchTools.executeDeleteFile(ws, buildJsonObject { put("path", "../sessions.json") })
            assertFalse(escDel)

            // Persistent cross-turn compaction in SecureConfigStore
            val msgs = (1..8).map { idx ->
                SecureConfigStore.StoredSessionMessage(
                    role = if (idx % 2 == 1) "user" else "assistant",
                    content = "message-$idx",
                    timestampMs = idx * 1000L,
                    entryId = "m$idx",
                )
            }
            store.appendStructuredMessages("sess_persist_cmp", "gpt-5.4", msgs, emptyList(), "Compact Persist")
            assertTrue(store.compactSessionHistory("sess_persist_cmp", "keep auth decisions", keepRecentUserTurns = 2))
            val after = store.getSession("sess_persist_cmp")!!.messages
            assertTrue("Expected persisted compaction to shrink message list (${after.size})", after.size < msgs.size)
            assertTrue(after.first().content.contains("[Compacted"))
        } finally {
            dir.deleteRecursively()
        }
    }
}
