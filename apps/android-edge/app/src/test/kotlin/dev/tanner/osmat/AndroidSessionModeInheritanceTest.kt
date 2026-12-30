package dev.tanner.osmat

import dev.tanner.osmat.keepalive.AndroidRunRegistry
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.OnDeviceToolCatalog
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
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
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.Collections
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger

/**
 * Verifies Android session mode, effort, and strict approval policy inheritance across
 * [OnDeviceToolCatalog], [OnDeviceAgentRunner], and loopback `POST /v1/runs/stream`.
 *
 * Author: Tanner
 */
class AndroidSessionModeInheritanceTest {

    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun pureResolversPreserveOverridesAndSafeDefaults() {
        assertEquals("omo-guarded", OnDeviceToolCatalog.resolveHarnessMode(null, "omo-guarded"))
        assertEquals("omo-dag", OnDeviceToolCatalog.resolveHarnessMode("  ", "omo-dag"))
        assertEquals("pi-sovereign", OnDeviceToolCatalog.resolveHarnessMode("pi-sovereign", "omo-guarded"))
        assertEquals("pi-sovereign", OnDeviceToolCatalog.resolveHarnessMode("auto", "omo-guarded"))
        assertEquals("pi-sovereign", OnDeviceToolCatalog.resolveHarnessMode(null, "auto"))

        assertEquals("strict", OnDeviceToolCatalog.resolvePermissionPolicy(null, "omo-guarded"))
        assertEquals("strict", OnDeviceToolCatalog.resolvePermissionPolicy("  ", "omo-guarded"))
        assertEquals("auto", OnDeviceToolCatalog.resolvePermissionPolicy(null, "pi-sovereign"))
        assertEquals("auto", OnDeviceToolCatalog.resolvePermissionPolicy(null, "omo-dag"))
        assertEquals("auto", OnDeviceToolCatalog.resolvePermissionPolicy("auto", "omo-guarded"))
        assertEquals("full", OnDeviceToolCatalog.resolvePermissionPolicy("FULL", "omo-guarded"))

        // pi-sovereign omitted policy stays "auto" so high-risk shell guardrails remain active
        val piPolicy = OnDeviceToolCatalog.resolvePermissionPolicy(null, "pi-sovereign")
        val highRisk = OnDeviceAgentHelpers.evaluateToolApproval(
            "exec_shell",
            buildJsonObject { put("command", "rm -rf /tmp/demo") },
            piPolicy,
            emptySet(),
        )
        assertNotNull("pi-sovereign default policy must keep high-risk shell approval active", highRisk)
        assertEquals("HIGH_RISK_SHELL_APPROVAL", highRisk?.code)

        assertEquals("high", OnDeviceToolCatalog.resolveEffort(null, "high"))
        assertNull(OnDeviceToolCatalog.resolveEffort(null, ""))
        assertNull(OnDeviceToolCatalog.resolveEffort("", "high"))
        assertNull(OnDeviceToolCatalog.resolveEffort("   ", "high"))
        assertEquals("low", OnDeviceToolCatalog.resolveEffort(" low ", "high"))
    }

    @Test
    fun omoGuardedSessionDerivesStrictApprovalAndRespectsExplicitOverride() = runBlocking {
        val tempRoot = Files.createTempDirectory("osmat-guarded-strict-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        val shell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws"))
        val recordedBodies = CopyOnWriteArrayList<JsonObject>()
        val turnCounter = AtomicInteger(0)
        val mockWire = startMockWireServer(recordedBodies) { _ ->
            if (turnCounter.getAndIncrement() % 2 == 0) {
                toolCallSse("tc_ls_${turnCounter.get()}", "exec_shell", """{"command":"echo guarded"}""")
            } else {
                textOnlySse("done")
            }
        }
        try {
            store.saveGatewayConfig(
                apiBaseUrl = "http://127.0.0.1:${mockWire.port}/v1",
                apiKey = "sk-test",
                defaultModel = "deepseek/deepseek-r1",
                wireProtocol = "chat_completions",
            )
            store.upsertSession(
                SecureConfigStore.StoredSessionRecord(
                    id = "sess-guarded",
                    title = "Guarded Session",
                    harnessMode = "omo-guarded",
                    effort = "high",
                ),
            )

            val runner = OnDeviceAgentRunner(null, PhoneDirectWireClient(), store, shell, null, null)
            val approvalCodes = Collections.synchronizedList(mutableListOf<String>())
            val events = Collections.synchronizedList(mutableListOf<Pair<String, String>>())

            // 1. Omitted harnessMode & permissionPolicy inherit omo-guarded and derive strict approval
            val sum1 = runner.runStreaming(
                params = OnDeviceAgentRunner.AgentRunParams(
                    runId = "run-guarded-1",
                    sessionId = "sess-guarded",
                    prompt = "Run echo",
                ),
                runControl = OnDeviceAgentRunner.AgentRunControl(
                    awaitApproval = { _, _, _, _, code, _, _ ->
                        approvalCodes.add(code)
                        AndroidRunRegistry.ApprovalDecision(approved = true, allowInSession = false)
                    },
                ),
            ) { ev, data -> events.add(ev to data) }
            assertTrue(sum1.ok)
            assertEquals(listOf("STRICT_MODE_APPROVAL"), approvalCodes)

            val runStart1 = events.first { it.first == "run_start" }.second
            assertEquals("omo-guarded", json.parseToJsonElement(runStart1).jsonObject["resolvedMode"]?.jsonPrimitive?.content)
            assertEquals("high", recordedBodies.first()["reasoning_effort"]?.jsonPrimitive?.content)
            assertTrue(
                "omo-guarded must expose full non-minimal tool catalog",
                recordedBodies.first()["tools"]!!.jsonArray.size >= 21,
            )

            // 2. Explicit permissionPolicy = "auto" overrides derived strict policy for safe shell command
            approvalCodes.clear()
            val sum2 = runner.runStreaming(
                params = OnDeviceAgentRunner.AgentRunParams(
                    runId = "run-guarded-2",
                    sessionId = "sess-guarded",
                    prompt = "Run echo with auto policy",
                    permissionPolicy = "auto",
                ),
                runControl = OnDeviceAgentRunner.AgentRunControl(
                    awaitApproval = { _, _, _, _, code, _, _ ->
                        approvalCodes.add(code)
                        AndroidRunRegistry.ApprovalDecision(approved = true, allowInSession = false)
                    },
                ),
            ) { _, _ -> }
            assertTrue(sum2.ok)
            assertTrue("Explicit auto policy should not prompt for benign exec_shell", approvalCodes.isEmpty())
        } finally {
            mockWire.close()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun loopbackStreamInheritsOmoDagAndEffortAllowsEmptyEffortClearAndPersistsNewSessionMode() {
        val tempRoot = Files.createTempDirectory("osmat-loopback-inherit-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        val recordedBodies = CopyOnWriteArrayList<JsonObject>()
        val mockWire = startMockWireServer(recordedBodies) { _ -> textOnlySse("ok") }
        try {
            store.saveGatewayConfig(
                apiBaseUrl = "http://127.0.0.1:${mockWire.port}/v1",
                apiKey = "sk-test",
                defaultModel = "deepseek/deepseek-r1",
                wireProtocol = "chat_completions",
            )
            store.upsertSession(
                SecureConfigStore.StoredSessionRecord(
                    id = "sess-dag",
                    title = "DAG Session",
                    harnessMode = "omo-dag",
                    effort = "high",
                ),
            )

            LoopbackControlServer(
                requestedPort = 0,
                assetLoader = { null },
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                authToken = "inherit-secret",
            ).use { server ->
                val port = server.start()
                val headers = mapOf("X-Osmat-Token" to "inherit-secret")

                // 1. Omitted harnessMode & effort on POST /v1/runs/stream inherit omo-dag + high effort
                val (s1, sse1) = rawPost(
                    port,
                    "/v1/runs/stream",
                    """{"sessionId":"sess-dag","prompt":"Follow up 1"}""",
                    headers,
                )
                assertEquals(200, s1)
                assertTrue(sse1.contains("\"resolvedMode\":\"omo-dag\""))
                assertEquals(1, recordedBodies.size)
                assertEquals("high", recordedBodies[0]["reasoning_effort"]?.jsonPrimitive?.content)
                assertTrue(recordedBodies[0]["tools"]!!.jsonArray.size >= 21)

                // 2. Explicit effort = "" clears stored effort for this turn without mutating session.effort
                val (s2, sse2) = rawPost(
                    port,
                    "/v1/runs/stream",
                    """{"sessionId":"sess-dag","prompt":"Follow up 2","effort":""}""",
                    headers,
                )
                assertEquals(200, s2)
                assertTrue(sse2.contains("\"resolvedMode\":\"omo-dag\""))
                assertEquals(2, recordedBodies.size)
                assertFalse(
                    "Explicit empty effort must clear reasoning_effort for that turn",
                    recordedBodies[1].containsKey("reasoning_effort"),
                )
                assertEquals("high", store.getSession("sess-dag")?.effort)

                // 3. Subsequent omitted effort inherits stored "high" again
                val (s3, _) = rawPost(
                    port,
                    "/v1/runs/stream",
                    """{"sessionId":"sess-dag","prompt":"Follow up 3"}""",
                    headers,
                )
                assertEquals(200, s3)
                assertEquals(3, recordedBodies.size)
                assertEquals("high", recordedBodies[2]["reasoning_effort"]?.jsonPrimitive?.content)

                // 4. New session created via POST /v1/runs/stream persists resolved harnessMode
                val (s4, sse4) = rawPost(
                    port,
                    "/v1/runs/stream",
                    """{"sessionId":"sess-brand-new","prompt":"Start guarded","harnessMode":"omo-guarded"}""",
                    headers,
                )
                assertEquals(200, s4)
                assertTrue(sse4.contains("\"resolvedMode\":\"omo-guarded\""))
                assertEquals("omo-guarded", store.getSession("sess-brand-new")?.harnessMode)
            }
        } finally {
            mockWire.close()
            tempRoot.deleteRecursively()
        }
    }

    private class MockWireServer(val port: Int, private val socket: ServerSocket, private val thread: Thread) : AutoCloseable {
        override fun close() {
            runCatching { socket.close() }
            runCatching { thread.join(2_000) }
        }
    }

    private fun startMockWireServer(
        recordedBodies: MutableList<JsonObject>,
        sseBuilder: (JsonObject) -> String,
    ): MockWireServer {
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val thread = Thread {
            while (!server.isClosed) {
                val client = try {
                    server.accept()
                } catch (_: Exception) {
                    break
                }
                client.use { sock ->
                    sock.soTimeout = 5_000
                    val reader = BufferedReader(InputStreamReader(sock.getInputStream(), StandardCharsets.UTF_8))
                    reader.readLine() ?: return@use
                    var contentLength = 0
                    while (true) {
                        val line = reader.readLine() ?: break
                        if (line.isEmpty()) break
                        if (line.startsWith("Content-Length:", ignoreCase = true)) {
                            contentLength = line.substringAfter(':').trim().toIntOrNull() ?: 0
                        }
                    }
                    val buf = CharArray(contentLength)
                    var read = 0
                    while (read < contentLength) {
                        val n = reader.read(buf, read, contentLength - read)
                        if (n <= 0) break
                        read += n
                    }
                    val bodyObj = json.parseToJsonElement(String(buf, 0, read)).jsonObject
                    recordedBodies.add(bodyObj)
                    val sse = sseBuilder(bodyObj)
                    val resp = buildString {
                        append("HTTP/1.1 200 OK\r\n")
                        append("Content-Type: text/event-stream; charset=utf-8\r\n")
                        append("Connection: close\r\n\r\n")
                        append(sse)
                    }
                    sock.getOutputStream().write(resp.toByteArray(StandardCharsets.UTF_8))
                    sock.getOutputStream().flush()
                }
            }
        }.apply { isDaemon = true; start() }
        return MockWireServer(server.localPort, server, thread)
    }

    private fun textOnlySse(text: String): String = buildString {
        append("""data: {"choices":[{"delta":{"content":"$text"},"finish_reason":null}]}""").append("\n\n")
        append("""data: {"choices":[{"delta":{},"finish_reason":"stop"}]}""").append("\n\n")
        append("data: [DONE]\n\n")
    }

    private fun toolCallSse(id: String, name: String, argsJson: String): String {
        val escapedArgs = argsJson.replace("\\", "\\\\").replace("\"", "\\\"")
        return buildString {
            append("""data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"$id","type":"function","function":{"name":"$name","arguments":"$escapedArgs"}}]},"finish_reason":null}]}""")
            append("\n\n")
            append("""data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}""").append("\n\n")
            append("data: [DONE]\n\n")
        }
    }

    private fun rawPost(
        port: Int,
        path: String,
        body: String,
        extraHeaders: Map<String, String> = emptyMap(),
    ): Pair<Int, String> {
        Socket().use { socket ->
            socket.connect(InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), 3_000)
            socket.soTimeout = 10_000
            val bytes = body.toByteArray(StandardCharsets.UTF_8)
            val req = buildString {
                append("POST ").append(path).append(" HTTP/1.1\r\n")
                append("Host: 127.0.0.1:").append(port).append("\r\n")
                append("Content-Type: application/json\r\n")
                append("Content-Length: ").append(bytes.size).append("\r\n")
                for ((k, v) in extraHeaders) append(k).append(": ").append(v).append("\r\n")
                append("Connection: close\r\n\r\n")
            }
            socket.getOutputStream().write(req.toByteArray(StandardCharsets.UTF_8))
            socket.getOutputStream().write(bytes)
            socket.getOutputStream().flush()
            val reader = BufferedReader(InputStreamReader(socket.getInputStream(), StandardCharsets.UTF_8))
            val statusLine = reader.readLine() ?: return 0 to ""
            val code = statusLine.split(' ').getOrNull(1)?.toIntOrNull() ?: 0
            while (true) {
                val line = reader.readLine() ?: break
                if (line.isEmpty()) break
            }
            return code to reader.readText()
        }
    }
}
