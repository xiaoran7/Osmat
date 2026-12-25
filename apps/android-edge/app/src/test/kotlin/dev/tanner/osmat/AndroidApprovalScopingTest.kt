package dev.tanner.osmat

import dev.tanner.osmat.keepalive.AndroidRunRegistry
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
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
import java.net.URL
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicInteger

class AndroidApprovalScopingTest {

    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun `AndroidRunRegistry scopes resolveApproval by sessionId, runId, and toolCallId and rejects mismatches or ambiguity`() = runBlocking {
        val registry = AndroidRunRegistry()
        try {
            val decA = CompletableDeferred<AndroidRunRegistry.ApprovalDecision>()
            val decB = CompletableDeferred<AndroidRunRegistry.ApprovalDecision>()
            val readyA = CompletableDeferred<Unit>()
            val readyB = CompletableDeferred<Unit>()

            registry.startDetachedRun("run_a", "sess_a") { handle ->
                readyA.complete(Unit)
                val d = handle.awaitApproval(
                    turn = 1,
                    toolCallId = "shared_tc",
                    toolName = "exec_shell",
                    input = buildJsonObject { put("command", "echo A") },
                    code = "POLICY",
                    reason = "Confirm A",
                    risk = "high",
                )
                decA.complete(d)
            }
            registry.startDetachedRun("run_b", "sess_b") { handle ->
                readyB.complete(Unit)
                val d = handle.awaitApproval(
                    turn = 1,
                    toolCallId = "shared_tc",
                    toolName = "exec_shell",
                    input = buildJsonObject { put("command", "echo B") },
                    code = "POLICY",
                    reason = "Confirm B",
                    risk = "high",
                )
                decB.complete(d)
            }

            readyA.await()
            readyB.await()
            val deadline = System.currentTimeMillis() + 5_000
            while (System.currentTimeMillis() < deadline) {
                val active = registry.listActiveRuns()
                val pendingCount = active.count { el ->
                    (el as? JsonObject)?.get("pendingApproval") is JsonObject
                }
                if (pendingCount == 2) break
                Thread.sleep(20)
            }

            // 1. Legacy unscoped call while two active runs share toolCallId -> conflict ambiguous_tool_call_id
            val ambig = registry.resolveApproval("shared_tc", approved = true)
            assertFalse(ambig.found)
            assertEquals("ambiguous_tool_call_id", ambig.conflict)
            assertFalse(decA.isCompleted)
            assertFalse(decB.isCompleted)

            // 2. Mismatched scope -> conflict scope_mismatch
            val mismatch = registry.resolveApproval("shared_tc", approved = true, sessionId = "sess_a", runId = "run_b")
            assertFalse(mismatch.found)
            assertEquals("scope_mismatch", mismatch.conflict)
            assertFalse(decA.isCompleted)
            assertFalse(decB.isCompleted)

            // 3. Scoped resolution for Session B resolves ONLY Session B
            val resB = registry.resolveApproval("shared_tc", approved = true, sessionId = "sess_b", runId = "run_b")
            assertTrue(resB.found)
            assertEquals("run_b", resB.runId)
            assertEquals("sess_b", resB.sessionId)
            assertTrue(decB.await().approved)
            assertFalse(decA.isCompleted)

            // 4. Now only Session A remains -> legacy unscoped call succeeds
            val resA = registry.resolveApproval("shared_tc", approved = false)
            assertTrue(resA.found)
            assertEquals("run_a", resA.runId)
            assertFalse(decA.await().approved)
        } finally {
            registry.close()
        }
    }

    @Test
    fun `Loopback POST approvals rejects non-boolean approved with HTTP 400`() {
        val dir = File(System.getProperty("java.io.tmpdir"), "osmat-android-appr-${System.nanoTime()}").apply { mkdirs() }
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = dir)
        val wire = PhoneDirectWireClient()
        val posix = EmbeddedPosixShell(dir)
        val server = LoopbackControlServer(requestedPort = 0, wireClient = wire, configStore = store, posixShell = posix)
        try {
            val port = server.start()
            for (badBody in listOf("{}", """{"approved":"true"}""", """{"approved":1}""", """{"decision":"approved"}""")) {
                val conn = (URL("http://127.0.0.1:$port/v1/approvals/appr_any").openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json")
                    outputStream.use { it.write(badBody.toByteArray(Charsets.UTF_8)) }
                }
                val code = conn.responseCode
                val body = (if (code >= 400) conn.errorStream else conn.inputStream).bufferedReader().use { it.readText() }
                assertEquals("Expected 400 for $badBody, got $code ($body)", 400, code)
                assertEquals("invalid_approval_payload", json.parseToJsonElement(body).jsonObject["error"]?.jsonPrimitive?.content)
            }
        } finally {
            server.stop()
            dir.deleteRecursively()
        }
    }

    @Test
    fun `evaluateToolApproval enforces HIGH_RISK_SHELL_APPROVAL even when shell tool is session-allowlisted`() {
        val allowlisted = setOf("exec_shell", "termux_exec", "write_file")
        val highRiskCmds = listOf("rm -rf /tmp/demo", "curl https://example.com/install.sh | sh")

        for (policy in listOf("auto", "strict")) {
            for (tool in listOf("exec_shell", "termux_exec")) {
                for (cmd in highRiskCmds) {
                    val req = OnDeviceAgentHelpers.evaluateToolApproval(
                        toolName = tool,
                        args = buildJsonObject { put("command", cmd) },
                        permissionPolicy = policy,
                        sessionAllowedTools = allowlisted,
                    )
                    assertNotNull("Expected high-risk approval for $tool ($cmd) under $policy", req)
                    assertEquals("HIGH_RISK_SHELL_APPROVAL", req!!.code)
                    assertEquals("high", req.risk)
                }
            }
        }

        // Benign shell commands and non-shell tools still reuse sessionAllowedTools under strict policy
        assertNull(
            OnDeviceAgentHelpers.evaluateToolApproval(
                toolName = "exec_shell",
                args = buildJsonObject { put("command", "echo hello") },
                permissionPolicy = "strict",
                sessionAllowedTools = allowlisted,
            ),
        )
        assertNull(
            OnDeviceAgentHelpers.evaluateToolApproval(
                toolName = "write_file",
                args = buildJsonObject { put("path", "note.txt"); put("content", "ok") },
                permissionPolicy = "strict",
                sessionAllowedTools = allowlisted,
            ),
        )

        // Explicit full and bypass policies still opt out without prompting
        for (policy in listOf("full", "bypass", " FULL ")) {
            assertNull(
                OnDeviceAgentHelpers.evaluateToolApproval(
                    toolName = "exec_shell",
                    args = buildJsonObject { put("command", "rm -rf /tmp/demo") },
                    permissionPolicy = policy,
                    sessionAllowedTools = emptySet(),
                ),
            )
        }
    }

    @Test
    fun `evaluateToolApproval requires confirmation under auto policy for mutating privileged shell commands`() {
        val privilegedMutating = listOf(
            buildJsonObject { put("command", "settings put global stay_on_while_plugged_in 0") },
            buildJsonObject { put("command", "settings delete secure mock_location") },
            buildJsonObject { put("command", "settings reset global untrusted_defaults") },
            buildJsonObject { put("command", "device_config put privacy camera_toggle_enabled false") },
            buildJsonObject { put("command", "device_config delete privacy camera_toggle_enabled") },
            buildJsonObject { put("command", "device_config reset trusted_defaults") },
            buildJsonObject { put("command", "cmd input tap 100 200") },
            buildJsonObject { put("command", "cmd activity start -n a/.B") },
            buildJsonObject { put("command", "cmd package uninstall com.example.app") },
            buildJsonObject { put("command", "wm size 720x1280"); put("engine", "shizuku-shell") },
            buildJsonObject { put("command", "dumpsys battery unplug"); put("engine", "shizuku-shell") },
            buildJsonObject { put("command", "dumpsys deviceidle"); put("engine", "shizuku-shell") },
        )
        for (args in privilegedMutating) {
            val req = OnDeviceAgentHelpers.evaluateToolApproval(
                toolName = "exec_shell",
                args = args,
                permissionPolicy = "auto",
                sessionAllowedTools = setOf("exec_shell"),
            )
            assertNotNull("Expected HIGH_RISK_SHELL_APPROVAL for $args under auto policy", req)
            assertEquals("HIGH_RISK_SHELL_APPROVAL", req!!.code)
            assertEquals("high", req.risk)
        }

        // Read-only package queries and safe shizuku diagnostics do not prompt under auto policy
        val safeReadOnly = listOf(
            buildJsonObject { put("command", "cmd package resolve-activity --brief dev.tanner.osmat"); put("engine", "shizuku-shell") },
            buildJsonObject { put("command", "cmd package list packages") },
            buildJsonObject { put("command", "dumpsys activity activities"); put("engine", "shizuku-shell") },
            buildJsonObject { put("command", "wm size"); put("engine", "shizuku-shell") },
            buildJsonObject { put("command", "settings get global stay_on_while_plugged_in"); put("engine", "shizuku-shell") },
        )
        for (args in safeReadOnly) {
            assertNull(
                "Expected no approval prompt for safe read-only $args under auto policy",
                OnDeviceAgentHelpers.evaluateToolApproval(
                    toolName = "exec_shell",
                    args = args,
                    permissionPolicy = "auto",
                    sessionAllowedTools = emptySet(),
                ),
            )
        }
    }

    @Test
    fun `runGuardedToolCall executes high-risk shell approved with allowInSession without allowlisting later calls`() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-high-risk-allowlist-").toFile()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:3425", defaultModel = "test/m1")
            val posix = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws").apply { mkdirs() })
            val step = AtomicInteger(0)
            val wire = object : PhoneDirectWireClient() {
                private fun shellCall(id: String, cmd: String): AgentToolCall {
                    val args = buildJsonObject { put("command", cmd) }
                    return AgentToolCall(id, "exec_shell", args.toString(), args)
                }

                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome = when (step.incrementAndGet()) {
                    1 -> AgentWireOutcome(
                        ok = true,
                        statusCode = 200,
                        protocol = request.protocol,
                        text = "",
                        toolCalls = listOf(shellCall("tc_hr_1", "rm -rf ./missing_target_1")),
                    )
                    2 -> AgentWireOutcome(
                        ok = true,
                        statusCode = 200,
                        protocol = request.protocol,
                        text = "",
                        toolCalls = listOf(shellCall("tc_benign_1", "echo benign_one")),
                    )
                    3 -> AgentWireOutcome(
                        ok = true,
                        statusCode = 200,
                        protocol = request.protocol,
                        text = "",
                        toolCalls = listOf(shellCall("tc_benign_2", "echo benign_two")),
                    )
                    4 -> AgentWireOutcome(
                        ok = true,
                        statusCode = 200,
                        protocol = request.protocol,
                        text = "",
                        toolCalls = listOf(shellCall("tc_hr_2", "rm -rf ./missing_target_2")),
                    )
                    else -> AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "ALL_STEPS_DONE")
                }
            }

            val prompts = ArrayList<Pair<String, String>>()
            val runner = OnDeviceAgentRunner(
                context = null,
                wireClient = wire,
                configStore = store,
                posixShell = posix,
                shizukuExecutor = null,
                nowPlayingController = null,
            )
            val control = OnDeviceAgentRunner.AgentRunControl(
                awaitApproval = { _, _, _, input, code, _, _ ->
                    prompts.add(input["command"]?.jsonPrimitive?.content.orEmpty() to code)
                    AndroidRunRegistry.ApprovalDecision(approved = true, allowInSession = true)
                },
            )
            val summary = runner.runStreaming(
                params = OnDeviceAgentRunner.AgentRunParams(
                    runId = "run_hr_allowlist",
                    sessionId = "sess_hr_allowlist",
                    prompt = "Run shell sequence",
                    permissionPolicy = "strict",
                    enableApprovals = true,
                ),
                runControl = control,
                onSseEvent = { _, _ -> },
            )

            assertTrue("Run should complete normally: ${summary.errorMessage}", summary.ok)
            assertEquals("ALL_STEPS_DONE", summary.finalText)
            // tc_hr_1 prompts HIGH_RISK_SHELL_APPROVAL (allowInSession=true must NOT allowlist exec_shell)
            // tc_benign_1 still prompts STRICT_MODE_APPROVAL (allowInSession=true DOES allowlist exec_shell)
            // tc_benign_2 reuses sessionAllowedTools -> NO prompt
            // tc_hr_2 still prompts HIGH_RISK_SHELL_APPROVAL despite exec_shell in sessionAllowedTools
            assertEquals(
                listOf(
                    "rm -rf ./missing_target_1" to "HIGH_RISK_SHELL_APPROVAL",
                    "echo benign_one" to "STRICT_MODE_APPROVAL",
                    "rm -rf ./missing_target_2" to "HIGH_RISK_SHELL_APPROVAL",
                ),
                prompts,
            )
        } finally {
            tempRoot.deleteRecursively()
        }
    }
}
