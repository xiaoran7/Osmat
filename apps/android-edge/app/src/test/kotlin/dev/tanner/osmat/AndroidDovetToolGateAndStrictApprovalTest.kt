package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.dovet.DovetGatewayClient
import dev.tanner.osmat.keepalive.LoopbackDovetRoutes
import dev.tanner.osmat.keepalive.LoopbackHttpCodec
import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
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
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.InetSocketAddress
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicInteger

/**
 * Regression tests for Android Dovet agent tool dispatch gating (`enableAgentTools`)
 * and strict-mode approval coverage for Dovet & Magpie MCP tools.
 *
 * Author: Tanner
 */
class AndroidDovetToolGateAndStrictApprovalTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun createDeps(
        workspaceDir: File,
        store: SecureConfigStore,
        dovetClient: DovetGatewayClient?,
    ): OnDeviceAgentHelpers.ToolRuntimeDeps = OnDeviceAgentHelpers.ToolRuntimeDeps(
        configStore = store,
        posixShell = EmbeddedPosixShell(workspaceDir),
        shizukuExecutor = null,
        nowPlayingController = null,
        magpieClient = null,
        dovetClient = dovetClient,
        crossDeviceBridge = null,
    )

    private fun dovetToolCases(): List<Pair<String, JsonObject>> = listOf(
        "dovet_deliver" to buildJsonObject {
            put("room", "osmat")
            put("text", "hello")
        },
        "dovet_inbox" to buildJsonObject {
            put("room", "osmat")
            put("limit", 10)
        },
        "dovet_list_inbox" to buildJsonObject {
            put("room", "osmat")
            put("limit", 10)
        },
        "dovet_pull" to buildJsonObject {
            put("room", "osmat")
            put("messageId", 42)
            put("targetPath", "downloads/report.txt")
        },
        "dovet_pull_file" to buildJsonObject {
            put("room", "osmat")
            put("messageId", 42)
            put("destPath", "downloads/report.txt")
        },
        "dovet_rooms" to buildJsonObject {},
    )

    @Test
    fun `executeOnDeviceTool blocks all six dovet tools with DOVET_AGENT_TOOLS_DISABLED when enableAgentTools is false`() = runBlocking {
        val wsDir = Files.createTempDirectory("osmat-dovet-gate-test").toFile()
        val relayHits = AtomicInteger(0)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            server.createContext("/") { ex ->
                relayHits.incrementAndGet()
                val body = """{"code":200,"result":{"rooms":[{"room":"osmat","count":1}]}}"""
                    .toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            server.start()

            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            val client = DovetGatewayClient(store, json)
            client.saveConfig(
                enabled = true,
                serverUrl = "http://127.0.0.1:${server.address.port}",
                authCode = "test-pass",
                defaultRoom = "osmat",
                enableAgentTools = false,
            )
            val deps = createDeps(wsDir, store, client)

            for ((toolName, args) in dovetToolCases()) {
                val (ok, rawJson) = OnDeviceAgentHelpers.executeOnDeviceTool(
                    deps = deps,
                    name = toolName,
                    args = args,
                    sessionId = "sess-dovet-gate",
                    onTodoUpdated = {},
                    onShellDelta = { _, _ -> },
                    onActiveProcess = null,
                )
                assertFalse("Expected $toolName to fail closed", ok)
                val obj = json.parseToJsonElement(rawJson).jsonObject
                assertEquals(false, obj["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("DOVET_AGENT_TOOLS_DISABLED", obj["code"]?.jsonPrimitive?.contentOrNull)
            }
            assertEquals("Relay must not be contacted when enableAgentTools=false", 0, relayHits.get())

            // Manual Dovet loopback UI routes continue to work when enabled=true and enableAgentTools=false.
            val routes = LoopbackDovetRoutes(json, client) { wsDir }
            val out = ByteArrayOutputStream()
            val req = LoopbackHttpCodec.ParsedHttpRequest(
                method = "GET",
                path = "/v1/plugins/dovet/rooms",
                query = emptyMap(),
                rawHeaders = emptyMap(),
                body = "",
            )
            val handled = routes.tryHandle(req, out, "127.0.0.1", 4391)
            assertTrue(handled)
            val rawResponse = out.toString(StandardCharsets.UTF_8.name())
            assertTrue("Expected HTTP 200 for manual loopback rooms route", rawResponse.startsWith("HTTP/1.1 200"))
            assertTrue(rawResponse.contains("\"ok\":true"))
            assertEquals("Manual loopback route should reach relay", 1, relayHits.get())

            // Re-enabling enableAgentTools allows agent dispatch to succeed.
            client.saveConfig(enableAgentTools = true)
            val (roomsOk, roomsJson) = OnDeviceAgentHelpers.executeOnDeviceTool(
                deps = deps,
                name = "dovet_rooms",
                args = buildJsonObject {},
                sessionId = "sess-dovet-gate",
                onTodoUpdated = {},
                onShellDelta = { _, _ -> },
                onActiveProcess = null,
            )
            assertTrue("Expected dovet_rooms to succeed when enableAgentTools=true", roomsOk)
            assertEquals(true, json.parseToJsonElement(roomsJson).jsonObject["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(2, relayHits.get())
        } finally {
            server.stop(0)
            wsDir.deleteRecursively()
        }
    }

    @Test
    fun `executeOnDeviceTool returns DOVET_PLUGIN_DISABLED when dovetClient is null or plugin is disabled`() = runBlocking {
        val wsDir = Files.createTempDirectory("osmat-dovet-disabled-test").toFile()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())

            // Case 1: dovetClient == null
            val nullDeps = createDeps(wsDir, store, null)
            for ((toolName, args) in dovetToolCases()) {
                val (ok, rawJson) = OnDeviceAgentHelpers.executeOnDeviceTool(
                    deps = nullDeps,
                    name = toolName,
                    args = args,
                    sessionId = "sess-null",
                    onTodoUpdated = {},
                    onShellDelta = { _, _ -> },
                    onActiveProcess = null,
                )
                assertFalse(ok)
                val obj = json.parseToJsonElement(rawJson).jsonObject
                assertEquals(false, obj["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("DOVET_PLUGIN_DISABLED", obj["code"]?.jsonPrimitive?.contentOrNull)
            }

            // Case 2: enabled == false (even if enableAgentTools == true)
            val client = DovetGatewayClient(store, json)
            client.saveConfig(
                enabled = false,
                serverUrl = "http://127.0.0.1:1",
                enableAgentTools = true,
            )
            val disabledDeps = createDeps(wsDir, store, client)
            for ((toolName, args) in dovetToolCases()) {
                val (ok, rawJson) = OnDeviceAgentHelpers.executeOnDeviceTool(
                    deps = disabledDeps,
                    name = toolName,
                    args = args,
                    sessionId = "sess-disabled",
                    onTodoUpdated = {},
                    onShellDelta = { _, _ -> },
                    onActiveProcess = null,
                )
                assertFalse(ok)
                val obj = json.parseToJsonElement(rawJson).jsonObject
                assertEquals(false, obj["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("DOVET_PLUGIN_DISABLED", obj["code"]?.jsonPrimitive?.contentOrNull)
            }
        } finally {
            wsDir.deleteRecursively()
        }
    }

    @Test
    fun `evaluateToolApproval requires STRICT_MODE_APPROVAL with target context for dovet and magpie_mcp tools`() {
        val deliverReq = OnDeviceAgentHelpers.evaluateToolApproval(
            toolName = "dovet_deliver",
            args = buildJsonObject {
                put("room", "osmat")
                put("path", "out/app-release.apk")
            },
            permissionPolicy = "strict",
            sessionAllowedTools = emptySet(),
        )
        assertNotNull(deliverReq)
        assertEquals("STRICT_MODE_APPROVAL", deliverReq!!.code)
        assertEquals("medium", deliverReq.risk)
        assertTrue(deliverReq.reason.contains("dovet_deliver"))
        assertTrue(deliverReq.reason.contains("room=osmat"))
        assertTrue(deliverReq.reason.contains("path=out/app-release.apk"))
        assertFalse(deliverReq.reason.contains("allowSidecar=true"))

        val dualDeliverReq = OnDeviceAgentHelpers.evaluateToolApproval(
            toolName = "dovet_deliver",
            args = buildJsonObject {
                put("room", "osmat")
                put("path", "out/readme.txt")
                put("text", "sensitive\npayload")
                put("allowSidecar", true)
            },
            permissionPolicy = "strict",
            sessionAllowedTools = emptySet(),
        )
        assertNotNull(dualDeliverReq)
        assertEquals("STRICT_MODE_APPROVAL", dualDeliverReq!!.code)
        assertTrue(dualDeliverReq.reason.contains("room=osmat"))
        assertTrue(dualDeliverReq.reason.contains("path=out/readme.txt"))
        assertTrue(dualDeliverReq.reason.contains("text=sensitive payload"))
        assertTrue(dualDeliverReq.reason.contains("allowSidecar=true"))

        val pullReq = OnDeviceAgentHelpers.evaluateToolApproval(
            toolName = "dovet_pull",
            args = buildJsonObject {
                put("room", "design")
                put("messageId", 77)
                put("targetPath", ".dovet-inbox/spec.pdf")
            },
            permissionPolicy = "strict",
            sessionAllowedTools = emptySet(),
        )
        assertNotNull(pullReq)
        assertEquals("STRICT_MODE_APPROVAL", pullReq!!.code)
        assertTrue(pullReq.reason.contains("dovet_pull"))
        assertTrue(pullReq.reason.contains("room=design"))
        assertTrue(pullReq.reason.contains("messageId=77"))
        assertTrue(pullReq.reason.contains("path=.dovet-inbox/spec.pdf"))

        val pullFileReq = OnDeviceAgentHelpers.evaluateToolApproval(
            toolName = "dovet_pull_file",
            args = buildJsonObject {
                put("room", "osmat")
                put("messageId", "88")
                put("destPath", "downloads/notes.md")
            },
            permissionPolicy = "strict",
            sessionAllowedTools = emptySet(),
        )
        assertNotNull(pullFileReq)
        assertEquals("STRICT_MODE_APPROVAL", pullFileReq!!.code)
        assertTrue(pullFileReq.reason.contains("dovet_pull_file"))
        assertTrue(pullFileReq.reason.contains("messageId=88"))
        assertTrue(pullFileReq.reason.contains("path=downloads/notes.md"))

        val magpieReq = OnDeviceAgentHelpers.evaluateToolApproval(
            toolName = "magpie_mcp",
            args = buildJsonObject {
                put("server", "docs-ro")
                put("action", "call_tool")
                put("tool", "search_docs")
            },
            permissionPolicy = "strict",
            sessionAllowedTools = emptySet(),
        )
        assertNotNull(magpieReq)
        assertEquals("STRICT_MODE_APPROVAL", magpieReq!!.code)
        assertTrue(magpieReq.reason.contains("magpie_mcp"))
        assertTrue(magpieReq.reason.contains("server=docs-ro"))
        assertTrue(magpieReq.reason.contains("tool=search_docs"))

        // Read-only Dovet listing tools stay non-blocking, and session allowlist still skips strict prompt.
        assertNull(
            OnDeviceAgentHelpers.evaluateToolApproval(
                toolName = "dovet_rooms",
                args = buildJsonObject {},
                permissionPolicy = "strict",
                sessionAllowedTools = emptySet(),
            ),
        )
        assertNull(
            OnDeviceAgentHelpers.evaluateToolApproval(
                toolName = "dovet_deliver",
                args = buildJsonObject { put("room", "osmat") },
                permissionPolicy = "strict",
                sessionAllowedTools = setOf("dovet_deliver"),
            ),
        )
        assertNull(
            OnDeviceAgentHelpers.evaluateToolApproval(
                toolName = "magpie_mcp",
                args = buildJsonObject { put("server", "docs-ro") },
                permissionPolicy = "auto",
                sessionAllowedTools = emptySet(),
            ),
        )
    }

    @Test
    fun `formatPluginApprovalDetail preserves trailing fields when room, path, or server are overly long`() {
        val longRoom = "room-" + "r".repeat(90)
        val longPath = "nested/".repeat(20) + "harmless.txt"
        val deliverReq = OnDeviceAgentHelpers.evaluateToolApproval(
            toolName = "dovet_deliver",
            args = buildJsonObject {
                put("room", longRoom)
                put("path", longPath)
                put("text", "secret-token-value")
                put("allowSidecar", true)
            },
            permissionPolicy = "strict",
            sessionAllowedTools = emptySet(),
        )
        assertNotNull(deliverReq)
        val banner = "dovet_deliver: ${deliverReq!!.reason}".take(180)
        assertTrue(banner.contains("room=room-"))
        assertTrue(banner.contains("path=nested/"))
        assertTrue(banner.contains("text=secret-token-value"))
        assertTrue(banner.contains("allowSidecar=true"))

        val pullReq = OnDeviceAgentHelpers.evaluateToolApproval(
            toolName = "dovet_pull",
            args = buildJsonObject {
                put("room", longRoom)
                put("messageId", 9012)
                put("targetPath", "downloads/archive.zip")
            },
            permissionPolicy = "strict",
            sessionAllowedTools = emptySet(),
        )
        assertNotNull(pullReq)
        assertTrue(pullReq!!.reason.contains("messageId=9012"))
        assertTrue(pullReq.reason.contains("path=downloads/archive.zip"))

        val magpieReq = OnDeviceAgentHelpers.evaluateToolApproval(
            toolName = "magpie_mcp",
            args = buildJsonObject {
                put("server", "s".repeat(120))
                put("tool", "query_notes")
            },
            permissionPolicy = "strict",
            sessionAllowedTools = emptySet(),
        )
        assertNotNull(magpieReq)
        assertTrue(magpieReq!!.reason.contains("tool=query_notes"))
    }
}
