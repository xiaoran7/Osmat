package dev.tanner.osmat

import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.keepalive.PhoneWireGeminiAndPayloads
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Targeted regression suite covering all 7 Android Agent v2.6.5 code review hardening fixes:
 * 1) OpenAI/Gemini reasoning_content & reasoning_effort gating + Claude 5 / Gemini 4 thinking budgets
 * 2) Native Gemini v1beta functionCall thoughtSignature extraction, persistence, and replay
 * 3) Disk-projected entries ID parity with SSE stream IDs + linear parentId chain on parallel tools
 * 4) Superseded run flush ordering + validated-before-truncate GATEWAY_UNCONFIGURED safety
 * 5) Multi-tool turn safe branchSession & truncateSession (beforeEntryId / afterEntryId / keepCount)
 * 6) onApprovalDismissed callback fired on both POST /v1/approvals/:id and POST /v1/runs/:id/abort
 * 7) EmbeddedPosixShell cross-chunk UTF-8 incremental decoding & __OSMAT_PWD__ sentinel filtering
 *
 * Author: Tanner
 */
class AndroidAgentReviewFixesTest {

    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun geminiKeepsTheFullGatewayModelId() {
        fun url(modelId: String) = PhoneWireGeminiAndPayloads.resolveTargetUrl(
            "https://gateway.example", PhoneDirectWireClient.WireProtocol.GEMINI, modelId,
        )
        assertEquals("https://gateway.example/v1beta/models/cloud%2Fgroup%2Fmodel%20a:streamGenerateContent?alt=sse", url("cloud/group/model a"))
        assertEquals(url("gemini-2.5-pro"), url("google/models/gemini-2.5-pro"))
        assertEquals(url("gemini-2.5-pro"), url("models/gemini-2.5-pro"))
    }

    @Test
    fun openAiReasoningGatingAndClaude5Gemini4ThinkingBudget() {
        assertFalse(PhoneWireGeminiAndPayloads.supportsOpenAiReasoningContent("google/gemini-2.5-pro", "http://127.0.0.1:3425"))
        assertFalse(PhoneWireGeminiAndPayloads.supportsOpenAiReasoningContent("gemini-2.5-flash", "http://127.0.0.1:3425"))
        assertFalse(PhoneWireGeminiAndPayloads.supportsOpenAiReasoningContent("deepseek-r1", "https://api.openai.com/v1"))
        assertFalse(PhoneWireGeminiAndPayloads.supportsOpenAiReasoningContent("deepseek-r1", "https://generativelanguage.googleapis.com/v1beta/openai"))
        assertFalse(PhoneWireGeminiAndPayloads.supportsOpenAiReasoningContent("deepseek-r1", "https://demo.openai.azure.com/openai/v1"))
        assertFalse(PhoneWireGeminiAndPayloads.supportsOpenAiReasoningContent("deepseek-r1", "https://gw.example.com/v1/openai"))
        assertTrue(PhoneWireGeminiAndPayloads.supportsOpenAiReasoningContent("deepseek/deepseek-reasoner", "https://api.deepseek.com/v1"))
        assertTrue(PhoneWireGeminiAndPayloads.supportsOpenAiReasoningContent("cloud/group/codex", "http://127.0.0.1:3425"))

        val history = listOf(
            PhoneDirectWireClient.AgentMessage.User("Solve"),
            PhoneDirectWireClient.AgentMessage.Assistant(
                content = "Working",
                toolCalls = listOf(PhoneDirectWireClient.AgentToolCall("call_r_1", "exec_shell", """{"command":"echo 1"}""", buildJsonObject { put("command", "echo 1") })),
                reasoningContent = "Internal chain",
            ),
            PhoneDirectWireClient.AgentMessage.ToolResult("call_r_1", "1", false, "exec_shell"),
            PhoneDirectWireClient.AgentMessage.User("Next"),
        )
        // Strict OpenAI host + non-reasoning gpt-4o: omit both reasoning_content and reasoning_effort
        val oaiChat = json.parseToJsonElement(
            PhoneWireGeminiAndPayloads.buildPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "https://api.openai.com/v1", apiKey = "", modelId = "openai/gpt-4o",
                    messages = history, protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS, reasoningEffort = "medium",
                ),
            ),
        ).jsonObject
        assertFalse("Non-reasoning gpt-4o must omit reasoning_effort", oaiChat.containsKey("reasoning_effort"))
        assertFalse("api.openai.com must omit reasoning_content", oaiChat["messages"]!!.jsonArray[1].jsonObject.containsKey("reasoning_content"))

        val oaiRespNonReasoning = json.parseToJsonElement(
            PhoneWireGeminiAndPayloads.buildPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "https://api.openai.com/v1", apiKey = "", modelId = "gpt-4o",
                    messages = history, protocol = PhoneDirectWireClient.WireProtocol.RESPONSES, reasoningEffort = "medium",
                ),
            ),
        ).jsonObject
        assertFalse("Non-reasoning gpt-4o must omit Responses reasoning", oaiRespNonReasoning.containsKey("reasoning"))

        // Gemini model via OpenAI-compat gateway must omit reasoning_content
        val geminiCompat = json.parseToJsonElement(
            PhoneWireGeminiAndPayloads.buildPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "http://127.0.0.1:3425", apiKey = "", modelId = "google/gemini-2.5-pro",
                    messages = history, protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS, reasoningEffort = "medium",
                ),
            ),
        ).jsonObject
        assertFalse(geminiCompat["messages"]!!.jsonArray[1].jsonObject.containsKey("reasoning_content"))

        // DeepSeek reasoning model on DeepSeek/Magpie gateway keeps both reasoning_content and reasoning_effort
        val deepseekChat = json.parseToJsonElement(
            PhoneWireGeminiAndPayloads.buildPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "https://api.deepseek.com/v1", apiKey = "", modelId = "deepseek/deepseek-r1",
                    messages = history, protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS, reasoningEffort = "medium",
                ),
            ),
        ).jsonObject
        assertEquals("medium", deepseekChat["reasoning_effort"]?.jsonPrimitive?.content)
        assertEquals("Internal chain", deepseekChat["messages"]!!.jsonArray[1].jsonObject["reasoning_content"]?.jsonPrimitive?.content)

        // Reasoning model on OpenAI Responses keeps reasoning object
        val responsesRequest = PhoneDirectWireClient.AgentWireRequest(
            baseUrl = "https://api.openai.com/v1", apiKey = "", modelId = "openai/o3-mini",
            messages = history, protocol = PhoneDirectWireClient.WireProtocol.RESPONSES, reasoningEffort = "xhigh",
        )
        fun wireEffort(req: PhoneDirectWireClient.AgentWireRequest) =
            json.parseToJsonElement(PhoneWireGeminiAndPayloads.buildPayload(req)).jsonObject["reasoning"]
                ?.jsonObject?.get("effort")?.jsonPrimitive?.content
        assertEquals("high", wireEffort(responsesRequest))
        assertEquals(null, wireEffort(responsesRequest.copy(reasoningEffort = "none")))
        assertEquals("xhigh", wireEffort(responsesRequest.copy(modelId = "openai/gpt-5.4-pro")))
        for (effort in listOf("minimal", "max", "ultra", "persistent")) {
            assertEquals(effort, wireEffort(responsesRequest.copy(modelId = "custom-route", reasoningEffort = effort)))
        }

        // Claude 5 & Gemini 4 thinking budgets
        assertEquals(4096, OnDeviceAgentHelpers.resolveThinkingBudget("medium", PhoneDirectWireClient.WireProtocol.MESSAGES, "anthropic/claude-sonnet-5"))
        assertEquals(8192, OnDeviceAgentHelpers.resolveThinkingBudget("high", PhoneDirectWireClient.WireProtocol.MESSAGES, "claude-opus-5"))
        assertEquals(8192, OnDeviceAgentHelpers.resolveThinkingBudget("high", PhoneDirectWireClient.WireProtocol.GEMINI, "google/gemini-4-pro"))

        val claude5Payload = json.parseToJsonElement(
            PhoneWireGeminiAndPayloads.buildPayload(
                PhoneDirectWireClient.AgentWireRequest(
                    baseUrl = "http://127.0.0.1:3425", apiKey = "", modelId = "anthropic/claude-sonnet-5",
                    messages = listOf(PhoneDirectWireClient.AgentMessage.User("hi")),
                    protocol = PhoneDirectWireClient.WireProtocol.MESSAGES, reasoningEffort = "medium",
                ),
            ),
        ).jsonObject
        assertEquals("enabled", claude5Payload["thinking"]?.jsonObject?.get("type")?.jsonPrimitive?.content)
        assertEquals(4096, claude5Payload["thinking"]?.jsonObject?.get("budget_tokens")?.jsonPrimitive?.content?.toInt())
    }

    @Test
    fun nativeGeminiV1BetaThoughtSignatureParsePersistAndReplay() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-review-gem-sig-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        val posix = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws"))
        val capturedBodies = Collections.synchronizedList(ArrayList<String>())
        val reqCount = AtomicInteger(0)

        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val port = server.localPort
        val worker = Thread {
            try {
                while (!server.isClosed) {
                    val sock = server.accept()
                    sock.use { s ->
                        val body = readHttpBody(s)
                        capturedBodies.add(body)
                        val sse = when (reqCount.incrementAndGet()) {
                            1 -> """data: {"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"name":"exec_shell","args":{"command":"printf 'GEM_SIG_OK'"}},"thoughtSignature":"gem_sig_alpha_991"}]},"finishReason":"STOP"}]}"""
                            2 -> """data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Run1 done"}]},"finishReason":"STOP"}]}"""
                            else -> """data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Run2 done"}]},"finishReason":"STOP"}]}"""
                        }
                        val payload = "$sse\n\n".toByteArray(StandardCharsets.UTF_8)
                        val out = s.getOutputStream()
                        out.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${payload.size}\r\nConnection: close\r\n\r\n".toByteArray(StandardCharsets.US_ASCII))
                        out.write(payload)
                        out.flush()
                    }
                }
            } catch (_: Exception) {
                // server closed
            }
        }.apply { isDaemon = true; start() }

        try {
            store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:$port", wireProtocol = "gemini", defaultModel = "google/gemini-2.5-pro")
            val wire = PhoneDirectWireClient(connectTimeoutMs = 3_000, readTimeoutMs = 5_000)
            val runner = OnDeviceAgentRunner(null, wire, store, posix, null, null)

            val sum1 = runner.runStreaming(OnDeviceAgentRunner.AgentRunParams("r_gem_1", "s_gem", "Run echo", wireProtocol = "gemini")) { _, _ -> }
            assertTrue("Run 1 must succeed: ${sum1.errorMessage}", sum1.ok)
            val sum2 = runner.runStreaming(OnDeviceAgentRunner.AgentRunParams("r_gem_2", "s_gem", "Follow up", wireProtocol = "gemini")) { _, _ -> }
            assertTrue("Run 2 must succeed: ${sum2.errorMessage}", sum2.ok)

            // Verify persisted StoredToolCall retained thoughtSignature
            val storedAssistant = store.getSession("s_gem")!!.messages.first { it.role == "assistant" && it.toolCalls.isNotEmpty() }
            assertEquals("gem_sig_alpha_991", storedAssistant.toolCalls.first().thoughtSignature)

            // Verify both same-run Turn 2 and cross-turn Run 2 replayed thoughtSignature as sibling of functionCall
            assertEquals(3, capturedBodies.size)
            for (reqIdx in listOf(1, 2)) {
                val reqObj = json.parseToJsonElement(capturedBodies[reqIdx]).jsonObject
                val fcParts = reqObj["contents"]!!.jsonArray
                    .filter { it.jsonObject["role"]?.jsonPrimitive?.content == "model" }
                    .flatMap { it.jsonObject["parts"]!!.jsonArray }
                    .map { it.jsonObject }
                    .filter { it.containsKey("functionCall") }
                assertTrue("Request #$reqIdx must contain model functionCall part", fcParts.isNotEmpty())
                assertEquals("gem_sig_alpha_991", fcParts.first()["thoughtSignature"]?.jsonPrimitive?.content)
            }
        } finally {
            runCatching { server.close() }
            worker.join(1_000)
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun projectedEntryIdsMatchSseAndMaintainLinearParentChain() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-review-ids-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:3425", defaultModel = "test/m1")
        val posix = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws"))

        val wireCalls = AtomicInteger(0)
        val wire = object : PhoneDirectWireClient() {
            override fun streamAgentTurn(
                request: AgentWireRequest,
                onThinkingDelta: (String) -> Unit,
                onTextDelta: (String) -> Unit,
            ): AgentWireOutcome = when (wireCalls.incrementAndGet()) {
                1 -> AgentWireOutcome(
                    ok = true, statusCode = 200, protocol = request.protocol, text = "Probing two tools",
                    toolCalls = listOf(
                        AgentToolCall("call_parallel_alpha_1", "exec_shell", """{"command":"printf 'A1'"}""", buildJsonObject { put("command", "printf 'A1'") }),
                        AgentToolCall("call_parallel_beta_2", "exec_shell", """{"command":"printf 'B2'"}""", buildJsonObject { put("command", "printf 'B2'") }),
                    ),
                )
                else -> AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "All done.")
            }
        }

        try {
            val runner = OnDeviceAgentRunner(null, wire, store, posix, null, null)
            val sseToolCallIds = ArrayList<String>()
            val sum = runner.runStreaming(OnDeviceAgentRunner.AgentRunParams("run_align_1", "s_align", "Run parallel")) { ev, data ->
                if (ev == "tool_start") {
                    sseToolCallIds.add(json.parseToJsonElement(data).jsonObject["toolCallId"]!!.jsonPrimitive.content)
                }
            }
            assertTrue(sum.ok)
            assertEquals(listOf("call_parallel_alpha_1", "call_parallel_beta_2"), sseToolCallIds)

            val entries = store.getSession("s_align")!!.toJson()["entries"]!!.jsonArray.map { it.jsonObject }
            val ids = entries.map { it["id"]!!.jsonPrimitive.content }
            assertEquals(
                listOf(
                    "run_align_1_user",
                    "run_align_1_assistant_t1",
                    "call_parallel_alpha_1",
                    "call_parallel_beta_2",
                    "call_parallel_alpha_1_res",
                    "call_parallel_beta_2_res",
                    "run_align_1_assistant",
                ),
                ids,
            )

            // Verify strictly linear parentId chain so active-branch walk never drops call_parallel_alpha_1_res
            val byId = entries.associateBy { it["id"]!!.jsonPrimitive.content }
            val chain = ArrayList<String>()
            var cur: String? = ids.last()
            while (cur != null && cur !in chain) {
                chain.add(cur)
                val p = byId[cur]?.get("parentId")
                cur = if (p == null || p is JsonNull) null else p.jsonPrimitive.content
            }
            chain.reverse()
            assertEquals("Linear parentId chain must cover every projected entry", ids, chain)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun supersededRunFlushesBeforeReplacementAndUnconfiguredTruncatePreservesHistory() {
        val tempRoot = Files.createTempDirectory("osmat-review-race-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        val posix = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws"))

        // Part A: Unconfigured gateway + truncateBeforeEntryId must NOT delete existing session history
        store.appendStructuredMessages(
            sessionId = "s_safe",
            modelId = "test/m1",
            newMessages = listOf(
                SecureConfigStore.StoredSessionMessage("user", "keep-1", 10L, "e_keep_1"),
                SecureConfigStore.StoredSessionMessage("assistant", "keep-2", 20L, "e_keep_2"),
            ),
        )
        val uncfgServer = LoopbackControlServer(requestedPort = 0, configStore = store, posixShell = posix)
        try {
            val port = uncfgServer.start()
            val resp = httpRequest(
                port, "POST", "/v1/runs/stream",
                """{"sessionId":"s_safe","prompt":"retry","truncateBeforeEntryId":"e_keep_2"}""",
            )
            assertEquals(200, resp.first)
            assertTrue("Must emit GATEWAY_UNCONFIGURED: ${resp.second}", resp.second.contains("GATEWAY_UNCONFIGURED"))
            val after = store.getSession("s_safe")!!.messages
            assertEquals("Unconfigured run must NOT mutate session history", listOf("e_keep_1", "e_keep_2"), after.map { it.entryId })
        } finally {
            uncfgServer.close()
        }

        // Part B: Superseded run finishes flushing before replacement run executes
        store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:3425", defaultModel = "test/m1")
        val run1Entered = CountDownLatch(1)
        val run1ExitedWire = AtomicBoolean(false)
        val run2SawRun1Exited = AtomicBoolean(false)
        val wireCalls = AtomicInteger(0)

        val wire = object : PhoneDirectWireClient() {
            override fun streamAgentTurn(
                request: AgentWireRequest,
                onThinkingDelta: (String) -> Unit,
                onTextDelta: (String) -> Unit,
            ): AgentWireOutcome {
                val n = wireCalls.incrementAndGet()
                return if (n == 1) {
                    run1Entered.countDown()
                    val deadline = System.currentTimeMillis() + 1_200L
                    while (System.currentTimeMillis() < deadline && request.isCancelled?.invoke() != true) {
                        Thread.sleep(15L)
                    }
                    Thread.sleep(80L)
                    run1ExitedWire.set(true)
                    AgentWireOutcome(ok = false, statusCode = 0, protocol = request.protocol, errorMessage = "cancelled")
                } else {
                    run2SawRun1Exited.set(run1ExitedWire.get())
                    AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "Run2 clean answer")
                }
            }
        }

        val server = LoopbackControlServer(requestedPort = 0, wireClient = wire, configStore = store, posixShell = posix)
        try {
            val port = server.start()
            val t1 = Thread {
                runCatching { httpRequest(port, "POST", "/v1/runs/stream", """{"runId":"r_old","sessionId":"s_race","prompt":"Old prompt"}""") }
            }.apply { isDaemon = true; start() }
            assertTrue("Run 1 should enter wire", run1Entered.await(5, TimeUnit.SECONDS))

            val r2 = httpRequest(port, "POST", "/v1/runs/stream", """{"runId":"r_new","sessionId":"s_race","prompt":"New prompt"}""")
            assertEquals(200, r2.first)
            assertTrue(r2.second.contains("Run2 clean answer"))
            t1.join(3_000)

            assertTrue("Replacement run must wait for superseded run to exit/flush before running", run2SawRun1Exited.get())
            val finalMsgs = store.getSession("s_race")!!.messages
            assertEquals("Run2 clean answer", finalMsgs.last().content)
            assertEquals("r_new_assistant", finalMsgs.last().entryId)
        } finally {
            server.close()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun multiToolBranchAndTruncateKeepZeroDanglingToolCalls() {
        val tempRoot = Files.createTempDirectory("osmat-review-slice-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))

        fun seedMultiToolSession(sid: String) {
            store.deleteSession(sid)
            store.appendStructuredMessages(
                sessionId = sid,
                modelId = "test/m1",
                newMessages = listOf(
                    SecureConfigStore.StoredSessionMessage("user", "Start", 1L, "u1"),
                    SecureConfigStore.StoredSessionMessage(
                        role = "assistant", content = "Running 2 tools", timestampMs = 2L, entryId = "a1",
                        toolCalls = listOf(
                            SecureConfigStore.StoredToolCall("call_alpha_001", "exec_shell", """{"command":"echo 1"}"""),
                            SecureConfigStore.StoredToolCall("call_beta_002", "exec_shell", """{"command":"echo 2"}"""),
                        ),
                    ),
                    SecureConfigStore.StoredSessionMessage("tool", "out1", 3L, "call_alpha_001_res", toolCallId = "call_alpha_001", toolName = "exec_shell"),
                    SecureConfigStore.StoredSessionMessage("tool", "out2", 4L, "call_beta_002_res", toolCallId = "call_beta_002", toolName = "exec_shell"),
                    SecureConfigStore.StoredSessionMessage("assistant", "Finished", 5L, "a2"),
                ),
            )
        }

        fun assertZeroDangling(label: String, msgs: List<SecureConfigStore.StoredSessionMessage>) {
            val open = LinkedHashSet<String>()
            for (m in msgs) {
                when (m.role) {
                    "assistant" -> {
                        assertTrue("$label: dangling tool calls before next assistant: $open", open.isEmpty())
                        m.toolCalls.forEach { open.add(it.id) }
                    }
                    "tool" -> assertTrue("$label: orphan tool result ${m.toolCallId}", open.remove(m.toolCallId))
                    else -> assertTrue("$label: dangling tool calls before ${m.role}: $open", open.isEmpty())
                }
            }
            assertTrue("$label: trailing dangling tool calls: $open", open.isEmpty())
        }

        try {
            // 1. branchSession on tc1 includes full paired tool_results; on tr1 filters assistant.toolCalls to [call_alpha_001]
            seedMultiToolSession("s_br")
            val brFromTc1 = store.branchSession("s_br", entryId = "call_alpha_001", newTitle = "From tc1")!!
            assertZeroDangling("branch tc1", brFromTc1.messages)
            assertEquals(2, brFromTc1.messages.count { it.role == "tool" })

            val brFromTr1 = store.branchSession("s_br", entryId = "call_alpha_001_res", newTitle = "From tr1")!!
            assertZeroDangling("branch tr1", brFromTr1.messages)
            assertEquals(listOf("call_alpha_001"), brFromTr1.messages[1].toolCalls.map { it.id })
            assertEquals(listOf("call_alpha_001"), brFromTr1.messages.filter { it.role == "tool" }.map { it.toolCallId })

            // 2. truncateSession(beforeEntryId = tr1) rolls back before owning assistant a1
            seedMultiToolSession("s_t_before")
            val tBefore = store.truncateSession("s_t_before", beforeEntryId = "call_alpha_001_res")!!
            assertZeroDangling("truncate before tr1", tBefore.messages)
            assertEquals(listOf("u1"), tBefore.messages.map { it.entryId })

            // 3. truncateSession(afterEntryId = tr1) filters assistant.toolCalls to [call_alpha_001]
            seedMultiToolSession("s_t_after")
            val tAfter = store.truncateSession("s_t_after", afterEntryId = "call_alpha_001_res")!!
            assertZeroDangling("truncate after tr1", tAfter.messages)
            assertEquals(listOf("call_alpha_001"), tAfter.messages[1].toolCalls.map { it.id })
            assertEquals(3, tAfter.messages.size)

            // 4. truncateSession(keepCount) aligns with projected entries and leaves zero dangling calls
            seedMultiToolSession("s_t_keep")
            val tKeep3 = store.truncateSession("s_t_keep", keepCount = 3)!! // lands inside tool_call entries
            assertZeroDangling("truncate keepCount=3", tKeep3.messages)
            seedMultiToolSession("s_t_keep0")
            assertEquals(0, store.truncateSession("s_t_keep0", keepCount = 0)!!.messages.size)
            seedMultiToolSession("s_t_keep99")
            assertEquals(5, store.truncateSession("s_t_keep99", keepCount = 99)!!.messages.size)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun approvalDismissedFiredOnApproveAndOnAbort() {
        val tempRoot = Files.createTempDirectory("osmat-review-appr-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:3425", defaultModel = "test/m1")
        val posix = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws"))

        val dismissedIds = Collections.synchronizedList(ArrayList<String>())
        val turnInRun = AtomicInteger(0)
        val wire = object : PhoneDirectWireClient() {
            override fun streamAgentTurn(
                request: AgentWireRequest,
                onThinkingDelta: (String) -> Unit,
                onTextDelta: (String) -> Unit,
            ): AgentWireOutcome {
                val hasToolResult = request.messages.any { it is AgentMessage.ToolResult }
                return if (!hasToolResult) {
                    val idx = turnInRun.incrementAndGet()
                    AgentWireOutcome(
                        ok = true, statusCode = 200, protocol = request.protocol, text = "",
                        toolCalls = listOf(
                            AgentToolCall(
                                id = "call_risky_dismiss_$idx",
                                name = "exec_shell",
                                argumentsJson = """{"command":"rm -rf ./tmp_dismiss_$idx && echo DISMISS_OK"}""",
                                arguments = buildJsonObject { put("command", "rm -rf ./tmp_dismiss_$idx && echo DISMISS_OK") },
                            ),
                        ),
                    )
                } else {
                    AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "Approved complete")
                }
            }
        }

        val server = LoopbackControlServer(
            requestedPort = 0, wireClient = wire, configStore = store, posixShell = posix,
            onApprovalDismissed = { dismissedIds.add(it) },
        )
        try {
            val port = server.start()

            // Flow A: Resolve approval via POST /v1/approvals/:id -> fires onApprovalDismissed(aid1)
            val tA = Thread {
                runCatching { httpRequest(port, "POST", "/v1/runs/stream", """{"runId":"r_appr_ok","sessionId":"s_appr_ok","prompt":"Run risky A"}""") }
            }.apply { isDaemon = true; start() }
            val aid1 = awaitPendingApprovalId(port, "s_appr_ok")
            assertNotNull("Flow A must enter pendingApproval", aid1)
            val apRes = httpRequest(port, "POST", "/v1/approvals/$aid1", """{"approved":true}""")
            assertEquals(200, apRes.first)
            tA.join(5_000)
            assertTrue("POST /v1/approvals/:id must trigger onApprovalDismissed($aid1): $dismissedIds", aid1 in dismissedIds)

            // Flow B: Abort run while approval is pending -> fires onApprovalDismissed(aid2)
            val tB = Thread {
                runCatching { httpRequest(port, "POST", "/v1/runs/stream", """{"runId":"r_appr_abort","sessionId":"s_appr_abort","prompt":"Run risky B"}""") }
            }.apply { isDaemon = true; start() }
            val aid2 = awaitPendingApprovalId(port, "s_appr_abort")
            assertNotNull("Flow B must enter pendingApproval", aid2)
            val abortRes = httpRequest(port, "POST", "/v1/runs/r_appr_abort/abort", "{}")
            assertEquals(200, abortRes.first)
            tB.join(5_000)
            assertTrue("POST /v1/runs/:id/abort must trigger onApprovalDismissed($aid2): $dismissedIds", aid2 in dismissedIds)
        } finally {
            server.close()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun embeddedPosixShellCrossChunkUtf8AndSentinelFiltering() = runBlocking {
        // 1. Split 3-byte Chinese UTF-8 characters and __OSMAT_PWD__ sentinel across arbitrary byte boundaries
        val rawText = "你好世界，手机端测试正常！\n普通第二行\n__OSMAT_PWD__:/data/local/tmp/workspace\n"
        val rawBytes = rawText.toByteArray(StandardCharsets.UTF_8)
        // Cut into hostile 2-byte chunks so every 3-byte Chinese char AND "__OSMAT_PWD__:" are split mid-sequence
        val hostileChunks = ArrayList<ByteArray>()
        var off = 0
        while (off < rawBytes.size) {
            val end = minOf(off + 2, rawBytes.size)
            hostileChunks.add(rawBytes.copyOfRange(off, end))
            off = end
        }
        val joined = EmbeddedPosixShell.decodeUtf8DeltaChunks(hostileChunks, filterPwdSentinel = true).joinToString("")
        assertFalse("Cross-chunk UTF-8 must contain zero U+FFFD: $joined", joined.contains('\uFFFD'))
        assertFalse("Cross-chunk stdout must never leak __OSMAT_PWD__: $joined", joined.contains("__OSMAT_PWD__"))
        assertEquals("你好世界，手机端测试正常！\n普通第二行\n", joined)

        // 2. Also verify sentinel embedded mid-line without trailing newline at EOF is stripped cleanly
        val midLineBytes = "前置输出__OSMAT_PWD__:/tmp/hidden".toByteArray(StandardCharsets.UTF_8)
        val split1 = listOf(midLineBytes.copyOfRange(0, 7), midLineBytes.copyOfRange(7, 15), midLineBytes.copyOfRange(15, midLineBytes.size))
        val joinedMid = EmbeddedPosixShell.decodeUtf8DeltaChunks(split1, filterPwdSentinel = true).joinToString("")
        assertEquals("前置输出", joinedMid)

        // 3. Real EmbeddedPosixShell.execute streaming delta check with multi-byte UTF-8 Chinese output
        val tempRoot = Files.createTempDirectory("osmat-review-shell-").toFile()
        try {
            val shell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws"))
            val streamed = StringBuilder()
            val res = shell.execute(
                command = "printf '中文流式测试_无乱码_42\\n'",
                sessionId = "s_utf8",
                onOutputDelta = { stream, delta -> if (stream == "stdout") streamed.append(delta) },
            )
            assertTrue("Shell execute should succeed: ${res.stderr}", res.ok)
            assertTrue("Streamed stdout must contain Chinese output: $streamed", streamed.toString().contains("中文流式测试_无乱码_42"))
            assertFalse("Streamed stdout must contain zero U+FFFD", streamed.toString().contains('\uFFFD'))
            assertFalse("Streamed stdout must not leak __OSMAT_PWD__", streamed.toString().contains("__OSMAT_PWD__"))
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    private fun awaitPendingApprovalId(port: Int, sessionId: String): String? {
        val deadline = System.currentTimeMillis() + 5_000L
        while (System.currentTimeMillis() < deadline) {
            val res = httpRequest(port, "GET", "/v1/runs/active?sessionId=$sessionId", null)
            if (res.first == 200) {
                val runs = json.parseToJsonElement(res.second).jsonObject["runs"]?.jsonArray
                val aid = runs?.firstOrNull()?.jsonObject?.get("pendingApproval")
                    ?.takeIf { it !is JsonNull }?.jsonObject?.get("approvalId")?.jsonPrimitive?.content
                if (!aid.isNullOrBlank()) return aid
            }
            Thread.sleep(30L)
        }
        return null
    }

    private fun readHttpBody(sock: Socket): String {
        val reader = BufferedReader(InputStreamReader(sock.getInputStream(), StandardCharsets.UTF_8))
        var contentLength = 0
        while (true) {
            val line = reader.readLine() ?: break
            if (line.isEmpty()) break
            if (line.lowercase().startsWith("content-length:")) {
                contentLength = line.substringAfter(':').trim().toIntOrNull() ?: 0
            }
        }
        val chars = CharArray(contentLength)
        var readTotal = 0
        while (readTotal < contentLength) {
            val n = reader.read(chars, readTotal, contentLength - readTotal)
            if (n <= 0) break
            readTotal += n
        }
        return String(chars, 0, readTotal)
    }

    private fun httpRequest(port: Int, method: String, path: String, body: String?): Pair<Int, String> {
        Socket("127.0.0.1", port).use { sock ->
            sock.soTimeout = 10_000
            val bytes = body?.toByteArray(StandardCharsets.UTF_8) ?: ByteArray(0)
            val sb = StringBuilder()
                .append("$method $path HTTP/1.1\r\n")
                .append("Host: 127.0.0.1:$port\r\n")
                .append("Connection: close\r\n")
            if (body != null) {
                sb.append("Content-Type: application/json; charset=utf-8\r\n")
                sb.append("Content-Length: ${bytes.size}\r\n")
            }
            sb.append("\r\n")
            val out = sock.getOutputStream()
            out.write(sb.toString().toByteArray(StandardCharsets.US_ASCII))
            if (bytes.isNotEmpty()) out.write(bytes)
            out.flush()
            val raw = sock.getInputStream().readBytes().toString(StandardCharsets.UTF_8)
            val sep = raw.indexOf("\r\n\r\n")
            val head = if (sep >= 0) raw.substring(0, sep) else raw
            val respBody = if (sep >= 0) raw.substring(sep + 4) else ""
            val status = head.lineSequence().firstOrNull()?.split(' ')?.getOrNull(1)?.toIntOrNull() ?: 0
            return status to respBody
        }
    }
}
