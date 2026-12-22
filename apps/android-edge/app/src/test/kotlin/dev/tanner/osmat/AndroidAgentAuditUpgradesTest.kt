package dev.tanner.osmat

import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.OnDeviceContextTools
import dev.tanner.osmat.keepalive.sessionContext
import dev.tanner.osmat.keepalive.OnDeviceFileAndSkillTools
import dev.tanner.osmat.keepalive.OnDeviceWebAndSearchTools
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.keepalive.PhoneWireGeminiAndPayloads
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.privilege.HeraldAssistService
import dev.tanner.osmat.privilege.TwinNotificationListener
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SecureConfigStore.StoredSessionMessage
import dev.tanner.osmat.security.SessionStoreSupport
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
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
    fun storageLimitKeepsCheckpointAndCompleteToolBatches() {
        val turn = listOf(
            StoredSessionMessage("user", "request"),
            StoredSessionMessage("assistant", "", toolCalls = listOf(
                SecureConfigStore.StoredToolCall("a", "read_file"), SecureConfigStore.StoredToolCall("b", "read_file"),
            )),
            StoredSessionMessage("tool", "first", toolCallId = "a"),
            StoredSessionMessage("tool", "second", toolCallId = "b"),
            StoredSessionMessage("assistant", "answer"),
        )
        val checkpoint = StoredSessionMessage("compaction", "preserve decisions")
        val trimmed = SessionStoreSupport.trimMessagesAtTurnBoundary(listOf(checkpoint) + List(32) { turn }.flatten())
        assertEquals(listOf(checkpoint) + List(31) { turn }.flatten(), trimmed)
        val replay = OnDeviceAgentHelpers.rehydrateConversation(trimmed).messages
        assertEquals("preserve decisions", (replay.first() as PhoneDirectWireClient.AgentMessage.User).checkpointSummary)
        assertEquals(62, replay.filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>().count { !it.isError })
    }

    @Test
    fun checkpointCarriesOnlyAvailableToolsAndLatestPcCursorAfterStorageTrim() = runBlocking {
        val (store, dir) = newStore()
        try {
            val runner = OnDeviceAgentRunner(null, PhoneDirectWireClient(), store, EmbeddedPosixShell(File(dir, "ws")), null, null)
            fun result(name: String, content: String) = StoredSessionMessage("tool", content, toolName = name)
            val original = listOf(
                StoredSessionMessage("user", "verify the import"),
                result("tool_search", """{"activated":["web_fetch","removed","pc_control"]}"""),
                result("pc_control", """{"runnerId":"pc","hubSessionId":"task","commandId":"cmd","cursor":4,"status":"queued"}"""),
                StoredSessionMessage("user", "continue"),
            )
            store.appendStructuredMessages("resume", "test", original)
            runner.runStreaming(OnDeviceAgentRunner.AgentRunParams("cp-1", "resume", "/compact focus")) { _, _ -> }
            val page = result("pc_control", """{"runnerId":"pc","hubSessionId":"task","commandId":"cmd","cursor":12,"status":"accepted","replies":[{"text":"private output"}]}""")
            store.appendStructuredMessages("resume", "test", listOf(page, StoredSessionMessage("user", "continue")))
            runner.runStreaming(OnDeviceAgentRunner.AgentRunParams("cp-2", "resume", "/compact verify")) { _, _ -> }
            store.appendStructuredMessages("resume", "test", List(161) { StoredSessionMessage("user", "next-$it") })
            val history = store.getSession("resume")!!.messages
            assertEquals("compaction", history.first().role)
            val tools = OnDeviceContextTools(OnDeviceAgentHelpers.buildToolSpecs(), minimal = true, keepRecentTurns = 2)
            tools.restoreTools(sessionContext(history).tools)
            assertEquals("web_fetch", tools.active.last().name)
            assertFalse(tools.active.any { it.name == "removed" || it.name == "pc_control" })
            val summary = (OnDeviceAgentHelpers.rehydrateConversation(history).messages.first() as PhoneDirectWireClient.AgentMessage.User).content
            assertTrue(summary.contains("verify the import"))
            assertTrue(summary.contains("\"after\":12"))
            assertTrue(summary.contains("\"commandId\":\"cmd\""))
            assertFalse(summary.contains("\"after\":4") || summary.contains("private output"))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun modelCheckpointWaitsForSiblingToolsAndRecallSurvivesReopen() = runBlocking {
        val (store, dir) = newStore()
        try {
            store.saveGatewayConfig(apiBaseUrl = "https://api.example.test/v1", apiKey = "sk-test", defaultModel = "gpt-5.4")
            val old = (1..3).map { SecureConfigStore.StoredSessionMessage("user", "unique-message-$it", entryId = "u$it") }
            store.appendStructuredMessages("ctx", "gpt-5.4", old, emptyList())
            var step = 0
            val wire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(request: AgentWireRequest, onThinkingDelta: (String) -> Unit, onTextDelta: (String) -> Unit): AgentWireOutcome {
                    fun call(name: String, arguments: JsonObject) = AgentToolCall("tool-$step-$name", name, arguments.toString(), arguments)
                    val calls = when (++step) {
                        1 -> {
                            assertTrue(request.tools.any { it.name == "context_checkpoint" })
                            assertFalse(request.tools.any { it.name == "web_fetch" })
                            listOf(
                                call("context_checkpoint", buildJsonObject {
                                    put("action", "handoff_phase")
                                    put("summary", "remember result")
                                    put("keepRecentTurns", 1)
                                }),
                                call("tool_search", buildJsonObject { put("query", "web_fetch") }),
                            )
                        }
                        2 -> {
                            assertTrue(request.tools.any { it.name == "web_fetch" })
                            assertTrue((request.messages.first() as AgentMessage.User).content.contains("remember result"))
                            assertTrue(request.messages.takeLast(2).all { it is AgentMessage.ToolResult })
                            listOf(call("context_checkpoint", buildJsonObject { put("action", "recall"); put("query", "unique-message-1") }))
                        }
                        3 -> {
                            assertTrue((request.messages.last() as AgentMessage.ToolResult).content.contains("unique-message-1"))
                            emptyList()
                        }
                        else -> {
                            assertTrue(request.tools.any { it.name == "web_fetch" })
                            emptyList()
                        }
                    }
                    return AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol,
                        text = if (calls.isEmpty()) "done" else "", toolCalls = calls)
                }
            }
            val runner = OnDeviceAgentRunner(null, wire, store, EmbeddedPosixShell(File(dir, "ws")), null, null)
            val result = runner.runStreaming(OnDeviceAgentRunner.AgentRunParams("r_ctx", "ctx", "continue")) { _, _ -> }
            assertTrue(result.ok)
            val history = store.getSession("ctx")!!.messages
            assertEquals("unique-message-1", history.first().content)
            assertEquals("tool", history[history.indexOfFirst { it.role == "compaction" } - 1].role)
            val replay = OnDeviceAgentHelpers.rehydrateConversation(history).messages
            assertTrue((replay.first() as PhoneDirectWireClient.AgentMessage.User).content.contains("remember result"))
            assertEquals(3, replay.count { it is PhoneDirectWireClient.AgentMessage.ToolResult })
            val next = runner.runStreaming(OnDeviceAgentRunner.AgentRunParams("r_next", "ctx", "continue again")) { _, _ -> }
            assertTrue(next.ok)
            assertEquals(4, step)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun protocolCachingAndSignedParallelResultsSurviveCompaction() {
        val calls = listOf("a", "b").map {
            PhoneDirectWireClient.AgentToolCall(it, "observe", "{}", JsonObject(emptyMap()), thoughtSignature = "signed-$it")
        }
        val messages = mutableListOf(
            PhoneDirectWireClient.AgentMessage.User("old"),
            PhoneDirectWireClient.AgentMessage.Assistant("previous"),
            PhoneDirectWireClient.AgentMessage.User("observe"),
            PhoneDirectWireClient.AgentMessage.Assistant("", calls),
            PhoneDirectWireClient.AgentMessage.ToolResult("a", "first", toolName = "observe",
                images = listOf(PhoneDirectWireClient.WireImageAttachment("image/png", "AAAA"))),
            PhoneDirectWireClient.AgentMessage.ToolResult("b", "second", toolName = "observe"),
            PhoneDirectWireClient.AgentMessage.User("steer"),
        )
        OnDeviceAgentHelpers.compactConversation("sys", messages, 1, true, "old work")
        val request = PhoneDirectWireClient.AgentWireRequest(
            "https://example.test", null, "gpt-5.4", "sys", messages, emptyList(), sessionId = "session-a")
        fun body(protocol: PhoneDirectWireClient.WireProtocol) =
            Json.parseToJsonElement(PhoneWireGeminiAndPayloads.buildPayload(request.copy(protocol = protocol))).jsonObject
        val gemini = body(PhoneDirectWireClient.WireProtocol.GEMINI)["contents"]!!.jsonArray
        val model = gemini.first { it.jsonObject["role"]?.jsonPrimitive?.content == "model" }.jsonObject
        assertEquals("signed-a", model["parts"]!!.jsonArray[0].jsonObject["thoughtSignature"]!!.jsonPrimitive.content)
        val outputs = gemini.last().jsonObject["parts"]!!.jsonArray
        assertEquals(listOf("a", "b"), outputs.take(2).map { it.jsonObject["functionResponse"]!!.jsonObject["id"]!!.jsonPrimitive.content })
        assertTrue(outputs[2].jsonObject.containsKey("inlineData"))
        val claude = body(PhoneDirectWireClient.WireProtocol.MESSAGES)["messages"]!!.jsonArray
        val tail = claude.last().jsonObject["content"]!!.jsonArray
        assertTrue(tail.last().jsonObject.containsKey("cache_control"))
        assertEquals(1, tail.count { it.jsonObject.containsKey("cache_control") })
        assertEquals("session-a", body(PhoneDirectWireClient.WireProtocol.RESPONSES)["prompt_cache_key"]!!.jsonPrimitive.content)
        assertFalse(body(PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS).containsKey("prompt_cache_key"))

        val usage = PhoneDirectWireClient().parseSsePayloadForTest(
            """data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_cache_hit_tokens":96,"prompt_cache_miss_tokens":32}}

data: [DONE]

""").usage
        assertEquals(128, usage.cacheInputTokens)
        assertEquals(96, usage.cacheReadTokens)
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
            val marker = SecureConfigStore.StoredSessionMessage(
                role = "compaction", content = "keep auth decisions", entryId = "cmp", keepRecentTurns = 2,
            )
            store.appendStructuredMessages("sess_persist_cmp", "gpt-5.4", listOf(marker), emptyList())
            val after = store.getSession("sess_persist_cmp")!!.messages
            assertEquals(msgs, after.take(msgs.size))
            val replay = OnDeviceAgentHelpers.rehydrateConversation(after).messages
            assertEquals(5, replay.size)
            assertTrue((replay.first() as PhoneDirectWireClient.AgentMessage.User).content.contains("keep auth decisions"))
            assertEquals("message-5", (replay[1] as PhoneDirectWireClient.AgentMessage.User).content)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun singleUserCompactionCutsAtAssistantBoundariesAndPreservesSignatures() {
        val messages = mutableListOf<PhoneDirectWireClient.AgentMessage>(
            PhoneDirectWireClient.AgentMessage.User("Investigate failing Android build"),
            PhoneDirectWireClient.AgentMessage.Assistant(
                content = "Step 1",
                toolCalls = listOf(PhoneDirectWireClient.AgentToolCall("c1", "exec_shell", "{}", JsonObject(emptyMap()), thoughtSignature = "sig-1")),
                thinkingBlocks = listOf(PhoneDirectWireClient.AgentThinkingBlock("t1", "anth-sig-1")),
            ),
            PhoneDirectWireClient.AgentMessage.ToolResult("c1", "E".repeat(1200), isError = true, toolName = "exec_shell"),
            PhoneDirectWireClient.AgentMessage.Assistant(
                content = "Step 2",
                toolCalls = listOf(PhoneDirectWireClient.AgentToolCall("c2", "exec_shell", "{}", JsonObject(emptyMap()), thoughtSignature = "sig-2")),
                thinkingBlocks = listOf(PhoneDirectWireClient.AgentThinkingBlock("t2", "anth-sig-2")),
            ),
            PhoneDirectWireClient.AgentMessage.ToolResult("c2", "F".repeat(1200), isError = true, toolName = "exec_shell"),
            PhoneDirectWireClient.AgentMessage.Assistant(
                content = "Step 3",
                toolCalls = listOf(PhoneDirectWireClient.AgentToolCall("c3", "exec_shell", "{}", JsonObject(emptyMap()), thoughtSignature = "sig-3")),
                thinkingBlocks = listOf(PhoneDirectWireClient.AgentThinkingBlock("t3", "anth-sig-3")),
            ),
            PhoneDirectWireClient.AgentMessage.ToolResult("c3", "ok-latest", isError = false, toolName = "exec_shell"),
        )
        val outcome = OnDeviceAgentHelpers.compactConversation(
            systemPrompt = "sys",
            messages = messages,
            preserveRecentTurns = 1,
            aggressive = true,
            focus = "Earlier context",
            onlyIfSmaller = true,
            protocol = PhoneDirectWireClient.WireProtocol.GEMINI,
            context = SecureConfigStore.StoredContext(initialRequest = "Investigate failing Android build"),
        )
        assertTrue(outcome.compacted)
        assertTrue(outcome.tokensAfter < outcome.tokensBefore)
        assertTrue(messages.first() is PhoneDirectWireClient.AgentMessage.User)
        assertTrue((messages.first() as PhoneDirectWireClient.AgentMessage.User).content.contains("[Context Checkpoint Summary]"))
        val keptAssistant = messages[1] as PhoneDirectWireClient.AgentMessage.Assistant
        assertEquals("sig-3", keptAssistant.toolCalls.single().thoughtSignature)
        assertEquals("anth-sig-3", keptAssistant.thinkingBlocks.single().signature)
        val keptResult = messages[2] as PhoneDirectWireClient.AgentMessage.ToolResult
        assertEquals("c3", keptResult.toolCallId)
        assertEquals(3, messages.size)
    }

    @Test
    fun singleUserOverflowRecoveryHandlesFailingOutputsAndOversizedRecentOutput() = runBlocking {
        val (store, dir) = newStore()
        try {
            store.saveGatewayConfig(apiBaseUrl = "https://api.example.test/v1", apiKey = "sk-test", defaultModel = "gpt-5.4")
            // Scenario B on Android: 1 oversized recent tool output hits context_length_exceeded and recovers via Tier 2
            var step = 0
            val seenMessages = mutableListOf<List<PhoneDirectWireClient.AgentMessage>>()
            val ws = File(dir, "ws").apply { mkdirs() }
            val hugeFile = File(ws, "huge.txt").apply { writeText("HEAD_ANDROID_${"A".repeat(8000)}_TAIL_ANDROID") }
            val wireWithRead = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(request: AgentWireRequest, onThinkingDelta: (String) -> Unit, onTextDelta: (String) -> Unit): AgentWireOutcome {
                    seenMessages.add(request.messages)
                    return when (++step) {
                        1 -> AgentWireOutcome(
                            ok = true, statusCode = 200, protocol = request.protocol, text = "Read huge file",
                            toolCalls = listOf(AgentToolCall("big-read", "read_file", """{"path":"${hugeFile.name}"}""", buildJsonObject { put("path", hugeFile.name) })),
                        )
                        2 -> AgentWireOutcome(
                            ok = false, statusCode = 400, protocol = request.protocol,
                            errorMessage = "context_length_exceeded: prompt is too long",
                        )
                        else -> AgentWireOutcome(
                            ok = true, statusCode = 200, protocol = request.protocol,
                            text = "Recovered on Android.", toolCalls = emptyList(),
                        )
                    }
                }
            }
            val runner = OnDeviceAgentRunner(null, wireWithRead, store, EmbeddedPosixShell(ws), null, null)
            val events = mutableListOf<String>()
            val result = runner.runStreaming(
                OnDeviceAgentRunner.AgentRunParams("r_ovf", "sess_ovf", "Inspect huge file", thresholdPct = 0),
            ) { ev, _ -> events.add(ev) }
            assertTrue(result.ok)
            assertEquals(3, step)
            assertTrue(events.contains("compaction_done"))
            assertFalse(events.contains("run_error"))
            val retried = seenMessages.last()
            assertTrue(retried.first() is PhoneDirectWireClient.AgentMessage.User)
            val truncatedTool = retried.filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>().single()
            assertTrue(truncatedTool.content.contains("HEAD_ANDROID_"))
            assertTrue(truncatedTool.content.contains("_TAIL_ANDROID"))
            assertTrue(truncatedTool.content.contains("truncated by overflow-recovery"))
            assertTrue(truncatedTool.content.length < 1000)

            // Tier 1 older error folding keeps head and tail excerpts under overflowRecovery=true
            val errMsgs = mutableListOf<PhoneDirectWireClient.AgentMessage>(
                PhoneDirectWireClient.AgentMessage.User("Fix errors"),
                PhoneDirectWireClient.AgentMessage.Assistant("Try 1", listOf(PhoneDirectWireClient.AgentToolCall("e1", "exec_shell", "{}", JsonObject(emptyMap())))),
                PhoneDirectWireClient.AgentMessage.ToolResult("e1", "ERR_START_${"X".repeat(900)}_ERR_END", isError = true, toolName = "exec_shell"),
                PhoneDirectWireClient.AgentMessage.Assistant("Try 2", listOf(PhoneDirectWireClient.AgentToolCall("e2", "exec_shell", "{}", JsonObject(emptyMap())))),
                PhoneDirectWireClient.AgentMessage.ToolResult("e2", "short", isError = false, toolName = "exec_shell"),
            )
            val tier1 = OnDeviceAgentHelpers.compactConversation(
                systemPrompt = "sys", messages = errMsgs, preserveRecentTurns = 1,
                aggressive = false, focus = "Context limit", onlyIfSmaller = true, overflowRecovery = true,
            )
            assertTrue(tier1.compacted)
            assertTrue(tier1.tokensAfter < tier1.tokensBefore)
            val foldedErr = errMsgs.filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>().first { it.toolCallId == "e1" }
            assertTrue(foldedErr.content.contains("ERR_START_"))
            assertTrue(foldedErr.content.contains("_ERR_END"))
            assertTrue(foldedErr.content.contains("truncated by overflow-recovery"))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun singleUserStorageTrimPinsInitialUserPromptAndSkipsOrphanedTools() {
        val initialUser = StoredSessionMessage("user", "Initial autonomous task", entryId = "u0")
        val batches = (1..70).flatMap { idx ->
            listOf(
                StoredSessionMessage(
                    role = "assistant", content = "step-$idx", entryId = "a$idx",
                    toolCalls = listOf(
                        SecureConfigStore.StoredToolCall("c${idx}_1", "read_file"),
                        SecureConfigStore.StoredToolCall("c${idx}_2", "read_file"),
                    ),
                ),
                StoredSessionMessage("tool", "res-${idx}-1", entryId = "t${idx}_1", toolCallId = "c${idx}_1", toolName = "read_file"),
                StoredSessionMessage("tool", "res-${idx}-2", entryId = "t${idx}_2", toolCallId = "c${idx}_2", toolName = "read_file"),
            )
        }
        val trimmed = SessionStoreSupport.trimMessagesAtTurnBoundary(listOf(initialUser) + batches, maxMessages = 160)
        assertTrue(trimmed.size <= 160)
        assertEquals("user", trimmed.first().role)
        assertEquals("Initial autonomous task", trimmed.first().content)
        assertEquals("assistant", trimmed[1].role)
        val rehydrated = OnDeviceAgentHelpers.rehydrateConversation(trimmed).messages
        assertTrue(rehydrated.first() is PhoneDirectWireClient.AgentMessage.User)
        assertEquals("Initial autonomous task", (rehydrated.first() as PhoneDirectWireClient.AgentMessage.User).content)
        assertTrue(rehydrated.filterIsInstance<PhoneDirectWireClient.AgentMessage.ToolResult>().none { it.isError })
    }
}
