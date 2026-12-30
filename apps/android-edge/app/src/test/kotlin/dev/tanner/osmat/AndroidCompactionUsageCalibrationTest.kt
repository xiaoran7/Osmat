package dev.tanner.osmat

import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.OnDeviceAgentEventSupport
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentTokenUsage
import dev.tanner.osmat.keepalive.PhoneDirectWireClient.AgentToolCall
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SecureConfigStore.StoredSessionMessage
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.InetSocketAddress
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicInteger

/**
 * Unit and loopback integration tests for Android compaction usage calibration:
 * - Loopback `/v1/runs/stream` `contextWindow` parsing (positive override vs omitted/non-positive fallback)
 * - Provider `lastTurnUsage` + post-turn delta calibration for CJK/underestimated sessions
 * - 1M custom `contextWindow` avoiding premature compaction and `thresholdPct == 0` disabling compaction
 * - Post-compaction baseline reset preventing stale pre-compaction usage from leaking across compaction
 * - `context_checkpoint(action="inspect")` reporting calibrated current-window usage and last-turn metrics
 *
 * Author: Tanner
 */
class AndroidCompactionUsageCalibrationTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun newStore(prefix: String, defaultModel: String = "gpt-5.4"): Pair<SecureConfigStore, File> {
        val dir = Files.createTempDirectory(prefix).toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), LinkedHashMap(), File(dir, "store"))
        store.saveGatewayConfig(apiBaseUrl = "https://api.example.test/v1", apiKey = "sk-test", defaultModel = defaultModel)
        return store to dir
    }

    private fun seedChineseHistory(store: SecureConfigStore, sessionId: String, modelId: String = "gpt-5.4") {
        val turns = (1..6).flatMap { i ->
            listOf(
                StoredSessionMessage("user", "第 $i 轮中文分析请求：" + "中文上下文测试内容。".repeat(18), entryId = "u$i"),
                StoredSessionMessage("assistant", "第 $i 轮中文分析回复：" + "已核对关键状态并记录结论。".repeat(18), entryId = "a$i"),
            )
        }
        store.appendStructuredMessages(sessionId, modelId, turns)
    }

    private fun inspectCall(id: String): AgentToolCall = AgentToolCall(
        id = id,
        name = "context_checkpoint",
        argumentsJson = """{"action":"inspect"}""",
        arguments = buildJsonObject { put("action", "inspect") },
    )

    private fun listFilesCall(id: String): AgentToolCall = AgentToolCall(
        id = id,
        name = "list_files",
        argumentsJson = """{}""",
        arguments = buildJsonObject {},
    )

    private fun parseInspectToolOutput(events: List<Pair<String, String>>, callId: String): JsonObject {
        val rawEvent = events.firstOrNull { (ev, data) ->
            ev == "tool_end" &&
                json.parseToJsonElement(data).jsonObject["toolCallId"]?.jsonPrimitive?.contentOrNull == callId
        }?.second
        assertNotNull("Expected tool_end for $callId", rawEvent)
        val outputStr = json.parseToJsonElement(rawEvent!!).jsonObject["output"]!!.jsonPrimitive.content
        return json.parseToJsonElement(outputStr).jsonObject
    }

    private fun postLoopbackSse(port: Int, token: String, path: String, bodyJson: String): Pair<Int, String> {
        val bodyBytes = bodyJson.toByteArray(StandardCharsets.UTF_8)
        Socket().use { sock ->
            sock.soTimeout = 10_000
            sock.connect(InetSocketAddress("127.0.0.1", port), 3_000)
            val req = buildString {
                append("POST $path HTTP/1.1\r\n")
                append("Host: 127.0.0.1:$port\r\n")
                append("X-Osmat-Token: $token\r\n")
                append("Content-Type: application/json\r\n")
                append("Content-Length: ${bodyBytes.size}\r\n")
                append("Connection: close\r\n\r\n")
            }
            val out = sock.getOutputStream()
            out.write(req.toByteArray(StandardCharsets.UTF_8))
            out.write(bodyBytes)
            out.flush()
            val buf = ByteArrayOutputStream()
            val inp = sock.getInputStream()
            val chunk = ByteArray(4096)
            while (true) {
                val n = inp.read(chunk)
                if (n < 0) break
                buf.write(chunk, 0, n)
            }
            val raw = buf.toString(StandardCharsets.UTF_8.name())
            val sep = raw.indexOf("\r\n\r\n")
            val head = if (sep >= 0) raw.substring(0, sep) else raw
            val status = head.lineSequence().firstOrNull()?.split(' ')?.getOrNull(1)?.toIntOrNull() ?: 0
            val body = if (sep >= 0) raw.substring(sep + 4) else ""
            return status to body
        }
    }

    private fun extractSseToolOutput(sseBody: String, callId: String): JsonObject {
        val dataLines = sseBody.lineSequence()
            .filter { it.startsWith("data: ") }
            .map { it.removePrefix("data: ").trim() }
            .toList()
        val toolEnd = dataLines.mapNotNull { runCatching { json.parseToJsonElement(it).jsonObject }.getOrNull() }
            .firstOrNull {
                it["type"]?.jsonPrimitive?.contentOrNull == "tool_end" &&
                    it["toolCallId"]?.jsonPrimitive?.contentOrNull == callId
            }
        assertNotNull("Expected SSE tool_end for $callId in:\n$sseBody", toolEnd)
        val outputStr = toolEnd!!["output"]!!.jsonPrimitive.content
        return json.parseToJsonElement(outputStr).jsonObject
    }

    @Test
    fun resolveReportedPromptTokensAndCalibrationHelpersHandleAllUsageShapes() {
        assertNull(OnDeviceAgentEventSupport.resolveReportedPromptTokens(null))
        assertNull(OnDeviceAgentEventSupport.resolveReportedPromptTokens(AgentTokenUsage()))
        assertNull(OnDeviceAgentEventSupport.resolveReportedPromptTokens(AgentTokenUsage(outputTokens = 40)))

        // totalInputTokens takes precedence (Anthropic MESSAGES already sums input + cacheRead + cacheWrite)
        assertEquals(
            26_000,
            OnDeviceAgentEventSupport.resolveReportedPromptTokens(
                AgentTokenUsage(
                    inputTokens = 6_000,
                    cacheReadTokens = 18_000,
                    cacheWriteTokens = 2_000,
                    cacheInputTokens = 26_000,
                    totalInputTokens = 26_000,
                ),
            ),
        )
        // OpenAI-style cached prompt without totalInputTokens does not double-count cacheReadTokens
        assertEquals(
            20_000,
            OnDeviceAgentEventSupport.resolveReportedPromptTokens(
                AgentTokenUsage(inputTokens = 20_000, cacheReadTokens = 15_000),
            ),
        )
        // Post-turn local delta adds on top of reported prompt tokens, never underestimates below currentEstimated
        val usage = AgentTokenUsage(inputTokens = 15_000, totalInputTokens = 15_000)
        assertEquals(15_400, OnDeviceAgentEventSupport.estimateThresholdContextTokens(2_400, usage, 2_000))
        assertEquals(15_000, OnDeviceAgentEventSupport.estimateThresholdContextTokens(1_500, usage, 2_000))
        assertEquals(18_000, OnDeviceAgentEventSupport.estimateThresholdContextTokens(18_000, usage, 18_000))
        // Unreported usage falls back to local estimate
        assertEquals(2_400, OnDeviceAgentEventSupport.estimateThresholdContextTokens(2_400, null, null))
    }

    @Test
    fun providerUsageCalibrationTriggersThresholdCompactionForCjkOn32kWindow() = runBlocking {
        val (store, dir) = newStore("osmat-cal-cjk-32k-")
        try {
            seedChineseHistory(store, "sess_cjk_32k")
            val turnCounter = AtomicInteger(0)
            val seenMessageCounts = mutableListOf<Int>()
            val wire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome {
                    seenMessageCounts.add(request.messages.size)
                    return when (turnCounter.incrementAndGet()) {
                        1 -> AgentWireOutcome(
                            ok = true,
                            statusCode = 200,
                            protocol = request.protocol,
                            toolCalls = listOf(listFilesCall("tc_cjk_1")),
                            stopReason = "tool_use",
                            usage = AgentTokenUsage(
                                inputTokens = 6_000,
                                outputTokens = 120,
                                cacheReadTokens = 18_000,
                                cacheWriteTokens = 2_000,
                                cacheInputTokens = 26_000,
                                totalInputTokens = 26_000,
                            ),
                        )
                        else -> AgentWireOutcome(
                            ok = true,
                            statusCode = 200,
                            protocol = request.protocol,
                            text = "已完成压缩后的分析。",
                            usage = AgentTokenUsage(inputTokens = 5_000, outputTokens = 60, totalInputTokens = 5_000),
                        )
                    }
                }
            }
            val events = mutableListOf<Pair<String, String>>()
            val runner = OnDeviceAgentRunner(null, wire, store, EmbeddedPosixShell(File(dir, "ws")), null, null)
            val summary = runner.runStreaming(
                OnDeviceAgentRunner.AgentRunParams(
                    runId = "run_cjk_32k",
                    sessionId = "sess_cjk_32k",
                    prompt = "继续检查中文上下文",
                    contextWindow = 32_000,
                    thresholdPct = 78,
                    keepRecentTurns = 2,
                    enableApprovals = false,
                ),
            ) { ev, data -> events.add(ev to data) }

            assertTrue(summary.ok)
            assertEquals(2, turnCounter.get())
            val compactions = events.filter { it.first == "compaction_done" }
                .map { json.parseToJsonElement(it.second).jsonObject }
            assertEquals(1, compactions.size)
            assertEquals("threshold", compactions[0]["trigger"]!!.jsonPrimitive.content)
            assertTrue(
                "Turn 2 must send compacted history smaller than Turn 1 (${seenMessageCounts[1]} < ${seenMessageCounts[0]})",
                seenMessageCounts[1] < seenMessageCounts[0],
            )
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun oneMillionContextWindowAvoidsPrematureCompactionAndZeroThresholdDisablesCompaction() = runBlocking {
        val (store, dir) = newStore("osmat-cal-1m-and-zero-")
        try {
            seedChineseHistory(store, "sess_1m")
            seedChineseHistory(store, "sess_zero")

            fun makeHighUsageWire(reportedPromptTokens: Int): PhoneDirectWireClient {
                val turns = AtomicInteger(0)
                return object : PhoneDirectWireClient() {
                    override fun streamAgentTurn(
                        request: AgentWireRequest,
                        onThinkingDelta: (String) -> Unit,
                        onTextDelta: (String) -> Unit,
                    ): AgentWireOutcome = when (turns.incrementAndGet()) {
                        1 -> AgentWireOutcome(
                            ok = true,
                            statusCode = 200,
                            protocol = request.protocol,
                            toolCalls = listOf(listFilesCall("tc_high_1")),
                            stopReason = "tool_use",
                            usage = AgentTokenUsage(
                                inputTokens = reportedPromptTokens,
                                outputTokens = 80,
                                totalInputTokens = reportedPromptTokens,
                            ),
                        )
                        else -> AgentWireOutcome(
                            ok = true,
                            statusCode = 200,
                            protocol = request.protocol,
                            text = "done",
                            usage = AgentTokenUsage(inputTokens = reportedPromptTokens + 200, outputTokens = 20, totalInputTokens = reportedPromptTokens + 200),
                        )
                    }
                }
            }

            // 1. 250k usage exceeds hardcoded 200k window, but stays well below 78% of 1M window -> no compaction
            val events1m = mutableListOf<Pair<String, String>>()
            val runner1m = OnDeviceAgentRunner(null, makeHighUsageWire(250_000), store, EmbeddedPosixShell(File(dir, "ws1")), null, null)
            val sum1m = runner1m.runStreaming(
                OnDeviceAgentRunner.AgentRunParams(
                    runId = "run_1m",
                    sessionId = "sess_1m",
                    prompt = "continue on 1m window",
                    contextWindow = 1_000_000,
                    thresholdPct = 78,
                    enableApprovals = false,
                ),
            ) { ev, data -> events1m.add(ev to data) }
            assertTrue(sum1m.ok)
            assertTrue("1M window must not compact at 250k tokens", events1m.none { it.first == "compaction_done" })

            // 2. thresholdPct = 0 disables threshold compaction even when usage exceeds 32k window
            val eventsZero = mutableListOf<Pair<String, String>>()
            val runnerZero = OnDeviceAgentRunner(null, makeHighUsageWire(30_000), store, EmbeddedPosixShell(File(dir, "ws2")), null, null)
            val sumZero = runnerZero.runStreaming(
                OnDeviceAgentRunner.AgentRunParams(
                    runId = "run_zero",
                    sessionId = "sess_zero",
                    prompt = "continue with threshold disabled",
                    contextWindow = 32_000,
                    thresholdPct = 0,
                    enableApprovals = false,
                ),
            ) { ev, data -> eventsZero.add(ev to data) }
            assertTrue(sumZero.ok)
            assertTrue("thresholdPct=0 must disable threshold compaction", eventsZero.none { it.first == "compaction_done" })
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun postCompactionBaselineResetClearsStaleUsageAndRecalibratesOnNextTurn() = runBlocking {
        val (store, dir) = newStore("osmat-cal-reset-")
        try {
            seedChineseHistory(store, "sess_reset")
            val turnCounter = AtomicInteger(0)
            val wire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome = when (turnCounter.incrementAndGet()) {
                    // Turn 1: high provider usage triggers threshold compaction before Turn 2
                    1 -> AgentWireOutcome(
                        ok = true,
                        statusCode = 200,
                        protocol = request.protocol,
                        toolCalls = listOf(listFilesCall("tc_r1")),
                        stopReason = "tool_use",
                        usage = AgentTokenUsage(
                            inputTokens = 27_000,
                            outputTokens = 50,
                            cacheReadTokens = 10_000,
                            cacheInputTokens = 27_000,
                            totalInputTokens = 27_000,
                        ),
                    )
                    // Turn 2 (post-compaction): provider omits usage, calls inspect -> must NOT see stale 27k
                    2 -> AgentWireOutcome(
                        ok = true,
                        statusCode = 200,
                        protocol = request.protocol,
                        toolCalls = listOf(inspectCall("tc_inspect_post_compact")),
                        stopReason = "tool_use",
                        usage = AgentTokenUsage(),
                    )
                    // Turn 3: fresh post-compaction provider usage (8k) -> no second compaction, inspect sees 8k
                    3 -> AgentWireOutcome(
                        ok = true,
                        statusCode = 200,
                        protocol = request.protocol,
                        toolCalls = listOf(inspectCall("tc_inspect_recalibrated")),
                        stopReason = "tool_use",
                        usage = AgentTokenUsage(
                            inputTokens = 8_000,
                            outputTokens = 40,
                            cacheReadTokens = 3_000,
                            cacheInputTokens = 8_000,
                            totalInputTokens = 8_000,
                        ),
                    )
                    else -> AgentWireOutcome(
                        ok = true,
                        statusCode = 200,
                        protocol = request.protocol,
                        text = "all done",
                        usage = AgentTokenUsage(inputTokens = 8_400, outputTokens = 20, totalInputTokens = 8_400),
                    )
                }
            }

            val events = mutableListOf<Pair<String, String>>()
            val runner = OnDeviceAgentRunner(null, wire, store, EmbeddedPosixShell(File(dir, "ws")), null, null)
            val summary = runner.runStreaming(
                OnDeviceAgentRunner.AgentRunParams(
                    runId = "run_reset",
                    sessionId = "sess_reset",
                    prompt = "验证压缩后基线重置",
                    contextWindow = 32_000,
                    thresholdPct = 78,
                    keepRecentTurns = 2,
                    enableApprovals = false,
                ),
            ) { ev, data -> events.add(ev to data) }

            assertTrue(summary.ok)
            assertEquals(4, turnCounter.get())
            assertEquals(1, events.count { it.first == "compaction_done" })

            val postCompactInspect = parseInspectToolOutput(events, "tc_inspect_post_compact")
            assertEquals(32_000, postCompactInspect["window"]!!.jsonPrimitive.intOrNull)
            assertEquals(false, postCompactInspect["usageReported"]!!.jsonPrimitive.booleanOrNull)
            assertFalse("Post-compaction inspect without provider usage must not leak stale reportedPromptTokens", postCompactInspect.containsKey("reportedPromptTokens"))
            assertFalse("Post-compaction inspect without provider usage must not leak stale cacheInputTokens", postCompactInspect.containsKey("cacheInputTokens"))
            val localEst = postCompactInspect["estimatedTokens"]!!.jsonPrimitive.intOrNull!!
            assertTrue("Post-compaction local estimate ($localEst) must be far below stale 27k", localEst in 1..10_000)

            val recalibratedInspect = parseInspectToolOutput(events, "tc_inspect_recalibrated")
            assertEquals(true, recalibratedInspect["usageReported"]!!.jsonPrimitive.booleanOrNull)
            assertEquals(8_000, recalibratedInspect["reportedPromptTokens"]!!.jsonPrimitive.intOrNull)
            assertEquals(8_000, recalibratedInspect["cacheInputTokens"]!!.jsonPrimitive.intOrNull)
            assertEquals(3_000, recalibratedInspect["cacheReadTokens"]!!.jsonPrimitive.intOrNull)
            val calibratedEst = recalibratedInspect["estimatedTokens"]!!.jsonPrimitive.intOrNull!!
            assertTrue("Recalibrated estimate ($calibratedEst) must be >= 8_000 and < 27_000", calibratedEst in 8_000..12_000)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun contextCheckpointInspectReportsCalibratedLastTurnUsageNotCumulativeTotals() = runBlocking {
        val (store, dir) = newStore("osmat-cal-inspect-")
        try {
            val turnCounter = AtomicInteger(0)
            val wire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome = when (turnCounter.incrementAndGet()) {
                    1 -> AgentWireOutcome(
                        ok = true,
                        statusCode = 200,
                        protocol = request.protocol,
                        toolCalls = listOf(listFilesCall("tc_i1")),
                        stopReason = "tool_use",
                        usage = AgentTokenUsage(
                            inputTokens = 10_000,
                            outputTokens = 100,
                            cacheReadTokens = 4_000,
                            cacheWriteTokens = 500,
                            cacheInputTokens = 14_500,
                            totalInputTokens = 14_500,
                        ),
                    )
                    2 -> AgentWireOutcome(
                        ok = true,
                        statusCode = 200,
                        protocol = request.protocol,
                        toolCalls = listOf(inspectCall("tc_inspect_turn2")),
                        stopReason = "tool_use",
                        usage = AgentTokenUsage(
                            inputTokens = 12_000,
                            outputTokens = 90,
                            cacheReadTokens = 5_000,
                            cacheWriteTokens = 300,
                            cacheInputTokens = 17_300,
                            totalInputTokens = 17_300,
                        ),
                    )
                    else -> AgentWireOutcome(
                        ok = true,
                        statusCode = 200,
                        protocol = request.protocol,
                        text = "inspected",
                        usage = AgentTokenUsage(inputTokens = 18_000, outputTokens = 30, totalInputTokens = 18_000),
                    )
                }
            }

            val events = mutableListOf<Pair<String, String>>()
            val runner = OnDeviceAgentRunner(null, wire, store, EmbeddedPosixShell(File(dir, "ws")), null, null)
            val summary = runner.runStreaming(
                OnDeviceAgentRunner.AgentRunParams(
                    runId = "run_inspect",
                    sessionId = "sess_inspect",
                    prompt = "检查上下文用量",
                    contextWindow = 64_000,
                    thresholdPct = 78,
                    enableApprovals = false,
                ),
            ) { ev, data -> events.add(ev to data) }

            assertTrue(summary.ok)
            val inspectObj = parseInspectToolOutput(events, "tc_inspect_turn2")
            assertEquals(64_000, inspectObj["window"]!!.jsonPrimitive.intOrNull)
            assertEquals(true, inspectObj["usageReported"]!!.jsonPrimitive.booleanOrNull)
            assertEquals(17_300, inspectObj["reportedPromptTokens"]!!.jsonPrimitive.intOrNull)
            assertEquals(17_300, inspectObj["cacheInputTokens"]!!.jsonPrimitive.intOrNull)
            assertEquals(5_000, inspectObj["cacheReadTokens"]!!.jsonPrimitive.intOrNull)
            assertEquals(300, inspectObj["cacheWriteTokens"]!!.jsonPrimitive.intOrNull)
            val calibrated = inspectObj["estimatedTokens"]!!.jsonPrimitive.intOrNull!!
            assertTrue(
                "Calibrated inspect tokens ($calibrated) must reflect last-turn 17_300 + delta, not cumulative 31_800",
                calibrated in 17_300..20_000,
            )
            // Verify cumulative totalUsage on summary is still accumulated across all 3 turns
            assertEquals(49_800, summary.usage.totalInputTokens)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun loopbackRunRouteParsesPositiveContextWindowAndFallsBackWhenOmittedOrInvalid() {
        val (store, dir) = newStore("osmat-loopback-cw-", defaultModel = "qwen-2.5-72b")
        try {
            val callIndex = AtomicInteger(0)
            val wire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome {
                    val idx = callIndex.incrementAndGet()
                    return if (idx % 2 == 1) {
                        AgentWireOutcome(
                            ok = true,
                            statusCode = 200,
                            protocol = request.protocol,
                            toolCalls = listOf(inspectCall("tc_loopback_inspect_$idx")),
                            stopReason = "tool_use",
                            usage = AgentTokenUsage(),
                        )
                    } else {
                        AgentWireOutcome(
                            ok = true,
                            statusCode = 200,
                            protocol = request.protocol,
                            text = "ok",
                            usage = AgentTokenUsage(),
                        )
                    }
                }
            }
            LoopbackControlServer(
                requestedPort = 0,
                wireClient = wire,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(dir, "ws")),
                authToken = "cw-secret",
            ).use { server ->
                val port = server.start()

                // 1. Explicit positive contextWindow (32_000) is honored
                val (s1, body1) = postLoopbackSse(
                    port,
                    "cw-secret",
                    "/v1/runs/stream",
                    """{"sessionId":"s_lb_32k","prompt":"inspect","contextWindow":32000,"disableApprovals":true}""",
                )
                assertEquals(200, s1)
                val out1 = extractSseToolOutput(body1, "tc_loopback_inspect_1")
                assertEquals(32_000, out1["window"]!!.jsonPrimitive.intOrNull)
                assertEquals(false, out1["usageReported"]!!.jsonPrimitive.booleanOrNull)

                // 2. Non-positive contextWindow (0) falls back to estimateContextWindow("qwen-2.5-72b") = 128_000
                val (s2, body2) = postLoopbackSse(
                    port,
                    "cw-secret",
                    "/v1/runs/stream",
                    """{"sessionId":"s_lb_zero","prompt":"inspect","contextWindow":0,"disableApprovals":true}""",
                )
                assertEquals(200, s2)
                val out2 = extractSseToolOutput(body2, "tc_loopback_inspect_3")
                assertEquals(128_000, out2["window"]!!.jsonPrimitive.intOrNull)

                // 3. Omitted contextWindow with Claude model falls back to 200_000
                val (s3, body3) = postLoopbackSse(
                    port,
                    "cw-secret",
                    "/v1/runs/stream",
                    """{"sessionId":"s_lb_omit","prompt":"inspect","modelId":"claude-sonnet-4-5","disableApprovals":true}""",
                )
                assertEquals(200, s3)
                val out3 = extractSseToolOutput(body3, "tc_loopback_inspect_5")
                assertEquals(200_000, out3["window"]!!.jsonPrimitive.intOrNull)
            }
        } finally {
            dir.deleteRecursively()
        }
    }
}
