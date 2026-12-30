package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
import dev.tanner.osmat.keepalive.AndroidRunRegistry
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.OnDeviceToolPersistenceSupport
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.PcSessionContextSupport.AgentHubAccountScope
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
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
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.URI
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

/**
 * Regression tests for pre-execution AgentHub account fencing in [OnDeviceAgentRunner]
 * and pending remote PC approval rejection during [LoopbackV2Routes] account quiesce
 * (`PUT /v1/config`, `POST /v1/agenthub/login`, `POST /v1/agenthub/logout`).
 *
 * Author: Tanner
 */
class AndroidPcControlApprovalAccountSwitchTest {

    private val json = Json { ignoreUnknownKeys = true }

    private val acctA = AgentHubAccountScope.fromConfig(
        SecureConfigStore.AgentHubGatewayConfig(baseUrl = "https://hub.example.com", token = "tok-acct-a"),
    )
    private val acctB = AgentHubAccountScope.fromConfig(
        SecureConfigStore.AgentHubGatewayConfig(baseUrl = "https://hub.example.com", token = "tok-acct-b"),
    )
    private val unconfigured = AgentHubAccountScope.fromConfig(SecureConfigStore.AgentHubGatewayConfig())

    @Test
    fun `checkRemotePcAccountFence fails closed on null, unconfigured, or mismatched accounts and ignores local tools`() {
        assertNull(OnDeviceToolPersistenceSupport.checkRemotePcAccountFence("pc_control", acctA, acctA))
        assertNull(OnDeviceToolPersistenceSupport.checkRemotePcAccountFence("pc_list_devices", acctA, acctA))
        assertNull(OnDeviceToolPersistenceSupport.checkRemotePcAccountFence("exec_shell", acctA, acctB))
        assertNull(OnDeviceToolPersistenceSupport.checkRemotePcAccountFence("read_file", null, null))

        val cases = listOf(
            "pc_control" to (acctA to acctB),
            "pc_control" to (acctA to unconfigured),
            "pc_control" to (acctA to null),
            "pc_control" to (unconfigured to unconfigured),
            "pc_list_devices" to (acctA to acctB),
        )
        for ((tool, pair) in cases) {
            val blocked = OnDeviceToolPersistenceSupport.checkRemotePcAccountFence(tool, pair.first, pair.second)
            assertNotNull("Expected fence to block $tool for ${pair.first} -> ${pair.second}", blocked)
            assertEquals("blocked", blocked!!.first)
            assertFalse(blocked.second)
            val obj = json.parseToJsonElement(blocked.third).jsonObject
            assertEquals(false, obj["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("CROSS_ACCOUNT_BLOCKED", obj["code"]?.jsonPrimitive?.contentOrNull)
        }
    }

    @Test
    fun `stale approval race after awaitApproval blocks pc_control before allowInSession persistence and executePcTool`() = runBlocking {
        verifyStaleApprovalRace(switchToAccountB = true)
        verifyStaleApprovalRace(switchToAccountB = false)
    }

    private suspend fun verifyStaleApprovalRace(switchToAccountB: Boolean) {
        val tempRoot = Files.createTempDirectory("osmat-pc-fence-race-").toFile()
        val pool = Executors.newCachedThreadPool()
        val modelServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val hubServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            val modelTurn = AtomicInteger(0)
            val hubHits = AtomicInteger(0)
            modelServer.executor = pool
            modelServer.createContext("/v1/chat/completions") { ex ->
                ex.requestBody.readBytes()
                val turnIdx = modelTurn.incrementAndGet()
                val sse = if (turnIdx == 1) {
                    buildString {
                        append("""data: {"choices":[{"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_pc_race","type":"function","function":{"name":"pc_control","arguments":"{\"action\":\"list_devices\"}"}}]}}]}""")
                        append("\n\n")
                        append("""data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}""")
                        append("\n\n")
                        append("data: [DONE]\n\n")
                    }
                } else {
                    buildString {
                        append("""data: {"choices":[{"delta":{"role":"assistant","content":"Blocked safely."}}]}""")
                        append("\n\n")
                        append("""data: {"choices":[{"delta":{},"finish_reason":"stop"}]}""")
                        append("\n\n")
                        append("data: [DONE]\n\n")
                    }
                }
                val bytes = sse.toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "text/event-stream")
                ex.sendResponseHeaders(200, bytes.size.toLong())
                ex.responseBody.use { it.write(bytes) }
            }
            modelServer.start()

            hubServer.executor = pool
            hubServer.createContext("/") { ex ->
                hubHits.incrementAndGet()
                val body = """{"ok":true,"secret":"SHOULD_NEVER_EXECUTE"}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            hubServer.start()

            val hubUrl = "http://127.0.0.1:${hubServer.address.port}"
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            store.saveAgentHubConfig(baseUrl = hubUrl, token = "tok-acct-a")
            val hubClient = AgentHubGatewayClient(store, json)
            val shell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws").apply { mkdirs() })
            val bridge = AndroidCrossDeviceBridge(
                context = null,
                configStore = store,
                agentHubClient = hubClient,
                posixShell = shell,
                shizukuExecutor = null,
                nowPlayingController = null,
                json = json,
            )
            val runner = OnDeviceAgentRunner(
                context = null,
                wireClient = PhoneDirectWireClient(),
                configStore = store,
                posixShell = shell,
                shizukuExecutor = null,
                nowPlayingController = null,
                crossDeviceBridge = bridge,
            )

            val sessionId = "sess-pc-fence-${if (switchToAccountB) "switch" else "logout"}"
            val events = CopyOnWriteArrayList<Pair<String, String>>()
            val approvalInvoked = AtomicInteger(0)
            val summary = runner.runStreaming(
                params = OnDeviceAgentRunner.AgentRunParams(
                    runId = "run-pc-fence",
                    sessionId = sessionId,
                    prompt = "Inspect my remote PC",
                    apiBaseUrl = "http://127.0.0.1:${modelServer.address.port}",
                    apiKey = "test-key",
                    wireProtocol = "chat_completions",
                    modelId = "gpt-4o",
                    permissionPolicy = "strict",
                    enableApprovals = true,
                ),
                runControl = OnDeviceAgentRunner.AgentRunControl(
                    awaitApproval = { _, _, toolName, _, _, _, _ ->
                        approvalInvoked.incrementAndGet()
                        assertEquals("pc_control", toolName)
                        if (switchToAccountB) {
                            store.saveAgentHubConfig(baseUrl = hubUrl, token = "tok-acct-b")
                        } else {
                            store.saveAgentHubConfig(clearAuth = true)
                        }
                        // Simulate stale Approve + allowInSession arriving concurrently with account switch
                        AndroidRunRegistry.ApprovalDecision(approved = true, allowInSession = true)
                    },
                ),
                onSseEvent = { ev, data -> events.add(ev to data) },
            )

            assertTrue("Expected run to succeed, got error: ${summary.errorMessage}", summary.ok)
            assertEquals("Expected awaitApproval to be invoked for pc_control", 1, approvalInvoked.get())
            assertEquals("crossDeviceBridge must never call upstream AgentHub after account switch/logout", 0, hubHits.get())
            val savedSession = store.getSession(sessionId)
            assertFalse(
                "pc_control must not be persisted to session allowedTools on cross-account approval race",
                savedSession?.allowedTools.orEmpty().contains("pc_control"),
            )
            val toolEnd = events.first { it.first == "tool_end" }.second
            val toolEndObj = json.parseToJsonElement(toolEnd).jsonObject
            assertEquals("blocked", toolEndObj["status"]?.jsonPrimitive?.contentOrNull)
            assertEquals(false, toolEndObj["ok"]?.jsonPrimitive?.booleanOrNull)
        } finally {
            modelServer.stop(0)
            hubServer.stop(0)
            pool.shutdownNow()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun `PUT config, POST login, and POST logout reject pending pc_control approvals and preserve local tool approvals`() = runBlocking {
        verifyQuiesceEndpoint(trigger = "config")
        verifyQuiesceEndpoint(trigger = "login")
        verifyQuiesceEndpoint(trigger = "logout")
    }

    private suspend fun verifyQuiesceEndpoint(trigger: String) {
        val tempRoot = Files.createTempDirectory("osmat-quiesce-$trigger-").toFile()
        val pool = Executors.newCachedThreadPool()
        val hubServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val dismissed = CopyOnWriteArrayList<String>()
        val server = LoopbackControlServer(
            requestedPort = 0,
            configStore = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store")),
            authToken = "loop-secret",
            onApprovalDismissed = { dismissed.add(it) },
        )
        try {
            hubServer.executor = pool
            hubServer.createContext("/v1/auth/login") { ex ->
                ex.requestBody.readBytes()
                val body = """{"ok":true,"token":"tok-acct-b"}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.responseHeaders.add("Set-Cookie", "agent_pulse_session=sess-acct-b; Path=/; HttpOnly")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            hubServer.createContext("/v1/auth/logout") { ex ->
                ex.requestBody.readBytes()
                val body = """{"ok":true}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            hubServer.start()

            val hubUrl = "http://127.0.0.1:${hubServer.address.port}"
            server.configStore.saveAgentHubConfig(baseUrl = hubUrl, token = "tok-acct-a")
            server.start()

            val pcNotified = CompletableDeferred<String>()
            val pcDecision = CompletableDeferred<AndroidRunRegistry.ApprovalDecision>()
            val pcFinished = CompletableDeferred<Unit>()
            server.runRegistry.startDetachedRun(runId = "run-pc-$trigger", sessionId = "sess-pc-$trigger") { handle ->
                try {
                    val dec = handle.awaitApproval(
                        turn = 1,
                        toolCallId = "tc-pc-$trigger",
                        toolName = "pc_control",
                        input = buildJsonObject { put("action", "screenshot") },
                        code = "STRICT_TOOL_APPROVAL",
                        reason = "Confirm remote PC control",
                        risk = "medium",
                        onInlineNotify = { id, _ -> pcNotified.complete(id) },
                    )
                    pcDecision.complete(dec)
                } finally {
                    pcFinished.complete(Unit)
                }
            }

            val localNotified = CompletableDeferred<String>()
            val localDecision = CompletableDeferred<AndroidRunRegistry.ApprovalDecision>()
            server.runRegistry.startDetachedRun(runId = "run-local-$trigger", sessionId = "sess-local-$trigger") { handle ->
                val dec = handle.awaitApproval(
                    turn = 1,
                    toolCallId = "tc-local-$trigger",
                    toolName = "exec_shell",
                    input = buildJsonObject { put("command", "echo hi") },
                    code = "HIGH_RISK_SHELL_APPROVAL",
                    reason = "Confirm shell command",
                    risk = "high",
                    onInlineNotify = { id, _ -> localNotified.complete(id) },
                )
                localDecision.complete(dec)
            }

            val pcApprovalId = withTimeout(5_000L) { pcNotified.await() }
            val localApprovalId = withTimeout(5_000L) { localNotified.await() }

            val (status, respBody) = when (trigger) {
                "config" -> loopbackRequest(
                    server.baseUrl,
                    "PUT",
                    "/v1/config",
                    """{"agentHubBaseUrl":"$hubUrl","agentHubToken":"tok-acct-b"}""",
                )
                "login" -> loopbackRequest(
                    server.baseUrl,
                    "POST",
                    "/v1/agenthub/login",
                    """{"baseUrl":"$hubUrl","email":"user-b@example.com","password":"pw-b"}""",
                )
                else -> loopbackRequest(server.baseUrl, "POST", "/v1/agenthub/logout", "{}")
            }
            assertEquals("Expected 200 for $trigger: $respBody", 200, status)

            val resolvedPc = withTimeout(5_000L) { pcDecision.await() }
            withTimeout(5_000L) { pcFinished.await() }
            assertFalse("Pending pc_control approval must be rejected on $trigger", resolvedPc.approved)
            assertFalse("Rejected approval must not allowInSession", resolvedPc.allowInSession)
            assertTrue("Inline notification for pc_control must be dismissed on $trigger", pcApprovalId in dismissed)

            val pcReplay = server.runRegistry.subscribe("run-pc-$trigger", 0L) {}.replay
            val resolvedEvent = pcReplay.single { it.event == "approval_resolved" }
            val resolvedObj = json.parseToJsonElement(resolvedEvent.dataJson).jsonObject
            assertEquals(pcApprovalId, resolvedObj["approvalId"]?.jsonPrimitive?.contentOrNull)
            assertFalse(resolvedObj["approved"]!!.jsonPrimitive.boolean)

            // Non-remote local tool approval must remain pending and untouched
            assertFalse("Local exec_shell approval must remain pending on $trigger", localDecision.isCompleted)
            assertFalse("Local approval notification must not be dismissed on $trigger", localApprovalId in dismissed)
            val resolvedLocal = server.runRegistry.resolveApproval(localApprovalId, approved = true)
            assertTrue("Local approval should still be resolvable after account quiesce", resolvedLocal.found)
            assertTrue(withTimeout(5_000L) { localDecision.await() }.approved)
        } finally {
            server.close()
            hubServer.stop(0)
            pool.shutdownNow()
            tempRoot.deleteRecursively()
        }
    }

    private fun loopbackRequest(
        baseUrl: String,
        method: String,
        path: String,
        body: String,
    ): Pair<Int, String> {
        val conn = URI("$baseUrl$path").toURL().openConnection() as HttpURLConnection
        conn.requestMethod = method
        conn.connectTimeout = 5_000
        conn.readTimeout = 5_000
        conn.setRequestProperty("X-Osmat-Token", "loop-secret")
        conn.setRequestProperty("Content-Type", "application/json")
        conn.doOutput = true
        conn.outputStream.use { it.write(body.toByteArray(StandardCharsets.UTF_8)) }
        val code = conn.responseCode
        val stream = if (code >= 400) conn.errorStream else conn.inputStream
        val text = stream?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
        conn.disconnect()
        return code to text
    }
}
