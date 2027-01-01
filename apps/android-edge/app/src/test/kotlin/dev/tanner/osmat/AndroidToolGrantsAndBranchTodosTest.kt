package dev.tanner.osmat

import dev.tanner.osmat.keepalive.AndroidRunRegistry
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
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
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicInteger

class AndroidToolGrantsAndBranchTodosTest {

    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun allowedToolsSurvivesMultiTurnColdReloadPatchAndBranchAndLegacyJsonLoads() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-allowed-tools-test").toFile()
        try {
            val storeDir = File(tempRoot, "store")
            val key = SecureConfigStore.generateJvmTestKey()
            val store = SecureConfigStore(key, storageDir = storeDir)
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
                        ok = true, statusCode = 200, protocol = request.protocol, text = "",
                        toolCalls = listOf(shellCall("tc_turn1", "echo turn1")),
                    )
                    2 -> AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "TURN1_DONE")
                    3 -> AgentWireOutcome(
                        ok = true, statusCode = 200, protocol = request.protocol, text = "",
                        toolCalls = listOf(shellCall("tc_turn2", "echo turn2")),
                    )
                    else -> AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "TURN2_DONE")
                }
            }

            val prompts = ArrayList<String>()
            val control = OnDeviceAgentRunner.AgentRunControl(
                awaitApproval = { _, _, toolName, _, _, _, _ ->
                    prompts.add(toolName)
                    AndroidRunRegistry.ApprovalDecision(approved = true, allowInSession = true)
                },
            )

            // Turn 1: user approves exec_shell with allowInSession = true
            val runner1 = OnDeviceAgentRunner(null, wire, store, posix, null, null)
            val sum1 = runner1.runStreaming(
                params = OnDeviceAgentRunner.AgentRunParams(
                    runId = "run_grant_1",
                    sessionId = "sess_grant",
                    prompt = "Run echo turn1",
                    permissionPolicy = "strict",
                    enableApprovals = true,
                ),
                runControl = control,
                onSseEvent = { _, _ -> },
            )
            assertTrue(sum1.ok)
            assertEquals(listOf("exec_shell"), prompts)
            assertEquals(listOf("exec_shell"), store.getSession("sess_grant")?.allowedTools)

            // Cold reload of SecureConfigStore from disk + Turn 2: zero re-prompts
            val reloadedStore = SecureConfigStore(key, storageDir = storeDir)
            reloadedStore.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:3425", defaultModel = "test/m1")
            assertEquals(listOf("exec_shell"), reloadedStore.getSession("sess_grant")?.allowedTools)

            val runner2 = OnDeviceAgentRunner(null, wire, reloadedStore, posix, null, null)
            val sum2 = runner2.runStreaming(
                params = OnDeviceAgentRunner.AgentRunParams(
                    runId = "run_grant_2",
                    sessionId = "sess_grant",
                    prompt = "Run echo turn2",
                    permissionPolicy = "strict",
                    enableApprovals = true,
                ),
                runControl = control,
                onSseEvent = { _, _ -> },
            )
            assertTrue(sum2.ok)
            assertEquals("Expected zero re-prompts after persisted grant", listOf("exec_shell"), prompts)

            // branchSession preserves allowedTools
            val firstEntryId = reloadedStore.getSession("sess_grant")!!.messages.first().entryId
            val branched = reloadedStore.branchSession("sess_grant", firstEntryId, newSessionId = "sess_grant_branch")
            assertNotNull(branched)
            assertEquals(listOf("exec_shell"), branched!!.allowedTools)

            // PATCH /v1/sessions/:id updates and exposes allowedTools via loopback HTTP route
            val token = "test-token-grants"
            LoopbackControlServer(
                requestedPort = 0,
                configStore = reloadedStore,
                posixShell = posix,
                authToken = token,
            ).use { server ->
                val port = server.start()
                val req = HttpRequest.newBuilder(URI.create("http://127.0.0.1:$port/v1/sessions/sess_grant"))
                    .header("X-Osmat-Token", token)
                    .header("Content-Type", "application/json")
                    .method("PATCH", HttpRequest.BodyPublishers.ofString("""{"allowedTools":["exec_shell","write_file","exec_shell"]}"""))
                    .build()
                val resp = HttpClient.newHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
                assertEquals(200, resp.statusCode())
                val parsed = json.parseToJsonElement(resp.body()).jsonObject
                val returnedTools = parsed["session"]!!.jsonObject["allowedTools"]!!.jsonArray.map { it.jsonPrimitive.content }
                assertEquals(listOf("exec_shell", "write_file"), returnedTools)
                assertEquals(listOf("exec_shell", "write_file"), reloadedStore.getSession("sess_grant")?.allowedTools)
            }

            // Legacy JSON file without "allowedTools" field deserializes cleanly
            val legacyDir = File(tempRoot, "legacy_store").apply { mkdirs() }
            val legacySessionsDir = File(legacyDir, "sessions").apply { mkdirs() }
            File(legacySessionsDir, "sess_legacy.json").writeText(
                """{"id":"sess_legacy","title":"Legacy","modelId":"m1","createdAt":100,"updatedAt":100,"messages":[],"todos":[]}""",
            )
            val legacyStore = SecureConfigStore(key, storageDir = legacyDir)
            val legacyLoaded = legacyStore.getSession("sess_legacy")
            assertNotNull(legacyLoaded)
            assertEquals(emptyList<String>(), legacyLoaded!!.allowedTools)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun branchSessionAndTruncateSessionProjectKeptTodosAndPreserveLegacyFallback() {
        val tempRoot = Files.createTempDirectory("osmat-branch-todos-test").toFile()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            val todoEarly = """{"ok":true,"count":1,"todos":[{"id":"t1","title":"Early task","status":"in_progress"}]}"""
            val todoLate = """{"ok":true,"count":2,"todos":[{"id":"t1","title":"Early task","status":"completed"},{"id":"t2","title":"Future task","status":"pending"}]}"""
            val todoError = """{"ok":false,"error":"invalid payload"}"""

            store.createSessionIfAbsent(
                SecureConfigStore.StoredSessionRecord(
                    id = "sess_todos",
                    title = "Todos Session",
                    messages = listOf(
                        SecureConfigStore.StoredSessionMessage(role = "user", content = "start", entryId = "e_u1"),
                        SecureConfigStore.StoredSessionMessage(
                            role = "assistant", content = "", entryId = "e_a1",
                            toolCalls = listOf(SecureConfigStore.StoredToolCall("tc_1", "todo_write", "{}")),
                        ),
                        SecureConfigStore.StoredSessionMessage(
                            role = "tool", content = todoEarly, entryId = "e_t1", toolCallId = "tc_1", toolName = "todo_write",
                        ),
                        SecureConfigStore.StoredSessionMessage(role = "assistant", content = "midpoint", entryId = "e_a2"),
                        SecureConfigStore.StoredSessionMessage(
                            role = "assistant", content = "", entryId = "e_a3",
                            toolCalls = listOf(SecureConfigStore.StoredToolCall("tc_2", "todo_write", "{}")),
                        ),
                        SecureConfigStore.StoredSessionMessage(
                            role = "tool", content = todoLate, entryId = "e_t2", toolCallId = "tc_2", toolName = "todo_write",
                        ),
                        SecureConfigStore.StoredSessionMessage(
                            role = "tool", content = todoError, entryId = "e_t3", toolCallId = "tc_3", toolName = "todo_write", isError = true,
                        ),
                    ),
                    todos = listOf(
                        SecureConfigStore.StoredTodoItem("t1", "Early task", "completed"),
                        SecureConfigStore.StoredTodoItem("t2", "Future task", "pending"),
                    ),
                ),
            )

            // Branch at midpoint keeps only early todo snapshot (no future t2 leak)
            val midBranch = store.branchSession("sess_todos", "e_a2", newSessionId = "sess_mid")
            assertNotNull(midBranch)
            assertEquals(listOf(SecureConfigStore.StoredTodoItem("t1", "Early task", "in_progress")), midBranch!!.todos)

            // Branch before any todo_write clears todos
            val preBranch = store.branchSession("sess_todos", "e_u1", newSessionId = "sess_pre")
            assertNotNull(preBranch)
            assertEquals(emptyList<SecureConfigStore.StoredTodoItem>(), preBranch!!.todos)

            // Truncate back to midpoint projects early snapshot
            val truncatedMid = store.truncateSession("sess_todos", afterEntryId = "e_a2")
            assertNotNull(truncatedMid)
            assertEquals(listOf(SecureConfigStore.StoredTodoItem("t1", "Early task", "in_progress")), truncatedMid!!.todos)

            // Truncate before first todo_write clears todos
            val truncatedPre = store.truncateSession("sess_todos", afterEntryId = "e_u1")
            assertNotNull(truncatedPre)
            assertEquals(emptyList<SecureConfigStore.StoredTodoItem>(), truncatedPre!!.todos)

            // Legacy session with zero todo_write entries preserves fallback todos on branch & truncate
            val legacyTodos = listOf(SecureConfigStore.StoredTodoItem("legacy_1", "Keep me", "pending"))
            store.createSessionIfAbsent(
                SecureConfigStore.StoredSessionRecord(
                    id = "sess_legacy_todos",
                    title = "Legacy Todos",
                    messages = listOf(
                        SecureConfigStore.StoredSessionMessage(role = "user", content = "hi", entryId = "lu1"),
                        SecureConfigStore.StoredSessionMessage(role = "assistant", content = "hello", entryId = "la1"),
                    ),
                    todos = legacyTodos,
                ),
            )
            val legacyBranch = store.branchSession("sess_legacy_todos", "lu1", newSessionId = "sess_legacy_branch")
            assertEquals(legacyTodos, legacyBranch?.todos)
            val legacyTruncated = store.truncateSession("sess_legacy_todos", afterEntryId = "lu1")
            assertEquals(legacyTodos, legacyTruncated?.todos)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    private fun writeFileCall(id: String, path: String, content: String): PhoneDirectWireClient.AgentToolCall {
        val args = buildJsonObject {
            put("path", path)
            put("content", content)
        }
        return PhoneDirectWireClient.AgentToolCall(id, "write_file", args.toString(), args)
    }

    private fun shellCall(id: String, cmd: String): PhoneDirectWireClient.AgentToolCall {
        val args = buildJsonObject { put("command", cmd) }
        return PhoneDirectWireClient.AgentToolCall(id, "exec_shell", args.toString(), args)
    }

    private fun patchAllowedToolsViaLoopback(port: Int, token: String, sessionId: String, tools: List<String>) {
        val serialized = tools.joinToString(",") { "\"$it\"" }
        val req = HttpRequest.newBuilder(URI.create("http://127.0.0.1:$port/v1/sessions/$sessionId"))
            .header("X-Osmat-Token", token)
            .header("Content-Type", "application/json")
            .method("PATCH", HttpRequest.BodyPublishers.ofString("""{"allowedTools":[$serialized]}"""))
            .build()
        val resp = HttpClient.newHttpClient().send(req, HttpResponse.BodyHandlers.ofString())
        assertEquals("PATCH /v1/sessions/$sessionId should succeed", 200, resp.statusCode())
        val returned = json.parseToJsonElement(resp.body()).jsonObject["session"]!!
            .jsonObject["allowedTools"]!!.jsonArray.map { it.jsonPrimitive.content }
        assertEquals(tools, returned)
    }

    @Test
    fun midRunPatchRevokingPreGrantedToolPromptsAndBlocksOnDenial() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-revoke-pre-test").toFile()
        try {
            val ws = File(tempRoot, "ws").apply { mkdirs() }
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:3425", defaultModel = "test/m1")
            store.createSessionIfAbsent(
                SecureConfigStore.StoredSessionRecord(
                    id = "sess_revoke_pre",
                    title = "Pre-granted",
                    allowedTools = listOf("write_file"),
                ),
            )
            val posix = EmbeddedPosixShell(workspaceRoot = ws)
            val token = "test-token-revoke-pre"
            LoopbackControlServer(requestedPort = 0, configStore = store, posixShell = posix, authToken = token).use { server ->
                val port = server.start()
                val step = AtomicInteger(0)
                val toolResults = ArrayList<String>()
                val wire = object : PhoneDirectWireClient() {
                    override fun streamAgentTurn(
                        request: AgentWireRequest,
                        onThinkingDelta: (String) -> Unit,
                        onTextDelta: (String) -> Unit,
                    ): AgentWireOutcome = when (step.incrementAndGet()) {
                        1 -> AgentWireOutcome(
                            ok = true, statusCode = 200, protocol = request.protocol, text = "",
                            toolCalls = listOf(writeFileCall("tc_w1", "a.txt", "first")),
                        )
                        2 -> {
                            patchAllowedToolsViaLoopback(port, token, "sess_revoke_pre", emptyList())
                            AgentWireOutcome(
                                ok = true, statusCode = 200, protocol = request.protocol, text = "",
                                toolCalls = listOf(writeFileCall("tc_w2", "b.txt", "second")),
                            )
                        }
                        else -> {
                            request.messages.filterIsInstance<AgentMessage.ToolResult>().forEach { toolResults.add(it.content) }
                            AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "DONE")
                        }
                    }
                }
                val prompts = ArrayList<String>()
                val control = OnDeviceAgentRunner.AgentRunControl(
                    awaitApproval = { _, callId, toolName, _, _, _, _ ->
                        prompts.add("$callId:$toolName")
                        AndroidRunRegistry.ApprovalDecision(approved = false, reason = "revoked mid-run")
                    },
                )
                val summary = OnDeviceAgentRunner(null, wire, store, posix, null, null).runStreaming(
                    params = OnDeviceAgentRunner.AgentRunParams(
                        runId = "run_revoke_pre",
                        sessionId = "sess_revoke_pre",
                        prompt = "Write files",
                        harnessMode = "omo-guarded",
                        permissionPolicy = "strict",
                        enableApprovals = true,
                    ),
                    runControl = control,
                    onSseEvent = { _, _ -> },
                )
                assertTrue(summary.ok)
                assertEquals(listOf("t2_tc_w2:write_file"), prompts)
                assertTrue("Turn 1 pre-granted write should succeed", File(ws, "a.txt").exists())
                assertFalse("Turn 2 revoked write must be blocked on denial", File(ws, "b.txt").exists())
                assertTrue(
                    "Denied tool result should report USER_DENIED_APPROVAL",
                    toolResults.any { it.contains("USER_DENIED_APPROVAL") },
                )
                assertEquals(emptyList<String>(), store.getSession("sess_revoke_pre")?.allowedTools)
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun midRunPatchRevokingInRunGrantPromptsAndStaysEmptyAfterColdReload() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-revoke-inrun-test").toFile()
        try {
            val ws = File(tempRoot, "ws").apply { mkdirs() }
            val storeDir = File(tempRoot, "store")
            val key = SecureConfigStore.generateJvmTestKey()
            val store = SecureConfigStore(key, storageDir = storeDir)
            store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:3425", defaultModel = "test/m1")
            store.createSessionIfAbsent(
                SecureConfigStore.StoredSessionRecord(
                    id = "sess_revoke_inrun",
                    title = "In-run grant",
                    allowedTools = emptyList(),
                ),
            )
            val posix = EmbeddedPosixShell(workspaceRoot = ws)
            val token = "test-token-revoke-inrun"
            LoopbackControlServer(requestedPort = 0, configStore = store, posixShell = posix, authToken = token).use { server ->
                val port = server.start()
                val step = AtomicInteger(0)
                val wire = object : PhoneDirectWireClient() {
                    override fun streamAgentTurn(
                        request: AgentWireRequest,
                        onThinkingDelta: (String) -> Unit,
                        onTextDelta: (String) -> Unit,
                    ): AgentWireOutcome = when (step.incrementAndGet()) {
                        1 -> AgentWireOutcome(
                            ok = true, statusCode = 200, protocol = request.protocol, text = "",
                            toolCalls = listOf(writeFileCall("tc_in1", "c.txt", "first")),
                        )
                        2 -> {
                            assertEquals(listOf("write_file"), store.getSession("sess_revoke_inrun")?.allowedTools)
                            patchAllowedToolsViaLoopback(port, token, "sess_revoke_inrun", emptyList())
                            AgentWireOutcome(
                                ok = true, statusCode = 200, protocol = request.protocol, text = "",
                                toolCalls = listOf(writeFileCall("tc_in2", "d.txt", "second")),
                            )
                        }
                        else -> AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "DONE")
                    }
                }
                val prompts = ArrayList<String>()
                val control = OnDeviceAgentRunner.AgentRunControl(
                    awaitApproval = { _, callId, toolName, _, _, _, _ ->
                        prompts.add("$callId:$toolName")
                        if (callId.endsWith("tc_in1")) {
                            AndroidRunRegistry.ApprovalDecision(approved = true, allowInSession = true)
                        } else {
                            AndroidRunRegistry.ApprovalDecision(approved = false, reason = "revoked")
                        }
                    },
                )
                val summary = OnDeviceAgentRunner(null, wire, store, posix, null, null).runStreaming(
                    params = OnDeviceAgentRunner.AgentRunParams(
                        runId = "run_revoke_inrun",
                        sessionId = "sess_revoke_inrun",
                        prompt = "Write c and d",
                        harnessMode = "omo-guarded",
                        permissionPolicy = "strict",
                        enableApprovals = true,
                    ),
                    runControl = control,
                    onSseEvent = { _, _ -> },
                )
                assertTrue(summary.ok)
                assertEquals(listOf("t1_tc_in1:write_file", "t2_tc_in2:write_file"), prompts)
                assertTrue(File(ws, "c.txt").exists())
                assertFalse("Revoked tool must not write d.txt on denial", File(ws, "d.txt").exists())
                assertEquals(emptyList<String>(), store.getSession("sess_revoke_inrun")?.allowedTools)
            }

            val reloaded = SecureConfigStore(key, storageDir = storeDir)
            assertEquals(
                "Cold reload must not resurrect revoked allowedTools",
                emptyList<String>(),
                reloaded.getSession("sess_revoke_inrun")?.allowedTools,
            )
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun approvingToolBAfterRevokingToolADoesNotResurrectToolA() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-revoke-a-grant-b-test").toFile()
        try {
            val ws = File(tempRoot, "ws").apply { mkdirs() }
            val storeDir = File(tempRoot, "store")
            val key = SecureConfigStore.generateJvmTestKey()
            val store = SecureConfigStore(key, storageDir = storeDir)
            store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:3425", defaultModel = "test/m1")
            store.createSessionIfAbsent(
                SecureConfigStore.StoredSessionRecord(
                    id = "sess_revoke_a_grant_b",
                    title = "Revoke A then grant B",
                    allowedTools = emptyList(),
                ),
            )
            val posix = EmbeddedPosixShell(workspaceRoot = ws)
            val token = "test-token-revoke-a-grant-b"
            LoopbackControlServer(requestedPort = 0, configStore = store, posixShell = posix, authToken = token).use { server ->
                val port = server.start()
                val step = AtomicInteger(0)
                val wire = object : PhoneDirectWireClient() {
                    override fun streamAgentTurn(
                        request: AgentWireRequest,
                        onThinkingDelta: (String) -> Unit,
                        onTextDelta: (String) -> Unit,
                    ): AgentWireOutcome = when (step.incrementAndGet()) {
                        1 -> AgentWireOutcome(
                            ok = true, statusCode = 200, protocol = request.protocol, text = "",
                            toolCalls = listOf(writeFileCall("tc_a", "e.txt", "first")),
                        )
                        2 -> {
                            patchAllowedToolsViaLoopback(port, token, "sess_revoke_a_grant_b", emptyList())
                            AgentWireOutcome(
                                ok = true, statusCode = 200, protocol = request.protocol, text = "",
                                toolCalls = listOf(shellCall("tc_b", "echo granted_b")),
                            )
                        }
                        else -> AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "DONE")
                    }
                }
                val prompts = ArrayList<String>()
                val control = OnDeviceAgentRunner.AgentRunControl(
                    awaitApproval = { _, callId, toolName, _, _, _, _ ->
                        prompts.add("$callId:$toolName")
                        AndroidRunRegistry.ApprovalDecision(approved = true, allowInSession = true)
                    },
                )
                val summary = OnDeviceAgentRunner(null, wire, store, posix, null, null).runStreaming(
                    params = OnDeviceAgentRunner.AgentRunParams(
                        runId = "run_revoke_a_grant_b",
                        sessionId = "sess_revoke_a_grant_b",
                        prompt = "Write e then run shell",
                        harnessMode = "omo-guarded",
                        permissionPolicy = "strict",
                        enableApprovals = true,
                    ),
                    runControl = control,
                    onSseEvent = { _, _ -> },
                )
                assertTrue(summary.ok)
                assertEquals(listOf("t1_tc_a:write_file", "t2_tc_b:exec_shell"), prompts)
                assertEquals(listOf("exec_shell"), store.getSession("sess_revoke_a_grant_b")?.allowedTools)
            }

            val reloaded = SecureConfigStore(key, storageDir = storeDir)
            assertEquals(
                "Granting tool B must persist only [exec_shell] and not resurrect revoked write_file",
                listOf("exec_shell"),
                reloaded.getSession("sess_revoke_a_grant_b")?.allowedTools,
            )
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun brandNewSessionFirstTurnAllowInSessionSurvivesColdReload() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-brand-new-grant-test").toFile()
        try {
            val ws = File(tempRoot, "ws").apply { mkdirs() }
            val storeDir = File(tempRoot, "store")
            val key = SecureConfigStore.generateJvmTestKey()
            val store = SecureConfigStore(key, storageDir = storeDir)
            store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:3425", defaultModel = "test/m1")
            assertNull("Session must not exist before Turn 1", store.getSession("sess_brand_new"))
            val posix = EmbeddedPosixShell(workspaceRoot = ws)

            val step = AtomicInteger(0)
            val wire = object : PhoneDirectWireClient() {
                override fun streamAgentTurn(
                    request: AgentWireRequest,
                    onThinkingDelta: (String) -> Unit,
                    onTextDelta: (String) -> Unit,
                ): AgentWireOutcome = when (step.incrementAndGet()) {
                    1 -> AgentWireOutcome(
                        ok = true, statusCode = 200, protocol = request.protocol, text = "",
                        toolCalls = listOf(
                            writeFileCall("tc_n1", "new1.txt", "one"),
                            writeFileCall("tc_n2", "new2.txt", "two"),
                        ),
                    )
                    2 -> AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "TURN1_OK")
                    3 -> AgentWireOutcome(
                        ok = true, statusCode = 200, protocol = request.protocol, text = "",
                        toolCalls = listOf(writeFileCall("tc_n3", "new3.txt", "three")),
                    )
                    else -> AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "TURN2_OK")
                }
            }
            val prompts = ArrayList<String>()
            val control = OnDeviceAgentRunner.AgentRunControl(
                awaitApproval = { _, callId, toolName, _, _, _, _ ->
                    prompts.add("$callId:$toolName")
                    AndroidRunRegistry.ApprovalDecision(approved = true, allowInSession = true)
                },
            )
            val sum1 = OnDeviceAgentRunner(null, wire, store, posix, null, null).runStreaming(
                params = OnDeviceAgentRunner.AgentRunParams(
                    runId = "run_new_1",
                    sessionId = "sess_brand_new",
                    prompt = "Create files",
                    harnessMode = "omo-guarded",
                    permissionPolicy = "strict",
                    enableApprovals = true,
                ),
                runControl = control,
                onSseEvent = { _, _ -> },
            )
            assertTrue(sum1.ok)
            assertEquals(listOf("t1_tc_n1:write_file"), prompts)
            assertTrue(File(ws, "new1.txt").exists())
            assertTrue(File(ws, "new2.txt").exists())
            assertEquals(listOf("write_file"), store.getSession("sess_brand_new")?.allowedTools)

            val reloaded = SecureConfigStore(key, storageDir = storeDir)
            reloaded.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:3425", defaultModel = "test/m1")
            assertEquals(listOf("write_file"), reloaded.getSession("sess_brand_new")?.allowedTools)

            val sum2 = OnDeviceAgentRunner(null, wire, reloaded, posix, null, null).runStreaming(
                params = OnDeviceAgentRunner.AgentRunParams(
                    runId = "run_new_2",
                    sessionId = "sess_brand_new",
                    prompt = "Create another file",
                    harnessMode = "omo-guarded",
                    permissionPolicy = "strict",
                    enableApprovals = true,
                ),
                runControl = control,
                onSseEvent = { _, _ -> },
            )
            assertTrue(sum2.ok)
            assertEquals("Cold-reloaded grant must avoid re-prompt", listOf("t1_tc_n1:write_file"), prompts)
            assertTrue(File(ws, "new3.txt").exists())
        } finally {
            tempRoot.deleteRecursively()
        }
    }
}
