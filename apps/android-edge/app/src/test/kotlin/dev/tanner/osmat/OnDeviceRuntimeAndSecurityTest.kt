package dev.tanner.osmat

import dev.tanner.osmat.keepalive.HttpOriginGuard
import dev.tanner.osmat.keepalive.KeepAliveStateLatch
import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.OnDeviceContextTools
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.keepalive.PhoneWireGeminiAndPayloads
import dev.tanner.osmat.keepalive.WebViewSecurityPolicy
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.Base64

/**
 * Canonical JVM unit suite for Android on-device runtime & security primitives:
 * [KeepAliveStateLatch], [HttpOriginGuard], [WebViewSecurityPolicy], [SecureConfigStore],
 * [PhoneDirectWireClient], and [OnDeviceAgentRunner].
 *
 * Author: Tanner
 */
class OnDeviceRuntimeAndSecurityTest {
    @Test fun mixedToolIndicesKeepArgumentsWithTheirCall() {
        val stream = """
            data: {"choices":[{"delta":{"tool_calls":[{"id":"a","function":{"name":"read","arguments":"{\"x\":"}}]}}]}
            data: {"choices":[{"delta":{"tool_calls":[{"id":"b","index":2,"function":{"name":"other","arguments":"{\"x\":"}}]}}]}
            data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"2}"}}]}}]}
            data: {"choices":[{"delta":{"tool_calls":[{"id":"c","function":{"name":"get","arguments":"{\"x\":"}}]}}]}
            data: {"choices":[{"delta":{"tool_calls":[{"id":"a","index":7,"function":{"name":"read_file"}}]}}]}
            data: {"choices":[{"delta":{"tool_calls":[{"index":7,"function":{"arguments":"1}"}}]}}]}
            data: {"choices":[{"delta":{"tool_calls":[{"id":"c","function":{"name":"_status"}}]}}]}
            data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"3}"}}]}}]}
            data: [DONE]
        """.trimIndent()
        val calls = PhoneDirectWireClient().parseSsePayloadForTest(stream).toolCalls
        assertEquals(listOf("a", "b", "c"), calls.map { it.id })
        assertEquals(listOf("read_file", "other", "get_status"), calls.map { it.name })
        assertEquals(listOf("1", "2", "3"), calls.map { it.arguments["x"]?.jsonPrimitive?.contentOrNull })
    }


    @Test
    fun keepAliveStateLatch_defersStopUntilForegroundAndRecoversStuckStartTimeout() {
        val latch = KeepAliveStateLatch()

        assertTrue("Initial start must trigger startForegroundService", latch.requestStart())
        assertEquals(
            KeepAliveStateLatch.Snapshot(isStarting = true, isRunning = false, stopRequested = false),
            latch.snapshot(),
        )

        // Rapid stop before onStartCommand calls startForeground(...) must be deferred
        assertFalse(
            "Stop while starting must be deferred to avoid ForegroundServiceDidNotStartInTimeException",
            latch.requestStop(),
        )
        assertEquals(
            KeepAliveStateLatch.Snapshot(isStarting = true, isRunning = false, stopRequested = true),
            latch.snapshot(),
        )
        assertFalse(
            "Service must immediately stopSelf() after entering foreground when stop was deferred",
            latch.onForegroundEntered(),
        )
        assertEquals(
            KeepAliveStateLatch.Snapshot(isStarting = false, isRunning = false, stopRequested = false),
            latch.snapshot(),
        )

        // Normal lifecycle: start -> foreground -> stop
        assertTrue(latch.requestStart())
        assertTrue(latch.onForegroundEntered())
        assertTrue(latch.requestStop())
        assertFalse(latch.snapshot().isRunning)

        // Stuck isStarting expires after startTimeoutMs
        var latchClock = 1_000L
        val timedLatch = KeepAliveStateLatch(startTimeoutMs = 5_000L, clockMs = { latchClock })
        assertTrue(timedLatch.requestStart())
        assertFalse(timedLatch.requestStart())
        latchClock += 6_000L
        assertFalse("Stuck isStarting must expire after timeout", timedLatch.snapshot().isStarting)
        assertTrue(timedLatch.requestStart())
    }

    @Test
    fun httpOriginGuard_stripsCookiesAndBlocksCrossSiteRequests() {
        val guard = HttpOriginGuard()

        val cleaned = guard.sanitizeHeaders(
            mapOf(
                "Host" to "127.0.0.1:4390",
                "Cookie" to "other_local_service_session=secret123",
                "cookie" to "dup=456",
                "X-Osmat-Token" to "tok_loopback",
            ),
        )
        assertFalse(cleaned.containsKey("Cookie"))
        assertFalse(cleaned.containsKey("cookie"))
        assertEquals("tok_loopback", cleaned["X-Osmat-Token"])

        assertTrue(guard.isCrossSiteMutationBlocked("POST", "cross-site"))
        assertTrue(guard.isCrossSiteMutationBlocked("POST", "same-site"))
        assertTrue(guard.isCrossSiteMutationBlocked("delete", "CROSS-SITE"))
        assertFalse(guard.isCrossSiteMutationBlocked("POST", "same-origin"))
        assertFalse(guard.isCrossSiteMutationBlocked("POST", "none"))
        assertFalse(guard.isCrossSiteMutationBlocked("GET", "cross-site"))
        assertFalse(HttpOriginGuard.isSecFetchSiteAllowed("/v1/sessions", "cross-site"))
        assertFalse(HttpOriginGuard.isSecFetchSiteAllowed("/v1/sessions", "same-site"))
        assertTrue(HttpOriginGuard.isSecFetchSiteAllowed("/v1/health", "cross-site"))
    }

    @Test
    fun webViewSecurityPolicy_enforcesReloadSubframeMimeHeadersAssetTraversalAndBridgeOrigin() {
        assertTrue(WebViewSecurityPolicy.shouldReloadOnServiceConnected(4391, 0, "file:///android_asset/web/index.html"))
        assertFalse(WebViewSecurityPolicy.shouldReloadOnServiceConnected(4391, 4391, "http://127.0.0.1:4391/index.html?osmat_token=abc"))
        assertTrue(
            WebViewSecurityPolicy.shouldBlockSubframeRequest(
                isForMainFrame = false,
                scheme = "https",
                host = "evil.example",
                port = 443,
                path = "/frame.html",
                loopbackPort = 4391,
                headers = mapOf("Sec-Fetch-Dest" to "iframe"),
            ),
        )

        val wasmMeta = WebViewSecurityPolicy.interceptedAssetMeta("assets/engine.wasm")
        assertEquals("application/wasm", wasmMeta.mimeType)
        assertEquals("nosniff", wasmMeta.headers["X-Content-Type-Options"])
        assertEquals("no-referrer", wasmMeta.headers["Referrer-Policy"])

        assertTrue(WebViewSecurityPolicy.isTrustedAssetPath("file", "/android_asset/web/index.html"))
        assertFalse(WebViewSecurityPolicy.isTrustedAssetPath("file", "/android_asset/web/../../shared_prefs/secret.xml"))
        assertFalse(WebViewSecurityPolicy.isTrustedAssetPath("file", "/android_asset/web/%2e%2e/secret.xml"))

        assertTrue(WebViewSecurityPolicy.isTrustedBridgeOrigin("http://127.0.0.1:4391/index.html", 4391))
        assertFalse(WebViewSecurityPolicy.isTrustedBridgeOrigin("https://evil.example/index.html", 4391))
        assertFalse(WebViewSecurityPolicy.isTrustedBridgeOrigin("http://127.0.0.1:9999/index.html", 4391))
    }

    @Test
    fun secureConfigStore_usesProviderGcmIvMigratesLegacyAndPreservesOrWipesApiKeyOnOriginChange() {
        val tempRoot = Files.createTempDirectory("osmat-config-security-").toFile()
        try {
            val key = SecureConfigStore.generateJvmTestKey()

            // 1. AES-GCM provider IV format (12-byte IV, v1:iv:ct) and round-trip decrypt
            val sealed = SecureConfigStore.encryptValue("secret-payload-v244", key, "dev.tanner.osmat:test")
            val parts = sealed.split(':')
            assertEquals(3, parts.size)
            assertEquals("v1", parts[0])
            assertEquals(12, Base64.getUrlDecoder().decode(parts[1]).size)
            assertEquals("secret-payload-v244", SecureConfigStore.decryptValue(sealed, key, "dev.tanner.osmat:test"))

            val backing = LinkedHashMap<String, String>()
            val storeDir = File(tempRoot, "store")
            val store = SecureConfigStore(secretKey = key, backingMap = backing, storageDir = storeDir)

            // 2. Legacy unconfigured residue cleaned once on first read
            store.putSecret("gateway_api_base_url", "http://127.0.0.1:3425")
            store.putSecret("gateway_default_model", "anthropic/claude-sonnet-4-5")
            val migrated = store.getGatewayConfig()
            assertEquals("", migrated.apiBaseUrl)
            assertEquals("", migrated.apiKey)
            assertNull(store.getSecret("gateway_api_base_url"))
            assertNull(store.getSecret("gateway_default_model"))

            // 3. Explicit localhost config persists on reload without wiping
            store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:3425", apiKey = "")
            val reloaded = SecureConfigStore(secretKey = key, backingMap = backing, storageDir = storeDir).getGatewayConfig()
            assertEquals("http://127.0.0.1:3425", reloaded.apiBaseUrl)
            assertEquals("", reloaded.apiKey)

            // 4. Blank apiKey preserves existing secret on same origin; origin change wipes it; explicit clear wipes it
            store.saveGatewayConfig(apiKey = "sk-android-keep-778899")
            store.saveGatewayConfig(defaultModel = "anthropic/claude-opus-4-6", apiKey = "")
            val preserved = store.getGatewayConfig()
            assertEquals("sk-android-keep-778899", preserved.apiKey)
            assertEquals("anthropic/claude-opus-4-6", preserved.defaultModel)

            store.saveGatewayConfig(apiBaseUrl = "https://other-gateway.example.com")
            assertEquals("", store.getGatewayConfig().apiKey)

            store.saveGatewayConfig(apiKey = "sk-temp-clear")
            store.saveGatewayConfig(clearApiKey = true)
            assertEquals("", store.getGatewayConfig().apiKey)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun phoneDirectWireClient_blocksPublicCleartextHttpIgnoresJsonNullAndFlagsBrokenToolJson() {
        val client = PhoneDirectWireClient()

        // 1. Cleartext HTTP to public host blocked
        val blockedPublic = client.streamTurn(
            PhoneDirectWireClient.WireTurnRequest(
                baseUrl = "http://api.public-llm.example/v1",
                apiKey = "sk-1",
                modelId = "gpt-5",
                prompt = "hi",
            ),
        )
        assertFalse(blockedPublic.ok)
        assertEquals(400, blockedPublic.statusCode)

        // 2. JSON null deltas never turn into literal "null"
        val ssePayload = """
            data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"role":"assistant","content":null,"reasoning_content":null}}]}

            data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"reasoning_content":"step-1","content":null}}]}

            data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"content":"Hello ","reasoning_content":null}}]}

            data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"content":"Tanner","tool_calls":[{"index":0,"id":"call_abc123","type":"function","function":{"name":"exec_shell","arguments":"{\"command\":"}}]}}]}

            data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"content":null,"tool_calls":[{"index":0,"id":null,"function":{"name":null,"arguments":"\"pwd\"}"}}]}}]}

            data: [DONE]
        """.trimIndent()
        val deltas = StringBuilder()
        val outcome = client.parseSsePayloadForTest(
            rawSseText = ssePayload,
            protocol = PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS,
            onTextDelta = { deltas.append(it) },
        )
        assertTrue(outcome.ok)
        assertEquals("step-1", outcome.thinking)
        assertEquals("Hello Tanner", outcome.text)
        assertEquals("Hello Tanner", deltas.toString())
        assertFalse(outcome.text.contains("null"))
        assertEquals(1, outcome.toolCalls.size)
        assertEquals("call_abc123", outcome.toolCalls[0].id)
        assertEquals("exec_shell", outcome.toolCalls[0].name)
        assertEquals("pwd", outcome.toolCalls[0].arguments["command"]?.jsonPrimitive?.contentOrNull)

        // 3. Broken tool-call arguments surface parseError
        val brokenSse = """
            data: {"id":"1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c_bad","type":"function","function":{"name":"exec_shell","arguments":"{broken_json"}}]}}]}

            data: [DONE]
        """.trimIndent()
        assertNotNull(client.parseSsePayloadForTest(brokenSse).toolCalls.single().parseError)
    }

    @Test
    fun onDeviceAgentRunner_guardsCredentialOriginRefusesBrokenToolJsonAndEmitsStepLimitSummary() = runTest {
        val tempRoot = Files.createTempDirectory("osmat-agent-runner-sec-").toFile()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))

            // 1. Credential origin guard: stored apiKey must NOT leak to a different apiBaseUrl override
            store.saveGatewayConfig(apiBaseUrl = "https://magpie.example.com", apiKey = "sk-prod-secret-9999")
            var capturedApiKey: String? = "UNSET"
            val spyWire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome {
                    capturedApiKey = request.apiKey
                    return AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "ok")
                }
            }
            val spyRunner = OnDeviceAgentRunner(
                context = null,
                wireClient = spyWire,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws1")),
                shizukuExecutor = null,
                nowPlayingController = null,
            )
            spyRunner.runStreaming(
                OnDeviceAgentRunner.AgentRunParams(
                    runId = "r1",
                    sessionId = "s1",
                    prompt = "hello",
                    apiBaseUrl = "http://127.0.0.1:18080",
                ),
            ) { _, _ -> }
            assertEquals("", capturedApiKey)

            // 2. Broken tool JSON refused with INVALID_TOOL_ARGUMENTS_JSON & step-limit emits non-empty summary
            store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:4391")
            var shellExecutedOnBadJson = false
            val badToolWire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome = AgentWireOutcome(
                    ok = true,
                    statusCode = 200,
                    protocol = request.protocol,
                    text = "",
                    toolCalls = listOf(
                        AgentToolCall(
                            id = "c1",
                            name = "exec_shell",
                            argumentsJson = "{bad",
                            arguments = Json.parseToJsonElement("""{"parseError":"bad"}""").jsonObject,
                            parseError = "Unexpected token",
                        ),
                    ),
                )
            }
            val runner = OnDeviceAgentRunner(
                context = null,
                wireClient = badToolWire,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws2")),
                shizukuExecutor = null,
                nowPlayingController = null,
            )
            val events = ArrayList<Pair<String, String>>()
            val summary = runner.runStreaming(
                OnDeviceAgentRunner.AgentRunParams(runId = "r_limit", sessionId = "s_limit", prompt = "loop", maxTurns = 1),
            ) { ev, data ->
                if (ev == "tool_end" && data.contains("\"ok\":true")) shellExecutedOnBadJson = true
                events.add(ev to data)
            }
            assertFalse(shellExecutedOnBadJson)
            assertTrue(events.any { it.first == "tool_end" && it.second.contains("INVALID_TOOL_ARGUMENTS_JSON") })
            assertTrue("Step-limit finalText must be non-empty", summary.finalText.isNotBlank())
            val savedAssistant = store.getSession("s_limit")?.messages?.lastOrNull { it.role == "assistant" }?.content.orEmpty()
            assertTrue("Saved session assistant message must not be empty", savedAssistant.isNotBlank())
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun onDeviceContextTools_recallSkipsMemoryManageEntriesWhileReturningNormalMatches() {
        val canary = "OSMAT_ANDROID_PRIVATE_MEMORY_CANARY_7741"
        val ctxTools = OnDeviceContextTools(emptyList(), minimal = true, keepRecentTurns = 2)
        val history = listOf(
            SecureConfigStore.StoredSessionMessage(role = "user", content = "Check $canary in logs", entryId = "e1"),
            SecureConfigStore.StoredSessionMessage(role = "assistant", content = "Found $canary in build log", entryId = "e2"),
            SecureConfigStore.StoredSessionMessage(role = "tool", content = """{"ok":true,"content":"$canary"}""", entryId = "e3", toolName = "read_file"),
            SecureConfigStore.StoredSessionMessage(role = "tool", content = """{"ok":true,"target":"memory","content":"$canary"}""", entryId = "e4", toolName = "memory_manage"),
            SecureConfigStore.StoredSessionMessage(role = "tool_result", content = """{"ok":true,"target":"user","content":"$canary"}""", entryId = "e5", toolName = "extra__memory_manage"),
            SecureConfigStore.StoredSessionMessage(role = "tool", content = """{"ok":true,"target":"memory","content":"$canary"}""", entryId = "e6", toolName = "memory_manage__read"),
            SecureConfigStore.StoredSessionMessage(role = "tool", content = """[{"id":"e1","text":"$canary"}]""", entryId = "e7", toolName = "context_checkpoint"),
        )
        val call = PhoneDirectWireClient.AgentToolCall(
            id = "call_recall_1",
            name = "context_checkpoint",
            argumentsJson = """{"action":"recall","query":"$canary"}""",
            arguments = buildJsonObject {
                put("action", "recall")
                put("query", canary)
            },
        )
        val (status, ok, outputJson) = ctxTools.execute(
            call = call,
            estimatedTokens = 100,
            contextWindow = 32_000,
            usage = PhoneDirectWireClient.AgentTokenUsage(),
        ) { history }

        assertEquals("completed", status)
        assertTrue(ok)
        val hits = Json.parseToJsonElement(outputJson).jsonArray
        assertEquals(listOf("e3", "e2", "e1"), hits.map { it.jsonObject["id"]?.jsonPrimitive?.contentOrNull })
    }

    @Test
    fun onDeviceContextTools_toolSearchSupportsTokenizedQueriesSelectAndWildcard() {
        val catalog = OnDeviceAgentHelpers.buildToolSpecs()
        fun runSearch(ctxTools: OnDeviceContextTools, query: String): List<String> {
            val call = PhoneDirectWireClient.AgentToolCall(
                id = "call_search_$query",
                name = "tool_search",
                argumentsJson = buildJsonObject { put("query", query) }.toString(),
                arguments = buildJsonObject { put("query", query) },
            )
            val (status, ok, outputJson) = ctxTools.execute(
                call = call,
                estimatedTokens = 100,
                contextWindow = 32_000,
                usage = PhoneDirectWireClient.AgentTokenUsage(),
            ) { emptyList() }
            assertEquals("completed", status)
            assertTrue(ok)
            return Json.parseToJsonElement(outputJson)
                .jsonObject["activated"]!!
                .jsonArray
                .mapNotNull { it.jsonPrimitive.contentOrNull }
        }

        val expectedHits = listOf(
            "termux git" to listOf("termux_exec"),
            "web search" to listOf("web_search"),
            "web fetch" to listOf("web_fetch"),
            "read notifications" to listOf("android_notifications_read"),
            "media play" to listOf("android_media_control"),
            "select:termux_exec,web_search" to listOf("termux_exec", "web_search"),
        )
        for ((query, expectedTools) in expectedHits) {
            val ctxTools = OnDeviceContextTools(catalog, minimal = true, keepRecentTurns = 2)
            val activated = runSearch(ctxTools, query)
            for (toolName in expectedTools) {
                assertTrue("Query '$query' should activate '$toolName', got $activated", toolName in activated)
                assertTrue("Tool '$toolName' should be added to active set", ctxTools.active.any { it.name == toolName })
            }
        }

        val selectCtx = OnDeviceContextTools(catalog, minimal = true, keepRecentTurns = 2)
        val selectNormalized = runSearch(selectCtx, "SELECT: Termux_Exec , , web_search , ")
        assertEquals(listOf("web_search", "termux_exec"), selectNormalized)
        // Re-selecting an already active tool must not duplicate entries in active
        val activeCountBefore = selectCtx.active.size
        runSearch(selectCtx, "select:termux_exec")
        assertEquals(activeCountBefore, selectCtx.active.size)

        val edgeCtx = OnDeviceContextTools(catalog, minimal = true, keepRecentTurns = 2)
        assertTrue(runSearch(edgeCtx, "select:").isEmpty())
        assertTrue(runSearch(edgeCtx, "select: , , ").isEmpty())
        assertTrue(runSearch(edgeCtx, "___").isEmpty())
        assertTrue(runSearch(edgeCtx, "---").isEmpty())
        assertTrue(runSearch(edgeCtx, "nonexistent_capability_xyz").isEmpty())

        val wildcardCtx = OnDeviceContextTools(catalog, minimal = true, keepRecentTurns = 2)
        val allActivated = runSearch(wildcardCtx, "*")
        assertEquals(catalog.map { it.name }, allActivated)
        assertEquals(catalog.size, wildcardCtx.active.size)
    }

    @Test
    fun onDeviceAgentRunner_redactsMemoryManageSseAndPersistenceWhilePreservingModelToolResult() = runTest {
        val tempRoot = Files.createTempDirectory("osmat-agent-runner-mem-redact-").toFile()
        try {
            val memoryCanary = "OSMAT_ANDROID_MEMORY_SECRET_9912"
            val userCanary = "OSMAT_ANDROID_USER_SECRET_8823"
            val storeKey = SecureConfigStore.generateJvmTestKey()
            val storeDir = File(tempRoot, "store")
            val store = SecureConfigStore(storeKey, storageDir = storeDir)
            store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:4391")
            store.manageMemory("memory", "write", "Private note: $memoryCanary")

            var turnIndex = 0
            val capturedModelToolResults = ArrayList<String>()
            val wire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome {
                    turnIndex += 1
                    request.messages.filterIsInstance<AgentMessage.ToolResult>().forEach {
                        capturedModelToolResults.add(it.content)
                    }
                    return when (turnIndex) {
                        1 -> AgentWireOutcome(
                            ok = true,
                            statusCode = 200,
                            protocol = request.protocol,
                            text = "",
                            toolCalls = listOf(
                                AgentToolCall(
                                    id = "call_mem_read",
                                    name = "memory_manage",
                                    argumentsJson = """{"target":"memory","operation":"read"}""",
                                    arguments = buildJsonObject {
                                        put("target", "memory")
                                        put("operation", "read")
                                    },
                                ),
                                AgentToolCall(
                                    id = "call_user_write",
                                    name = "memory_manage",
                                    argumentsJson = """{"target":"user","operation":"write","content":"$userCanary"}""",
                                    arguments = buildJsonObject {
                                        put("target", "user")
                                        put("operation", "write")
                                        put("content", userCanary)
                                    },
                                ),
                            ),
                        )
                        else -> AgentWireOutcome(
                            ok = true,
                            statusCode = 200,
                            protocol = request.protocol,
                            text = "Done",
                        )
                    }
                }
            }

            val runner = OnDeviceAgentRunner(
                context = null,
                wireClient = wire,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                shizukuExecutor = null,
                nowPlayingController = null,
            )
            val sseEvents = ArrayList<Pair<String, String>>()
            val summary = runner.runStreaming(
                OnDeviceAgentRunner.AgentRunParams(runId = "r_mem", sessionId = "s_mem", prompt = "Read and update memory"),
            ) { ev, data ->
                sseEvents.add(ev to data)
            }

            assertTrue(summary.ok)
            // 1. Model receives unredacted memory body inside in-memory conversation on turn 2
            assertTrue(
                "Model conversation must still receive unredacted MEMORY.md body",
                capturedModelToolResults.any { it.contains(memoryCanary) },
            )

            // 2. SSE tool_start and tool_end events must emit RedactedMemoryEnvelope and never leak canaries
            val toolStarts = sseEvents.filter { it.first == "tool_start" }.map { Json.parseToJsonElement(it.second).jsonObject }
            val toolEnds = sseEvents.filter { it.first == "tool_end" }.map { Json.parseToJsonElement(it.second).jsonObject }
            assertEquals(2, toolStarts.size)
            assertEquals(2, toolEnds.size)

            for ((evName, rawJson) in sseEvents) {
                assertFalse("SSE $evName leaked MEMORY.md canary", rawJson.contains(memoryCanary))
                assertFalse("SSE $evName leaked USER.md canary", rawJson.contains(userCanary))
            }

            val startEnvelopes = toolStarts.map { it["input"]!!.jsonObject }
            assertEquals(listOf("MEMORY.md", "USER.md"), startEnvelopes.map { it["name"]?.jsonPrimitive?.contentOrNull })
            startEnvelopes.forEach { env ->
                assertEquals(true, env["redacted"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("GET /v1/memory", env["view"]?.jsonPrimitive?.contentOrNull)
                assertTrue(env["summary"]?.jsonPrimitive?.contentOrNull.orEmpty().isNotBlank())
            }

            toolEnds.forEachIndexed { idx, ev ->
                val outEnv = Json.parseToJsonElement(ev["output"]!!.jsonPrimitive.content).jsonObject
                val previewEnv = Json.parseToJsonElement(ev["outputPreview"]!!.jsonPrimitive.content).jsonObject
                val expectedName = if (idx == 0) "MEMORY.md" else "USER.md"
                assertEquals(true, outEnv["redacted"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(expectedName, outEnv["name"]?.jsonPrimitive?.contentOrNull)
                assertEquals("GET /v1/memory", outEnv["view"]?.jsonPrimitive?.contentOrNull)
                assertEquals(outEnv, previewEnv)
            }

            // 3. Reload session from disk and verify persisted assistant toolCalls.argumentsJson, tool outputs,
            //    projected session JSON, and markdown export all contain redacted envelopes and zero canaries.
            val reloadedStore = SecureConfigStore(storeKey, storageDir = storeDir)
            val reloadedSession = reloadedStore.getSession("s_mem")
            assertNotNull("Persisted session must reload from disk", reloadedSession)

            val persistedAssistantCalls = reloadedSession!!.messages
                .filter { it.role == "assistant" }
                .flatMap { it.toolCalls }
            assertEquals(2, persistedAssistantCalls.size)
            assertEquals(listOf("memory_manage", "memory_manage"), persistedAssistantCalls.map { it.name })
            persistedAssistantCalls.forEachIndexed { idx, tc ->
                assertFalse("Persisted StoredToolCall.argumentsJson leaked MEMORY.md canary", tc.argumentsJson.contains(memoryCanary))
                assertFalse("Persisted StoredToolCall.argumentsJson leaked USER.md canary", tc.argumentsJson.contains(userCanary))
                val argEnv = Json.parseToJsonElement(tc.argumentsJson).jsonObject
                val expectedName = if (idx == 0) "MEMORY.md" else "USER.md"
                assertEquals(true, argEnv["redacted"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(expectedName, argEnv["name"]?.jsonPrimitive?.contentOrNull)
                assertEquals("GET /v1/memory", argEnv["view"]?.jsonPrimitive?.contentOrNull)
                assertTrue(argEnv["summary"]?.jsonPrimitive?.contentOrNull.orEmpty().isNotBlank())
            }

            val persistedTools = reloadedSession.messages.filter { it.role == "tool" }
            assertEquals(2, persistedTools.size)
            persistedTools.forEach { msg ->
                assertFalse("Persisted tool output leaked MEMORY.md canary", msg.content.contains(memoryCanary))
                assertFalse("Persisted tool output leaked USER.md canary", msg.content.contains(userCanary))
                val persistedEnv = Json.parseToJsonElement(msg.content).jsonObject
                assertEquals(true, persistedEnv["redacted"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("GET /v1/memory", persistedEnv["view"]?.jsonPrimitive?.contentOrNull)
            }

            val projectedJson = reloadedSession.toJson(includeEntries = true).toString()
            assertFalse("Reloaded session JSON leaked MEMORY.md canary", projectedJson.contains(memoryCanary))
            assertFalse("Reloaded session JSON leaked USER.md canary", projectedJson.contains(userCanary))
            val exportedMd = reloadedStore.exportSessionMarkdown("s_mem")?.second.orEmpty()
            assertFalse("Exported session markdown leaked MEMORY.md canary", exportedMd.contains(memoryCanary))
            assertFalse("Exported session markdown leaked USER.md canary", exportedMd.contains(userCanary))

            // 4. Actual USER.md memory write must still have succeeded on disk
            val userMemJson = reloadedStore.manageMemory("user", "read", "").toString()
            assertTrue("memory_manage write must persist to USER.md", userMemJson.contains(userCanary))
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun compactConversation_trailingLiveSteerCompactsThresholdAndOverflowWithAndWithoutPriorCheckpoint() {
        fun buildToolBatches(withPriorCheckpoint: Boolean): Pair<MutableList<PhoneDirectWireClient.AgentMessage>, List<SecureConfigStore.StoredSessionMessage>> {
            val stored = ArrayList<SecureConfigStore.StoredSessionMessage>()
            if (withPriorCheckpoint) {
                stored.add(SecureConfigStore.StoredSessionMessage("compaction", "Prior checkpoint summary", keepRecentTurns = 1))
            } else {
                stored.add(SecureConfigStore.StoredSessionMessage("user", "Investigate build failure"))
            }
            for (i in 1..12) {
                stored.add(
                    SecureConfigStore.StoredSessionMessage(
                        role = "assistant",
                        content = "",
                        toolCalls = listOf(
                            SecureConfigStore.StoredToolCall(
                                id = "call_$i",
                                name = "exec_shell",
                                argumentsJson = """{"command":"step $i"}""",
                                thoughtSignature = "sig-$i",
                            ),
                        ),
                    ),
                )
                stored.add(
                    SecureConfigStore.StoredSessionMessage(
                        role = "tool",
                        content = "batch-$i output: " + "x".repeat(80),
                        toolCallId = "call_$i",
                        toolName = "exec_shell",
                    ),
                )
            }
            stored.add(SecureConfigStore.StoredSessionMessage("user", "Please focus on the latest error"))
            val live = OnDeviceAgentHelpers.rehydrateConversation(stored).messages.toMutableList()
            return live to stored
        }

        // 1. Threshold compaction (preserveRecentTurns = 2, onlyIfSmaller = true) without & with prior checkpoint
        for (withPrior in listOf(false, true)) {
            val (live, stored) = buildToolBatches(withPriorCheckpoint = withPrior)
            assertEquals(26, live.size)
            val outcome = OnDeviceAgentHelpers.compactConversation(
                systemPrompt = "sys",
                messages = live,
                preserveRecentTurns = 2,
                aggressive = true,
                focus = "Earlier context",
                onlyIfSmaller = true,
            )
            assertTrue("Threshold compaction with trailing steer must compact (withPrior=$withPrior)", outcome.compacted)
            assertTrue(outcome.tokensAfter < outcome.tokensBefore)
            assertTrue(outcome.summary.isNotBlank())
            // Checkpoint + 2 recent (Assistant + ToolResult) batches + trailing steer User = 6 messages
            assertEquals(6, live.size)
            val cp = live.first() as PhoneDirectWireClient.AgentMessage.User
            assertEquals(outcome.summary, cp.checkpointSummary)
            if (withPrior) assertTrue(cp.content.contains("Prior checkpoint summary"))
            assertEquals("call_11", (live[1] as PhoneDirectWireClient.AgentMessage.Assistant).toolCalls.single().id)
            assertEquals("call_11", (live[2] as PhoneDirectWireClient.AgentMessage.ToolResult).toolCallId)
            assertEquals("call_12", (live[3] as PhoneDirectWireClient.AgentMessage.Assistant).toolCalls.single().id)
            assertEquals("call_12", (live[4] as PhoneDirectWireClient.AgentMessage.ToolResult).toolCallId)
            assertEquals("Please focus on the latest error", (live[5] as PhoneDirectWireClient.AgentMessage.User).content)

            val marker = SecureConfigStore.StoredSessionMessage("compaction", outcome.summary, keepRecentTurns = 2)
            val replayed = OnDeviceAgentHelpers.rehydrateConversation(stored + marker).messages
            assertEquals(live, replayed)
        }

        // 2. HTTP 413 overflow recovery (preserveRecentTurns = 1, onlyIfSmaller = true) without & with prior checkpoint
        lateinit var overflowCompactedMessages: List<PhoneDirectWireClient.AgentMessage>
        for (withPrior in listOf(false, true)) {
            val (live, stored) = buildToolBatches(withPriorCheckpoint = withPrior)
            assertEquals(26, live.size)
            val outcome = OnDeviceAgentHelpers.compactConversation(
                systemPrompt = "sys",
                messages = live,
                preserveRecentTurns = 1,
                aggressive = true,
                focus = "Context limit",
                onlyIfSmaller = true,
            )
            assertTrue("Overflow compaction with trailing steer must compact (withPrior=$withPrior)", outcome.compacted)
            assertTrue("Tokens should drop well below 200 (was ${outcome.tokensBefore} -> ${outcome.tokensAfter})", outcome.tokensAfter < 200)
            assertTrue(outcome.tokensAfter < outcome.tokensBefore)
            assertEquals(4, live.size)
            val cp = live[0] as PhoneDirectWireClient.AgentMessage.User
            assertEquals(outcome.summary, cp.checkpointSummary)
            if (withPrior) assertTrue(cp.content.contains("Prior checkpoint summary"))
            assertEquals("call_12", (live[1] as PhoneDirectWireClient.AgentMessage.Assistant).toolCalls.single().id)
            assertEquals("call_12", (live[2] as PhoneDirectWireClient.AgentMessage.ToolResult).toolCallId)
            assertEquals("Please focus on the latest error", (live[3] as PhoneDirectWireClient.AgentMessage.User).content)

            val marker = SecureConfigStore.StoredSessionMessage("compaction", outcome.summary, keepRecentTurns = 1)
            val replayed = OnDeviceAgentHelpers.rehydrateConversation(stored + marker).messages
            assertEquals(live, replayed)
            if (!withPrior) overflowCompactedMessages = live.toList()
        }

        // 3. Wire payload validity across OpenAI (CHAT_COMPLETIONS & RESPONSES), Anthropic (MESSAGES), and Gemini
        val baseReq = PhoneDirectWireClient.AgentWireRequest(
            baseUrl = "https://example.test/v1",
            apiKey = "sk-test",
            modelId = "gpt-5.4",
            systemPrompt = "sys",
            messages = overflowCompactedMessages,
            tools = emptyList(),
            sessionId = "s-steer-overflow",
        )
        fun payloadFor(protocol: PhoneDirectWireClient.WireProtocol) =
            Json.parseToJsonElement(PhoneWireGeminiAndPayloads.buildPayload(baseReq.copy(protocol = protocol))).jsonObject

        val chatMsgs = payloadFor(PhoneDirectWireClient.WireProtocol.CHAT_COMPLETIONS)["messages"]!!.jsonArray
        assertEquals(listOf("system", "user", "assistant", "tool", "user"), chatMsgs.map { it.jsonObject["role"]!!.jsonPrimitive.content })
        assertEquals("call_12", chatMsgs[3].jsonObject["tool_call_id"]!!.jsonPrimitive.content)
        assertEquals("Please focus on the latest error", chatMsgs[4].jsonObject["content"]!!.jsonPrimitive.content)

        val respInput = payloadFor(PhoneDirectWireClient.WireProtocol.RESPONSES)["input"]!!.jsonArray
        assertEquals("user", respInput[0].jsonObject["role"]!!.jsonPrimitive.content)
        assertEquals("function_call", respInput[1].jsonObject["type"]!!.jsonPrimitive.content)
        assertEquals("call_12", respInput[1].jsonObject["call_id"]!!.jsonPrimitive.content)
        assertEquals("function_call_output", respInput[2].jsonObject["type"]!!.jsonPrimitive.content)
        assertEquals("call_12", respInput[2].jsonObject["call_id"]!!.jsonPrimitive.content)
        assertEquals("user", respInput[3].jsonObject["role"]!!.jsonPrimitive.content)
        assertEquals("Please focus on the latest error", respInput[3].jsonObject["content"]!!.jsonPrimitive.content)

        val claudeMsgs = payloadFor(PhoneDirectWireClient.WireProtocol.MESSAGES)["messages"]!!.jsonArray
        assertEquals(listOf("user", "assistant", "user"), claudeMsgs.map { it.jsonObject["role"]!!.jsonPrimitive.content })
        val claudeAssistantBlocks = claudeMsgs[1].jsonObject["content"]!!.jsonArray
        assertEquals("tool_use", claudeAssistantBlocks.single().jsonObject["type"]!!.jsonPrimitive.content)
        val claudeTailBlocks = claudeMsgs[2].jsonObject["content"]!!.jsonArray
        assertEquals("tool_result", claudeTailBlocks[0].jsonObject["type"]!!.jsonPrimitive.content)
        assertEquals("text", claudeTailBlocks[1].jsonObject["type"]!!.jsonPrimitive.content)
        assertEquals("Please focus on the latest error", claudeTailBlocks[1].jsonObject["text"]!!.jsonPrimitive.content)

        val geminiContents = payloadFor(PhoneDirectWireClient.WireProtocol.GEMINI)["contents"]!!.jsonArray
        assertEquals(listOf("user", "model", "user", "user"), geminiContents.map { it.jsonObject["role"]!!.jsonPrimitive.content })
        val geminiCall = geminiContents[1].jsonObject["parts"]!!.jsonArray.single().jsonObject
        assertEquals("sig-12", geminiCall["thoughtSignature"]!!.jsonPrimitive.content)
        val geminiResp = geminiContents[2].jsonObject["parts"]!!.jsonArray.single().jsonObject["functionResponse"]!!.jsonObject
        assertEquals("call_12", geminiResp["id"]!!.jsonPrimitive.content)
        assertEquals("Please focus on the latest error", geminiContents[3].jsonObject["parts"]!!.jsonArray.single().jsonObject["text"]!!.jsonPrimitive.content)
    }
}
