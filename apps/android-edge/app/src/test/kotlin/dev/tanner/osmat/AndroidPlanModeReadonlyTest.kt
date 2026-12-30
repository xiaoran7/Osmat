package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
import dev.tanner.osmat.dovet.DovetGatewayClient
import dev.tanner.osmat.keepalive.AndroidRunRegistry
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.OnDeviceContextTools
import dev.tanner.osmat.keepalive.OnDeviceToolCatalog
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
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
import java.net.HttpURLConnection
import java.net.URL
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicInteger

/**
 * Regression tests for enforcing read-only Plan Mode in the Android on-device runtime:
 * catalog filtering, `tool_search` & `restoreTools` across mode switches, `<plan_mode_readonly>`
 * prompt guidance, approval exemption, unconditional `[PLAN_MODE_READONLY]` hard-blocking,
 * mixed-tool read/write classification, and `GET /v1/tools?permissionPolicy=plan`.
 *
 * Author: Tanner
 */
class AndroidPlanModeReadonlyTest {

    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun buildRegisteredToolSpecs_filtersMutatingAndMixedToolsInPlanMode() {
        val tempRoot = Files.createTempDirectory("osmat-plan-catalog-").toFile()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            val dovetClient = DovetGatewayClient(configStore = store)
            dovetClient.saveConfig(enabled = true, enableAgentTools = true)
            val bridge = AndroidCrossDeviceBridge(
                context = null,
                configStore = store,
                agentHubClient = AgentHubGatewayClient(configStore = store),
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                shizukuExecutor = null,
                nowPlayingController = null,
            )

            val fullNames = OnDeviceToolCatalog.buildRegisteredToolSpecs(
                configStore = store,
                magpieClient = null,
                dovetClient = dovetClient,
                crossDeviceBridge = bridge,
                enabledMagpieMcpServersOverride = listOf("docs"),
                permissionPolicy = "auto",
            ).map { it.name }.toSet()

            val planNames = OnDeviceToolCatalog.buildRegisteredToolSpecs(
                configStore = store,
                magpieClient = null,
                dovetClient = dovetClient,
                crossDeviceBridge = bridge,
                enabledMagpieMcpServersOverride = listOf("docs"),
                permissionPolicy = " Plan ",
            ).map { it.name }.toSet()

            val expectedExcluded = setOf(
                "write_file",
                "edit_file",
                "delete_file",
                "exec_shell",
                "termux_exec",
                "phone_screen_launch",
                "phone_screen_act",
                "dovet_deliver",
                "dovet_pull",
                "pc_control",
                "magpie_mcp",
                "memory_manage",
                "android_media_control",
            )
            for (excluded in expectedExcluded) {
                assertTrue("Baseline catalog should include $excluded", excluded in fullNames)
                assertFalse("Plan Mode catalog must exclude $excluded", excluded in planNames)
            }

            val expectedIncluded = setOf(
                "tool_search",
                "context_checkpoint",
                "todo_write",
                "list_files",
                "read_file",
                "grep_search",
                "web_fetch",
                "web_search",
                "skill_view",
                "android_notifications_read",
                "phone_assist_read",
                "phone_screen_observe",
                "pc_list_devices",
                "dovet_inbox",
                "dovet_rooms",
            )
            assertEquals(expectedIncluded, planNames)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun contextTools_retainsTodoWriteAndPreventsMutatingSearchOrRestoreInPlanMode() {
        val tempRoot = Files.createTempDirectory("osmat-plan-ctx-").toFile()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            val bridge = AndroidCrossDeviceBridge(
                context = null,
                configStore = store,
                agentHubClient = AgentHubGatewayClient(configStore = store),
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                shizukuExecutor = null,
                nowPlayingController = null,
            )
            val planCatalog = OnDeviceToolCatalog.buildRegisteredToolSpecs(
                configStore = store,
                magpieClient = null,
                dovetClient = null,
                crossDeviceBridge = bridge,
                enabledMagpieMcpServersOverride = listOf("docs"),
                permissionPolicy = "plan",
            )
            val priorSessionMessages = listOf(
                SecureConfigStore.StoredSessionMessage(role = "user", content = "Run prior commands"),
                SecureConfigStore.StoredSessionMessage(
                    role = "tool",
                    toolName = "tool_search",
                    content = """{"activated":["write_file","termux_exec","pc_control","grep_search"]}""",
                ),
            )

            val ctx = OnDeviceToolCatalog.buildContextTools(
                registeredTools = planCatalog,
                harnessMode = "pi-sovereign",
                keepRecentTurns = 2,
                sessionMessages = priorSessionMessages,
                permissionPolicy = "plan",
            )

            val initialActive = ctx.active.map { it.name }.toSet()
            assertTrue("Plan Mode must keep todo_write active even in pi-sovereign", "todo_write" in initialActive)
            assertTrue("Plan Mode must restore allowed read-only tool grep_search", "grep_search" in initialActive)
            assertFalse("Plan Mode must not restore write_file", "write_file" in initialActive)
            assertFalse("Plan Mode must not restore termux_exec", "termux_exec" in initialActive)
            assertFalse("Plan Mode must not restore pc_control", "pc_control" in initialActive)

            fun runToolSearch(query: String): Set<String> {
                val call = PhoneDirectWireClient.AgentToolCall(
                    id = "call_search",
                    name = "tool_search",
                    argumentsJson = buildJsonObject { put("query", query) }.toString(),
                    arguments = buildJsonObject { put("query", query) },
                )
                val (status, ok, outJson) = ctx.execute(
                    call = call,
                    estimatedTokens = 100,
                    contextWindow = 32_000,
                    usage = PhoneDirectWireClient.AgentTokenUsage(),
                    history = { emptyList() },
                )
                assertEquals("completed", status)
                assertTrue(ok)
                val obj = json.parseToJsonElement(outJson).jsonObject
                return obj["activated"]!!.jsonArray.map { it.jsonPrimitive.content }.toSet()
            }

            val selectActivated = runToolSearch("select:write_file,exec_shell,pc_control,list_files")
            assertEquals(setOf("list_files"), selectActivated)

            val wildcardActivated = runToolSearch("*")
            assertTrue(wildcardActivated.all { it in OnDeviceToolCatalog.PLAN_MODE_CATALOG_TOOLS })
            assertTrue(ctx.active.all { it.name in OnDeviceToolCatalog.PLAN_MODE_CATALOG_TOOLS })

            // Direct OnDeviceContextTools with unfiltered catalog still enforces planMode boundary
            val directCtx = OnDeviceContextTools(
                catalog = OnDeviceAgentHelpers.buildToolSpecs(listOf("docs"), dovetEnabled = true),
                minimal = true,
                keepRecentTurns = 2,
                planMode = true,
            )
            directCtx.restoreTools(listOf("write_file", "exec_shell", "dovet_deliver", "web_search"))
            val directActive = directCtx.active.map { it.name }.toSet()
            assertTrue("todo_write" in directActive)
            assertTrue("web_search" in directActive)
            assertFalse("write_file" in directActive)
            assertFalse("exec_shell" in directActive)
            assertFalse("dovet_deliver" in directActive)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun systemPromptAndApprovalEvaluation_alignWithPlanModeContract() {
        val tempRoot = Files.createTempDirectory("osmat-plan-prompt-").toFile()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))

            val planPrompt = OnDeviceAgentHelpers.buildSystemPrompt(store, "", "pi-sovereign", "plan")
            assertTrue(planPrompt.contains("<plan_mode_readonly>"))
            assertTrue(planPrompt.contains("</plan_mode_readonly>"))
            assertTrue(planPrompt.contains("Plan Mode is active (read-only)"))

            for (policy in listOf("auto", "strict", "full")) {
                val prompt = OnDeviceAgentHelpers.buildSystemPrompt(store, "", "pi-sovereign", policy)
                assertFalse("Policy $policy must not include <plan_mode_readonly>", prompt.contains("<plan_mode_readonly>"))
            }

            assertNull(
                OnDeviceAgentHelpers.evaluateToolApproval(
                    toolName = "exec_shell",
                    args = buildJsonObject { put("command", "rm -rf /tmp/test") },
                    permissionPolicy = "plan",
                    sessionAllowedTools = emptySet(),
                ),
            )
            assertNull(
                OnDeviceAgentHelpers.evaluateToolApproval(
                    toolName = "write_file",
                    args = buildJsonObject { put("path", "a.txt"); put("content", "hi") },
                    permissionPolicy = " PLAN ",
                    sessionAllowedTools = emptySet(),
                ),
            )
            assertNotNull(
                OnDeviceAgentHelpers.evaluateToolApproval(
                    toolName = "write_file",
                    args = buildJsonObject { put("path", "a.txt"); put("content", "hi") },
                    permissionPolicy = "strict",
                    sessionAllowedTools = emptySet(),
                ),
            )
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun isPlanModeReadonlyToolCall_classifiesCatalogAliasMixedAndUnknownTools() {
        for (name in OnDeviceToolCatalog.PLAN_MODE_CATALOG_TOOLS + "dovet_list_inbox") {
            assertTrue("Expected $name to be allowed in Plan Mode", OnDeviceToolCatalog.isPlanModeReadonlyToolCall(name, buildJsonObject {}))
        }

        // Mixed tools: read-only actions allowed
        assertTrue(OnDeviceToolCatalog.isPlanModeReadonlyToolCall("memory_manage", buildJsonObject {}))
        assertTrue(OnDeviceToolCatalog.isPlanModeReadonlyToolCall("memory_manage", buildJsonObject { put("operation", "  ") }))
        assertTrue(OnDeviceToolCatalog.isPlanModeReadonlyToolCall("memory_manage", buildJsonObject { put("operation", "read") }))
        assertTrue(OnDeviceToolCatalog.isPlanModeReadonlyToolCall("android_media_control", buildJsonObject {}))
        assertTrue(OnDeviceToolCatalog.isPlanModeReadonlyToolCall("android_media_control", buildJsonObject { put("action", "status") }))
        assertTrue(OnDeviceToolCatalog.isPlanModeReadonlyToolCall("android_media_control", buildJsonObject { put("action", "snapshot") }))
        assertTrue(OnDeviceToolCatalog.isPlanModeReadonlyToolCall("pc_control", buildJsonObject { put("action", "system_status") }))
        assertTrue(OnDeviceToolCatalog.isPlanModeReadonlyToolCall("pc_control", buildJsonObject { put("action", "remote_control_info") }))
        assertTrue(OnDeviceToolCatalog.isPlanModeReadonlyToolCall("pc_control", buildJsonObject { put("action", "read_session") }))
        assertTrue(OnDeviceToolCatalog.isPlanModeReadonlyToolCall("magpie_mcp", buildJsonObject { put("action", "list_tools") }))

        // Mixed tools: mutating or omitted non-readonly actions blocked
        for (op in listOf("write", "append", "replace", "clear")) {
            assertFalse(OnDeviceToolCatalog.isPlanModeReadonlyToolCall("memory_manage", buildJsonObject { put("operation", op) }))
        }
        for (act in listOf("play", "pause", "next", "previous", "seek")) {
            assertFalse(OnDeviceToolCatalog.isPlanModeReadonlyToolCall("android_media_control", buildJsonObject { put("action", act) }))
        }
        for (act in listOf("", "dispatch_session", "cancel_session", "interrupt")) {
            assertFalse(OnDeviceToolCatalog.isPlanModeReadonlyToolCall("pc_control", buildJsonObject { put("action", act) }))
        }
        assertFalse(OnDeviceToolCatalog.isPlanModeReadonlyToolCall("magpie_mcp", buildJsonObject {}))
        assertFalse(OnDeviceToolCatalog.isPlanModeReadonlyToolCall("magpie_mcp", buildJsonObject { put("action", "call_tool") }))

        // Mutating & unknown tools fail closed
        for (mutating in listOf(
            "write_file", "edit_file", "delete_file", "exec_shell", "termux_exec",
            "phone_screen_launch", "phone_screen_act", "dovet_deliver", "dovet_pull",
            "dovet_pull_file", "unknown_future_tool",
        )) {
            assertFalse("Expected $mutating to be blocked", OnDeviceToolCatalog.isPlanModeReadonlyToolCall(mutating, buildJsonObject {}))
        }
    }

    @Test
    fun runner_hardBlocksMutatingCallsAndAllowsReadonlyCallsInPlanModeEvenWithApprovalsDisabledAndSessionAllowedTools() = runTest {
        val tempRoot = Files.createTempDirectory("osmat-plan-runner-").toFile()
        try {
            val wsDir = File(tempRoot, "ws").apply { mkdirs() }
            File(wsDir, "notes.txt").writeText("hello-plan-mode\n")
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:4391")
            store.manageMemory("memory", "write", "existing-memory-line")
            store.appendStructuredMessages(
                sessionId = "s_plan",
                modelId = "gpt-5.4",
                newMessages = listOf(
                    SecureConfigStore.StoredSessionMessage(role = "user", content = "Earlier auto turn"),
                    SecureConfigStore.StoredSessionMessage(
                        role = "tool",
                        toolName = "tool_search",
                        content = """{"activated":["write_file","exec_shell","pc_control"]}""",
                    ),
                ),
                todos = emptyList(),
                titleHint = "Plan test",
                allowedTools = listOf("write_file", "exec_shell", "memory_manage", "pc_control"),
            )

            var turnIndex = 0
            var capturedSystemPrompt = ""
            var capturedToolNames: List<String> = emptyList()
            val wire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome {
                    turnIndex += 1
                    if (turnIndex == 1) {
                        capturedSystemPrompt = request.systemPrompt
                        capturedToolNames = request.tools.map { it.name }
                        return AgentWireOutcome(
                            ok = true,
                            statusCode = 200,
                            protocol = request.protocol,
                            text = "",
                            toolCalls = listOf(
                                AgentToolCall(
                                    id = "call_write",
                                    name = "write_file",
                                    argumentsJson = """{"path":"mutated.txt","content":"should-not-exist"}""",
                                    arguments = buildJsonObject { put("path", "mutated.txt"); put("content", "should-not-exist") },
                                ),
                                AgentToolCall(
                                    id = "call_shell",
                                    name = "exec_shell",
                                    argumentsJson = """{"command":"echo oops > shell.txt"}""",
                                    arguments = buildJsonObject { put("command", "echo oops > shell.txt") },
                                ),
                                AgentToolCall(
                                    id = "call_mem_write",
                                    name = "memory_manage",
                                    argumentsJson = """{"target":"memory","operation":"write","content":"corrupted"}""",
                                    arguments = buildJsonObject { put("target", "memory"); put("operation", "write"); put("content", "corrupted") },
                                ),
                                AgentToolCall(
                                    id = "call_pc_dispatch",
                                    name = "pc_control",
                                    argumentsJson = """{"runnerId":"pc-1","action":"dispatch_session","prompt":"rm -rf"}""",
                                    arguments = buildJsonObject { put("runnerId", "pc-1"); put("action", "dispatch_session"); put("prompt", "rm -rf") },
                                ),
                                AgentToolCall(
                                    id = "call_read",
                                    name = "read_file",
                                    argumentsJson = """{"path":"notes.txt"}""",
                                    arguments = buildJsonObject { put("path", "notes.txt") },
                                ),
                                AgentToolCall(
                                    id = "call_mem_read",
                                    name = "memory_manage",
                                    argumentsJson = """{"target":"memory","operation":"read"}""",
                                    arguments = buildJsonObject { put("target", "memory"); put("operation", "read") },
                                ),
                                AgentToolCall(
                                    id = "call_todo",
                                    name = "todo_write",
                                    argumentsJson = """{"todos":[{"id":"t1","title":"Draft plan","status":"in_progress"}]}""",
                                    arguments = buildJsonObject {
                                        put(
                                            "todos",
                                            buildJsonArray {
                                                add(buildJsonObject { put("id", "t1"); put("title", "Draft plan"); put("status", "in_progress") })
                                            },
                                        )
                                    },
                                ),
                            ),
                        )
                    }
                    return AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "Plan ready.")
                }
            }

            val approvalCalls = AtomicInteger(0)
            val runner = OnDeviceAgentRunner(
                context = null,
                wireClient = wire,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = wsDir),
                shizukuExecutor = null,
                nowPlayingController = null,
            )
            val sseEvents = ArrayList<Pair<String, String>>()
            val summary = runner.runStreaming(
                params = OnDeviceAgentRunner.AgentRunParams(
                    runId = "r_plan",
                    sessionId = "s_plan",
                    prompt = "Inspect notes and propose a plan",
                    harnessMode = "pi-sovereign",
                    permissionPolicy = "plan",
                    enableApprovals = false, // corresponds to disableApprovals == true
                ),
                runControl = OnDeviceAgentRunner.AgentRunControl(
                    awaitApproval = { _, _, _, _, _, _, _ ->
                        approvalCalls.incrementAndGet()
                        AndroidRunRegistry.ApprovalDecision(approved = true, allowInSession = true)
                    },
                ),
            ) { ev, data ->
                sseEvents.add(ev to data)
            }

            assertTrue(summary.ok)
            assertEquals("Zero approval prompts may fire in Plan Mode", 0, approvalCalls.get())
            assertTrue(capturedSystemPrompt.contains("<plan_mode_readonly>"))
            assertTrue("todo_write" in capturedToolNames)
            assertTrue(capturedToolNames.all { it in OnDeviceToolCatalog.PLAN_MODE_CATALOG_TOOLS })

            // Verify zero side effects
            assertFalse("write_file must not create file in Plan Mode", File(wsDir, "mutated.txt").exists())
            assertFalse("exec_shell must not execute in Plan Mode", File(wsDir, "shell.txt").exists())
            assertEquals("existing-memory-line", store.readMemoryMd())

            // Verify SSE tool_end statuses & payloads
            val toolEndsById = sseEvents
                .filter { it.first == "tool_end" }
                .map { json.parseToJsonElement(it.second).jsonObject }
                .associateBy { it["toolCallId"]!!.jsonPrimitive.content }

            for (blockedId in listOf("call_write", "call_shell", "call_mem_write", "call_pc_dispatch")) {
                val ev = toolEndsById[blockedId]
                assertNotNull("Missing tool_end for $blockedId", ev)
                assertEquals("blocked", ev!!["status"]?.jsonPrimitive?.contentOrNull)
                assertEquals(false, ev["ok"]?.jsonPrimitive?.booleanOrNull)
                val outRaw = ev["output"]!!.jsonPrimitive.content
                if (blockedId != "call_mem_write") {
                    val outObj = json.parseToJsonElement(outRaw).jsonObject
                    assertEquals(false, outObj["ok"]?.jsonPrimitive?.booleanOrNull)
                    assertEquals(OnDeviceToolCatalog.PLAN_MODE_READONLY_CODE, outObj["code"]?.jsonPrimitive?.contentOrNull)
                    assertTrue(outObj["error"]?.jsonPrimitive?.contentOrNull.orEmpty().contains("[PLAN_MODE_READONLY]"))
                }
            }

            for (allowedId in listOf("call_read", "call_mem_read", "call_todo")) {
                val ev = toolEndsById[allowedId]
                assertNotNull("Missing tool_end for $allowedId", ev)
                assertEquals("completed", ev!!["status"]?.jsonPrimitive?.contentOrNull)
                assertEquals(true, ev["ok"]?.jsonPrimitive?.booleanOrNull)
            }
            assertTrue(toolEndsById["call_read"]!!["output"]!!.jsonPrimitive.content.contains("hello-plan-mode"))
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun loopbackToolsRoute_forwardsOptionalPermissionPolicyQuery() {
        val tempRoot = Files.createTempDirectory("osmat-plan-route-").toFile()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            LoopbackControlServer(
                requestedPort = 0,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                authToken = "plan-tok",
            ).use { server ->
                val port = server.start()

                fun getTools(query: String): Triple<Set<String>, Set<String>, Set<String>> {
                    val conn = URL("http://127.0.0.1:$port/v1/tools$query").openConnection() as HttpURLConnection
                    conn.setRequestProperty("X-Osmat-Token", "plan-tok")
                    assertEquals(200, conn.responseCode)
                    val body = conn.inputStream.bufferedReader().readText()
                    val obj = json.parseToJsonElement(body).jsonObject
                    val registered = obj["registeredTools"]!!.jsonArray.map { it.jsonObject["name"]!!.jsonPrimitive.content }.toSet()
                    val active = obj["activeToolNames"]!!.jsonArray.map { it.jsonPrimitive.content }.toSet()
                    val deferred = obj["deferredToolNames"]!!.jsonArray.map { it.jsonPrimitive.content }.toSet()
                    return Triple(registered, active, deferred)
                }

                val (defaultReg, _, _) = getTools("")
                assertTrue("Default /v1/tools must include write_file", "write_file" in defaultReg)
                assertTrue("Default /v1/tools must include exec_shell", "exec_shell" in defaultReg)

                val (planReg, planActive, planDeferred) = getTools("?permissionPolicy=plan&harnessMode=pi-sovereign")
                assertFalse("Plan /v1/tools must exclude write_file", "write_file" in planReg)
                assertFalse("Plan /v1/tools must exclude exec_shell", "exec_shell" in planReg)
                assertTrue("Plan /v1/tools must include todo_write", "todo_write" in planReg)
                assertTrue("Plan /v1/tools must activate todo_write", "todo_write" in planActive)
                assertTrue(planReg.all { it in OnDeviceToolCatalog.PLAN_MODE_CATALOG_TOOLS })
                assertTrue(planActive.all { it in OnDeviceToolCatalog.PLAN_MODE_CATALOG_TOOLS })
                assertTrue(planDeferred.all { it in OnDeviceToolCatalog.PLAN_MODE_CATALOG_TOOLS })
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }
}
