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
    fun coldReplayKeepsTheRequestAndCompactsWholeSignedBatchesAfterStorageTrim() {
        val request = StoredSessionMessage("user", "Investigate build")
        val history = listOf(request) + (1..82).flatMap { i ->
            listOf(
                StoredSessionMessage("assistant", "", toolCalls = listOf(
                    SecureConfigStore.StoredToolCall("c$i", "exec_shell", thoughtSignature = "gemini-$i"),
                ), thinkingBlocks = listOf(SecureConfigStore.StoredThinkingBlock("plan", "claude-$i"))),
                StoredSessionMessage("tool", if (i == 82) "last" else "failure".repeat(500), toolCallId = "c$i", isError = i < 82),
            )
        }
        val trimmed = SessionStoreSupport.trimMessagesAtTurnBoundary(history)
        assertTrue(trimmed.size <= 160)
        assertEquals(request, trimmed.first())
        assertEquals("assistant", trimmed[1].role)
        val context = SecureConfigStore.StoredContext(initialRequest = request.content)
        val live = OnDeviceAgentHelpers.rehydrateConversation(trimmed).messages.toMutableList()
        val compacted = OnDeviceAgentHelpers.compactConversation("sys", live, 1, true, "build findings",
            onlyIfSmaller = true, context = context)
        assertTrue(compacted.compacted)
        val marker = StoredSessionMessage("compaction", compacted.summary, keepRecentTurns = 1, checkpointContext = context)
        val replay = OnDeviceAgentHelpers.rehydrateConversation(history + marker).messages
        assertEquals(live, replay)
        assertEquals(3, replay.size)
        val summary = replay.first() as PhoneDirectWireClient.AgentMessage.User
        assertEquals(compacted.summary, summary.checkpointSummary)
        assertTrue(summary.content.contains(request.content))
        val assistant = replay[1] as PhoneDirectWireClient.AgentMessage.Assistant
        assertEquals("gemini-82", assistant.toolCalls.single().thoughtSignature)
        assertEquals("claude-82", assistant.thinkingBlocks.single().signature)
        val result = replay.last() as PhoneDirectWireClient.AgentMessage.ToolResult
        assertEquals(assistant.toolCalls.single().id, result.toolCallId)
        assertEquals("last", result.content)
        val followUp = history + marker + StoredSessionMessage("user", "continue") + StoredSessionMessage("assistant", "ok")
        assertEquals(marker, SessionStoreSupport.trimMessagesAtTurnBoundary(followUp).first())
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
            val old = (1..3).map {
                val body = if (it == 1) "unique-message-1" else "unique-message-$it " + "prior context detail ".repeat(18)
                SecureConfigStore.StoredSessionMessage("user", body, entryId = "u$it")
            }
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
        val fnTurn = gemini[gemini.size - 2].jsonObject["parts"]!!.jsonArray
        assertEquals(listOf("a", "b"), fnTurn.map { it.jsonObject["functionResponse"]!!.jsonObject["id"]!!.jsonPrimitive.content })
        val visualTurn = gemini.last().jsonObject["parts"]!!.jsonArray
        assertTrue(visualTurn.any { it.jsonObject.containsKey("inlineData") })
        assertTrue(visualTurn.any { it.jsonObject["text"]?.jsonPrimitive?.content == "steer" })
        val claude = body(PhoneDirectWireClient.WireProtocol.MESSAGES)["messages"]!!.jsonArray
        val tail = claude.last().jsonObject["content"]!!.jsonArray
        assertTrue(tail.last().jsonObject.containsKey("cache_control"))
        assertEquals(1, tail.count { it.jsonObject.containsKey("cache_control") })
        assertEquals("session-a", body(PhoneDirectWireClient.WireProtocol.RESPONSES)["prompt_cache_key"]!!.jsonPrimitive.content)
        val respInput = body(PhoneDirectWireClient.WireProtocol.RESPONSES)["input"]!!.jsonArray
        val firstOutIdx = respInput.indexOfFirst { it.jsonObject["type"]?.jsonPrimitive?.content == "function_call_output" }
        assertTrue(firstOutIdx >= 0)
        assertEquals(listOf("a", "b"), listOf(respInput[firstOutIdx], respInput[firstOutIdx + 1]).map { it.jsonObject["call_id"]!!.jsonPrimitive.content })
        assertEquals("user", respInput[firstOutIdx + 2].jsonObject["role"]!!.jsonPrimitive.content)
        assertFalse(body(PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS).containsKey("prompt_cache_key"))

        val usage = PhoneDirectWireClient().parseSsePayloadForTest(
            """data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_cache_hit_tokens":96,"prompt_cache_miss_tokens":32}}

data: [DONE]

""").usage
        assertEquals(128, usage.cacheInputTokens)
        assertEquals(96, usage.cacheReadTokens)
        assertEquals(null, usage.cacheWriteTokens)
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
            val sessionsDir = File(dir, "sessions")
            assertTrue(sessionsDir.isDirectory)
            val files = sessionsDir.listFiles().orEmpty()
            assertEquals(1, files.count { it.isFile && it.name.endsWith(".json") })
            assertTrue(files.none { it.name.endsWith(".tmp") })
            assertFalse(File(dir, "sessions.json").exists())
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
            store.appendStructuredMessages(
                "sess_cmp",
                "test/m1",
                (1..4).flatMap { i ->
                    listOf(
                        StoredSessionMessage("user", "turn-$i user details ".repeat(16), entryId = "cmp_u$i"),
                        StoredSessionMessage("assistant", "turn-$i assistant details ".repeat(16), entryId = "cmp_a$i"),
                    )
                },
            )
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
    fun workspaceToolsBlockExternalAndProtectedSymlinksAndPreventCycles() {
        val root = Files.createTempDirectory("osmat-symlink-guard-").toFile()
        try {
            val ws = File(root, "ws").apply { mkdirs() }
            val outsideDir = File(root, "outside").apply { mkdirs() }
            val outsideSecret = File(outsideDir, "secret.txt").apply { writeText("OUTSIDE_SECRET_TOKEN\n") }

            val gitFile = File(ws, ".git/config").apply { parentFile?.mkdirs(); writeText("GIT_SECRET_TOKEN\n") }
            val sshFile = File(ws, ".ssh/id_rsa").apply { parentFile?.mkdirs(); writeText("SSH_SECRET_TOKEN\n") }
            val dataFile = File(ws, ".osmat-data/state.json").apply { parentFile?.mkdirs(); writeText("DATA_SECRET_TOKEN\n") }
            val subDir = File(ws, "sub").apply { mkdirs() }
            val safeFile = File(subDir, "safe.txt").apply { writeText("SAFE_WORKSPACE_TOKEN\n") }

            val danglingOutsideFile = File(outsideDir, "dangling-pwned.txt")
            val danglingOutsideDir = File(outsideDir, "dangling-dir")
            val danglingGitFile = File(ws, ".git/dangling-pwned.txt")

            Files.createSymbolicLink(File(ws, "ext-file.txt").toPath(), outsideSecret.toPath())
            Files.createSymbolicLink(File(ws, "ext-dir").toPath(), outsideDir.toPath())
            Files.createSymbolicLink(File(ws, "git-link.txt").toPath(), gitFile.toPath())
            Files.createSymbolicLink(File(ws, "ssh-link.txt").toPath(), sshFile.toPath())
            Files.createSymbolicLink(File(ws, "data-link.txt").toPath(), dataFile.toPath())
            Files.createSymbolicLink(File(ws, "git-dir-link").toPath(), File(ws, ".git").toPath())
            Files.createSymbolicLink(File(ws, "dangling-ext.txt").toPath(), danglingOutsideFile.toPath())
            Files.createSymbolicLink(File(ws, "dangling-ext-dir").toPath(), danglingOutsideDir.toPath())
            Files.createSymbolicLink(File(ws, "dangling-git.txt").toPath(), danglingGitFile.toPath())
            Files.createSymbolicLink(File(subDir, "cycle-link").toPath(), subDir.toPath())

            val blockedPaths = listOf(
                "ext-file.txt",
                "ext-dir/secret.txt",
                "git-link.txt",
                "ssh-link.txt",
                "data-link.txt",
                "git-dir-link/config",
                "dangling-ext.txt",
                "dangling-ext-dir/pwned.txt",
                "dangling-git.txt",
            )
            for (path in blockedPaths) {
                assertFalse("read_file must block $path", OnDeviceFileAndSkillTools.executeReadFile(ws, buildJsonObject { put("path", path) }).first)
                assertFalse(
                    "write_file must block $path",
                    OnDeviceFileAndSkillTools.executeWriteFile(ws, buildJsonObject { put("path", path); put("content", "pwned") }).first,
                )
                assertFalse(
                    "edit_file must block $path",
                    OnDeviceFileAndSkillTools.executeEditFile(ws, buildJsonObject {
                        put("path", path); put("oldText", "SECRET"); put("newText", "PWNED")
                    }).first,
                )
                assertFalse("delete_file must block $path", OnDeviceWebAndSearchTools.executeDeleteFile(ws, buildJsonObject { put("path", path) }).first)
            }
            assertFalse(
                "write_file must block creating new file inside symlinked .git dir",
                OnDeviceFileAndSkillTools.executeWriteFile(ws, buildJsonObject { put("path", "git-dir-link/new.txt"); put("content", "x") }).first,
            )

            // Protected, external, and dangling targets must remain untouched/uncreated on disk
            assertEquals("OUTSIDE_SECRET_TOKEN\n", outsideSecret.readText())
            assertEquals("GIT_SECRET_TOKEN\n", gitFile.readText())
            assertEquals("SSH_SECRET_TOKEN\n", sshFile.readText())
            assertEquals("DATA_SECRET_TOKEN\n", dataFile.readText())
            assertFalse(File(ws, ".git/new.txt").exists())
            assertFalse(danglingOutsideFile.exists())
            assertFalse(danglingOutsideDir.exists())
            assertFalse(danglingGitFile.exists())

            // Legitimate new nested file creation inside workspace still works
            assertTrue(
                OnDeviceFileAndSkillTools.executeWriteFile(ws, buildJsonObject {
                    put("path", "nested/created.txt"); put("content", "CONFINED_OK\n")
                }).first,
            )
            assertEquals("CONFINED_OK\n", File(ws, "nested/created.txt").readText())

            // list_files omits external/protected/dangling symlinks, handles cycles, and emits only relative paths
            val (listOk, listJson) = OnDeviceFileAndSkillTools.executeListFiles(ws, buildJsonObject { put("recursive", true) })
            assertTrue(listOk)
            val listedPaths = Json.parseToJsonElement(listJson).jsonObject["files"]!!.jsonArray
                .map { it.jsonObject["path"]!!.jsonPrimitive.content }
            assertEquals(1, listedPaths.count { it == "sub" })
            assertTrue(listedPaths.contains("sub/safe.txt"))
            assertTrue(listedPaths.contains("nested/created.txt"))
            assertTrue(listedPaths.none {
                it.startsWith("/") || it.contains("outside") || it.contains("dangling") ||
                    it.contains(".git") || it.contains(".ssh") || it.contains(".osmat-data")
            })

            // grep_search omits external/protected symlinks, handles cycles, and returns only confined matches
            val (grepOk, grepJson) = OnDeviceWebAndSearchTools.executeGrepSearch(ws, buildJsonObject { put("pattern", "TOKEN") })
            assertTrue(grepOk)
            val matches = Json.parseToJsonElement(grepJson).jsonObject["matches"]!!.jsonArray
            assertEquals(1, matches.size)
            assertEquals("sub/safe.txt", matches[0].jsonObject["path"]!!.jsonPrimitive.content)
            assertFalse(grepJson.contains("OUTSIDE_SECRET_TOKEN") || grepJson.contains("GIT_SECRET_TOKEN") || grepJson.contains("SSH_SECRET_TOKEN") || grepJson.contains("DATA_SECRET_TOKEN"))
            assertTrue(safeFile.exists())
        } finally {
            root.deleteRecursively()
        }
    }

    @Test
    fun editFileEnforcesBinaryExtensionInputSizeAndWriteExpansionLimits() {
        val root = Files.createTempDirectory("osmat-edit-guards-").toFile()
        try {
            val ws = File(root, "ws").apply { mkdirs() }

            // 1. Binary extension rejection (including uppercase extension) leaves bytes untouched
            val pngBytes = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 'a'.code.toByte())
            val pngFile = File(ws, "image.PNG").apply { writeBytes(pngBytes) }
            val (binOk, binJson) = OnDeviceFileAndSkillTools.executeEditFile(ws, buildJsonObject {
                put("path", "image.PNG"); put("oldText", "a"); put("newText", "b")
            })
            assertFalse(binOk)
            assertTrue(binJson.contains("Binary file cannot be edited"))
            assertTrue(pngFile.readBytes().contentEquals(pngBytes))

            // 2. Input file exceeding 256 KiB is rejected before reading and left untouched
            val oversizedContent = "a".repeat(256 * 1024 + 1)
            val oversizedFile = File(ws, "too-big.txt").apply { writeText(oversizedContent) }
            val (bigOk, bigJson) = OnDeviceFileAndSkillTools.executeEditFile(ws, buildJsonObject {
                put("path", "too-big.txt"); put("oldText", "a"); put("newText", "b"); put("replaceAll", true)
            })
            assertFalse(bigOk)
            assertTrue(bigJson.contains("256 KiB"))
            assertEquals(oversizedContent.length.toLong(), oversizedFile.length())

            // 3. replaceAll=true expansion exceeding 512 KiB is rejected before replacing or creating temp files
            val expandBase = "x".repeat(200 * 1024)
            val expandFile = File(ws, "expand.txt").apply { writeText(expandBase) }
            val (expOk, expJson) = OnDeviceFileAndSkillTools.executeEditFile(ws, buildJsonObject {
                put("path", "expand.txt"); put("oldText", "x"); put("newText", "xxx"); put("replaceAll", true)
            })
            assertFalse(expOk)
            assertTrue(expJson.contains("512 KiB"))
            assertEquals(expandBase, expandFile.readText())
            assertTrue(ws.listFiles().orEmpty().none { it.name.startsWith(".osmat-tmp-") })

            // 4. Multi-byte UTF-8 expansion with equal char length exceeding 512 KiB bytes is rejected before write
            val utf8File = File(ws, "utf8.txt").apply { writeText(expandBase) }
            val (utf8Ok, utf8Json) = OnDeviceFileAndSkillTools.executeEditFile(ws, buildJsonObject {
                put("path", "utf8.txt"); put("oldText", "x"); put("newText", "中"); put("replaceAll", true)
            })
            assertFalse(utf8Ok)
            assertTrue(utf8Json.contains("512 KiB"))
            assertEquals(expandBase, utf8File.readText())
            assertTrue(ws.listFiles().orEmpty().none { it.name.startsWith(".osmat-tmp-") })

            // 5. Valid edits at exact 256 KiB read / 512 KiB write boundaries and CRLF preservation succeed
            val exactReadContent = "a".repeat(256 * 1024)
            val exactFile = File(ws, "exact.txt").apply { writeText(exactReadContent) }
            val (exactOk, exactJson) = OnDeviceFileAndSkillTools.executeEditFile(ws, buildJsonObject {
                put("path", "exact.txt"); put("oldText", "a"); put("newText", "ab"); put("replaceAll", true)
            })
            assertTrue(exactOk)
            assertTrue(exactJson.contains("\"bytesWritten\":${512 * 1024}"))
            assertEquals(512 * 1024L, exactFile.length())

            val crlfFile = File(ws, "crlf.txt").apply { writeText("line1\r\nold\r\nline3\r\n") }
            val (crlfOk, _) = OnDeviceFileAndSkillTools.executeEditFile(ws, buildJsonObject {
                put("path", "crlf.txt"); put("oldText", "old"); put("newText", "new")
            })
            assertTrue(crlfOk)
            assertEquals("line1\r\nnew\r\nline3\r\n", crlfFile.readText())
        } finally {
            root.deleteRecursively()
        }
    }
}
