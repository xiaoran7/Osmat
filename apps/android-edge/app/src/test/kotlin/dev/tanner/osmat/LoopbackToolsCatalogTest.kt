package dev.tanner.osmat

import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.nio.file.Files

/**
 * Verifies Android loopback `GET /v1/tools` live tool catalog behavior:
 * - Protected by [dev.tanner.osmat.keepalive.HttpOriginGuard] (token + Fetch Metadata).
 * - Reflects live Magpie MCP, Dovet, and PC control settings (21 base tools up to 28 total).
 * - Splits active (10 core) vs deferred tools in `pi-sovereign` mode and marks all active in `omo-*`.
 * - Restores session-activated tools via `sessionId`.
 *
 * Author: Tanner
 */
class LoopbackToolsCatalogTest {

    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun getToolsEnforcesOriginGuardAndReflectsLiveIntegrationsAndSessionState() {
        val tempRoot = Files.createTempDirectory("osmat-loopback-tools-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        try {
            val now = System.currentTimeMillis()
            store.upsertSession(
                SecureConfigStore.StoredSessionRecord(
                    id = "sess-activated",
                    title = "Tool search session",
                    updatedAt = now,
                    messages = listOf(
                        SecureConfigStore.StoredSessionMessage(
                            role = "user",
                            content = "Search workspace and fetch docs",
                            timestampMs = now - 2_000,
                            entryId = "u1",
                        ),
                        SecureConfigStore.StoredSessionMessage(
                            role = "tool_result",
                            toolName = "tool_search",
                            content = """{"activated":["grep_search","web_fetch"]}""",
                            isError = false,
                            timestampMs = now - 1_000,
                            entryId = "t1",
                        ),
                    ),
                ),
            )

            LoopbackControlServer(
                requestedPort = 0,
                assetLoader = { null },
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                authToken = "tools-secret",
            ).use { server ->
                val port = server.start()
                val authHeaders = mapOf("X-Osmat-Token" to "tools-secret")

                // 1. HttpOriginGuard rejects missing token and cross-site Fetch Metadata
                val (unauthStatus, _) = rawGet(port, "/v1/tools")
                assertEquals(401, unauthStatus)

                val (crossSiteStatus, _) = rawGet(
                    port,
                    "/v1/tools",
                    authHeaders + ("Sec-Fetch-Site" to "cross-site"),
                )
                assertEquals(403, crossSiteStatus)

                // 2. All optional integrations disabled -> 21 base tools, 10 active + 11 deferred
                server.crossDeviceBridge.updateConfig(buildJsonObject { put("enablePcControlTools", false) })
                store.saveMagpiePluginConfig(enabled = false, reusePrimaryEndpoint = true, enabledMcpServers = emptyList())
                server.dovetClient.saveConfig(enabled = false, enableAgentTools = false)

                val (baseStatus, baseBody) = rawGet(port, "/v1/tools", authHeaders)
                assertEquals(200, baseStatus)
                val baseObj = json.parseToJsonElement(baseBody).jsonObject
                assertEquals(true, baseObj["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("pi-sovereign", baseObj["harnessMode"]?.jsonPrimitive?.content)

                val baseRegistered = baseObj["registeredTools"]!!.jsonArray.map { it.jsonObject["name"]!!.jsonPrimitive.content }
                val baseActive = baseObj["activeToolNames"]!!.jsonArray.map { it.jsonPrimitive.content }
                val baseDeferred = baseObj["deferredToolNames"]!!.jsonArray.map { it.jsonPrimitive.content }

                assertEquals(21, baseRegistered.size)
                assertEquals(10, baseActive.size)
                assertEquals(11, baseDeferred.size)
                assertTrue(baseRegistered.contains("tool_search"))
                assertTrue(baseRegistered.contains("context_checkpoint"))
                assertTrue(baseActive.contains("tool_search"))
                assertTrue(baseActive.contains("context_checkpoint"))
                assertFalse(baseRegistered.contains("magpie_mcp"))
                assertFalse(baseRegistered.contains("dovet_deliver"))
                assertFalse(baseRegistered.contains("pc_control"))
                assertFalse(baseRegistered.contains("pc_list_devices"))
                assertTrue(baseObj["registeredTools"]!!.jsonArray.all { it.jsonObject["description"]!!.jsonPrimitive.content.isNotBlank() })

                // 3. Session-activated tools move from deferred to active when sessionId is passed
                val (sessStatus, sessBody) = rawGet(port, "/v1/tools?sessionId=sess-activated&harnessMode=pi-sovereign", authHeaders)
                assertEquals(200, sessStatus)
                val sessObj = json.parseToJsonElement(sessBody).jsonObject
                val sessActive = sessObj["activeToolNames"]!!.jsonArray.map { it.jsonPrimitive.content }
                val sessDeferred = sessObj["deferredToolNames"]!!.jsonArray.map { it.jsonPrimitive.content }
                assertEquals(12, sessActive.size)
                assertEquals(9, sessDeferred.size)
                assertTrue(sessActive.contains("grep_search"))
                assertTrue(sessActive.contains("web_fetch"))
                assertFalse(sessDeferred.contains("grep_search"))
                assertFalse(sessDeferred.contains("web_fetch"))

                // 4. Enable Magpie MCP (+1), Dovet (+4), and PC control (+2) -> 28 total tools
                store.saveMagpiePluginConfig(
                    enabled = true,
                    reusePrimaryEndpoint = false,
                    baseUrl = "https://magpie.example.test",
                    enabledMcpServers = listOf("github"),
                )
                server.dovetClient.saveConfig(enabled = true, enableAgentTools = true)
                server.crossDeviceBridge.updateConfig(buildJsonObject { put("enablePcControlTools", true) })

                val (fullStatus, fullBody) = rawGet(port, "/v1/tools", authHeaders)
                assertEquals(200, fullStatus)
                val fullObj = json.parseToJsonElement(fullBody).jsonObject
                val fullRegistered = fullObj["registeredTools"]!!.jsonArray.map { it.jsonObject["name"]!!.jsonPrimitive.content }
                val fullActive = fullObj["activeToolNames"]!!.jsonArray.map { it.jsonPrimitive.content }
                val fullDeferred = fullObj["deferredToolNames"]!!.jsonArray.map { it.jsonPrimitive.content }

                assertEquals(28, fullRegistered.size)
                assertEquals(10, fullActive.size)
                assertEquals(18, fullDeferred.size)
                assertTrue(fullRegistered.containsAll(listOf("magpie_mcp", "dovet_deliver", "dovet_inbox", "dovet_pull", "dovet_rooms", "pc_list_devices", "pc_control")))

                // 5. omo-guarded mode activates all 28 registered tools with zero deferred
                val (omoStatus, omoBody) = rawGet(port, "/v1/tools?harnessMode=omo-guarded", authHeaders)
                assertEquals(200, omoStatus)
                val omoObj = json.parseToJsonElement(omoBody).jsonObject
                assertEquals("omo-guarded", omoObj["harnessMode"]?.jsonPrimitive?.content)
                assertEquals(28, omoObj["activeToolNames"]!!.jsonArray.size)
                assertEquals(0, omoObj["deferredToolNames"]!!.jsonArray.size)

                // 6. GET /v1/tools?sessionId=... inherits stored session harnessMode when query omits harnessMode
                store.upsertSession(
                    SecureConfigStore.StoredSessionRecord(
                        id = "sess-guarded",
                        title = "Guarded session",
                        harnessMode = "omo-guarded",
                        updatedAt = now + 1_000,
                    ),
                )
                val (inheritedStatus, inheritedBody) = rawGet(port, "/v1/tools?sessionId=sess-guarded", authHeaders)
                assertEquals(200, inheritedStatus)
                val inheritedObj = json.parseToJsonElement(inheritedBody).jsonObject
                assertEquals("omo-guarded", inheritedObj["harnessMode"]?.jsonPrimitive?.content)
                assertEquals(28, inheritedObj["activeToolNames"]!!.jsonArray.size)
                assertEquals(0, inheritedObj["deferredToolNames"]!!.jsonArray.size)

                // 7. Explicit harnessMode query parameter overrides stored session harnessMode
                val (overrideStatus, overrideBody) = rawGet(
                    port,
                    "/v1/tools?sessionId=sess-guarded&harnessMode=pi-sovereign",
                    authHeaders,
                )
                assertEquals(200, overrideStatus)
                val overrideObj = json.parseToJsonElement(overrideBody).jsonObject
                assertEquals("pi-sovereign", overrideObj["harnessMode"]?.jsonPrimitive?.content)
                assertEquals(10, overrideObj["activeToolNames"]!!.jsonArray.size)
                assertEquals(18, overrideObj["deferredToolNames"]!!.jsonArray.size)
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    private fun rawGet(port: Int, pathAndQuery: String, extraHeaders: Map<String, String> = emptyMap()): Pair<Int, String> {
        Socket().use { socket ->
            socket.connect(InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), 3_000)
            socket.soTimeout = 5_000
            val req = buildString {
                append("GET ").append(pathAndQuery).append(" HTTP/1.1\r\n")
                append("Host: 127.0.0.1:").append(port).append("\r\n")
                for ((k, v) in extraHeaders) append(k).append(": ").append(v).append("\r\n")
                append("Connection: close\r\n\r\n")
            }
            socket.getOutputStream().write(req.toByteArray(StandardCharsets.UTF_8))
            socket.getOutputStream().flush()
            val reader = BufferedReader(InputStreamReader(socket.getInputStream(), StandardCharsets.UTF_8))
            val statusLine = reader.readLine() ?: return 0 to ""
            val code = statusLine.split(' ').getOrNull(1)?.toIntOrNull() ?: 0
            while (true) {
                val line = reader.readLine() ?: break
                if (line.isEmpty()) break
            }
            val body = reader.readText()
            return code to body
        }
    }
}
