package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.magpie.MagpieCloudGatewayClient
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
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
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.URI
import java.nio.charset.StandardCharsets
import java.util.concurrent.atomic.AtomicReference

/**
 * JVM unit & loopback integration tests for Android Edge [MagpieCloudGatewayClient] & [SecureConfigStore].
 * Author: Tanner
 */
class MagpieCloudGatewayClientTest {

    @Test
    fun `validates HTTPS for public hosts & CF Access while permitting Tailnet and LAN HTTP`() {
        val httpsPublic = MagpieCloudGatewayClient.validateEndpoint("https://api.example.com/v1", hasCfAccess = true)
        assertNotNull(httpsPublic)
        assertEquals("https://api.example.com", httpsPublic!!.baseUrl)
        assertTrue(httpsPublic.isHttps)

        val tailnetHttp = MagpieCloudGatewayClient.validateEndpoint("http://100.64.0.42:3425/", hasCfAccess = false)
        assertNotNull(tailnetHttp)
        assertFalse(tailnetHttp!!.isHttps)

        assertNull(MagpieCloudGatewayClient.validateEndpoint("http://100.64.0.42:3425", hasCfAccess = true))
        assertNull(MagpieCloudGatewayClient.validateEndpoint("http://api.example.com:3425", hasCfAccess = false))
        assertNull(MagpieCloudGatewayClient.validateEndpoint("https://user:pass@api.example.com", hasCfAccess = false))
    }

    @Test
    fun `masks Magpie plugin secrets in public JSON and wipes secrets on origin change`() {
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
        store.saveMagpiePluginConfig(
            enabled = true,
            reusePrimaryEndpoint = false,
            baseUrl = "https://magpie-1.example.com",
            apiKey = "mp-android-secret-9988",
            cfClientId = "cf-client-1",
            cfClientSecret = "cf-secret-xyz",
            enabledMcpServers = listOf("web-search", "vision", "../bad"),
        )

        val client = MagpieCloudGatewayClient(store)
        val pub = client.publicConfigJson().toString()
        assertTrue(pub.contains("mp-a••••9988"))
        assertFalse(pub.contains("mp-android-secret-9988"))
        assertFalse(pub.contains("cf-secret-xyz"))
        assertFalse(pub.contains("../bad"))

        val afterMove = store.saveMagpiePluginConfig(baseUrl = "https://magpie-2.example.com")
        assertEquals("", afterMove.apiKey)
        assertEquals("", afterMove.cfClientSecret)
    }

    @Test
    fun `normalizes MCP tools list and call, preserves model metadata, blocks redirects, and downgrades held keys`() {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            server.createContext("/api/hello") { ex ->
                val b = """{"service":"magpie","version":"0.1.5568"}""".toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            server.createContext("/v1/models") { ex ->
                val hasPrices = ex.requestHeaders.getFirst("X-Magpie-Prices") == "1"
                val hasDrawers = ex.requestHeaders.getFirst("X-Magpie-Drawers") == "1"
                val payload = if (hasPrices && hasDrawers) {
                    """{"data":[{"id":"anthropic/claude-opus-4-6","owned_by":"anthropic","reasoning":true,"context_window":1000000,"magpie_price":{"input":5,"output":25}}]}"""
                } else {
                    """{"data":[]}"""
                }
                val b = payload.toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            server.createContext("/v1/magpie/limit") { ex ->
                val b = """{"full":false,"held":true,"daily_budget_usd":5}""".toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            server.createContext("/v1/magpie/quotas/cards") { ex ->
                val b = """{"error":{"code":"gateway_key_held","message":"Key held"}}""".toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(403, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            server.createContext("/v1/magpie/mcp/web-search") { ex ->
                val reqBody = ex.requestBody.bufferedReader(StandardCharsets.UTF_8).use { it.readText() }
                val resp = if ("tools/list" in reqBody) {
                    """{"jsonrpc":"2.0","id":"1","result":{"tools":[{"name":"search","description":"Web search"}]}}"""
                } else {
                    "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":\"1\",\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"ANDROID_MCP_OK\"}]}}\n\n"
                }
                val b = resp.toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            server.createContext("/v1/magpie/redirect-test") { ex ->
                ex.responseHeaders.add("Location", "http://169.254.169.254/latest")
                ex.sendResponseHeaders(302, -1); ex.close()
            }
            server.start()

            val base = "http://127.0.0.1:${server.address.port}"
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            store.saveGatewayConfig(apiBaseUrl = base, apiKey = "mp-test")
            store.saveMagpiePluginConfig(enabled = true, reusePrimaryEndpoint = true, enabledMcpServers = listOf("web-search"))
            val client = MagpieCloudGatewayClient(store)

            // 1. Metadata-preserving model probe
            val probeModels = client.probeModelsWithMetadata()
            assertTrue(probeModels.ok)
            val m0 = Json.parseToJsonElement(probeModels.bodyJson).jsonObject["data"]!!.jsonArray[0].jsonObject
            assertEquals("anthropic/claude-opus-4-6", m0["id"]!!.jsonPrimitive.content)
            assertEquals("1000000", m0["context_window"]!!.jsonPrimitive.content)

            // 2. Concurrent dashboard with 403 gateway_key_held auto-downgrade
            val dash = client.dashboard("24h")
            assertTrue(dash.ok)
            assertTrue(dash.heldKey)
            val dashObj = Json.parseToJsonElement(dash.bodyJson).jsonObject
            assertEquals("true", dashObj["heldKeyMode"]!!.jsonPrimitive.content)

            // 3. Normalized MCP tools/list & tools/call (SSE)
            val listed = client.listMcpTools("web-search")
            assertTrue(listed.ok)
            assertTrue(listed.bodyJson.contains("\"search\""))

            val called = client.callMcpTool("web-search", "search", buildJsonObject { put("q", "osmat") })
            assertTrue(called.ok)
            val callObj = Json.parseToJsonElement(called.bodyJson).jsonObject
            assertEquals("true", callObj["ok"]!!.jsonPrimitive.content)
            assertEquals("ANDROID_MCP_OK", callObj["contentText"]!!.jsonPrimitive.content)

            // 4. 3xx redirect blocked
            val redir = client.proxyJson("GET", "/v1/magpie/redirect-test")
            assertFalse(redir.ok)
            assertEquals("MAGPIE_REDIRECT_BLOCKED", redir.errorCode)
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `loopback POST models probe supports unsaved URL and key, saved-key fallback, v1 normalization, models array, and non-200 errors`() {
        assertEquals(
            "https://cpa.example.org",
            MagpieCloudGatewayClient.validateEndpoint("https://cpa.example.org/v1/models/")?.baseUrl,
        )
        assertEquals(
            "https://cpa.example.org",
            MagpieCloudGatewayClient.validateEndpoint("https://cpa.example.org/v1/chat/completions")?.baseUrl,
        )
        assertNull(MagpieCloudGatewayClient.validateEndpoint("http://127.0.0.1:3430"))
        assertTrue(MagpieCloudGatewayClient.isMaskedApiKeyPlaceholder("sk-s••••9988"))
        assertFalse(MagpieCloudGatewayClient.isMaskedApiKeyPlaceholder("sk-real-key-9988"))

        val lastAuth = AtomicReference<String?>("")
        val upstreamPrimary = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val upstreamModelsKey = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val upstream401 = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
        try {
            upstreamPrimary.createContext("/v1/models") { ex ->
                lastAuth.set(ex.requestHeaders.getFirst("Authorization"))
                val b = """{"data":[{"id":"openai/gpt-5.4","owned_by":"openai"},{"id":"text-embedding-3-small"}]}""".toByteArray()
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            upstreamModelsKey.createContext("/v1/models") { ex ->
                lastAuth.set(ex.requestHeaders.getFirst("Authorization"))
                val b = """{"models":[{"id":"anthropic/claude-sonnet-4-5","provider":"anthropic"},{"id":"whisper-1"}]}""".toByteArray()
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            upstream401.createContext("/v1/models") { ex ->
                val b = """{"error":{"message":"invalid key sk-leaked-android-secret rejected"}}""".toByteArray()
                ex.sendResponseHeaders(401, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            upstreamPrimary.start()
            upstreamModelsKey.start()
            upstream401.start()

            val primaryUrl = "http://127.0.0.1:${upstreamPrimary.address.port}"
            val secondaryUrl = "http://127.0.0.1:${upstreamModelsKey.address.port}"
            val authFailUrl = "http://127.0.0.1:${upstream401.address.port}"

            fun postProbe(port: Int, bodyJson: String): Pair<Int, String> {
                val conn = (URI("http://127.0.0.1:$port/v1/models/probe").toURL().openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json; charset=utf-8")
                    outputStream.use { it.write(bodyJson.toByteArray(StandardCharsets.UTF_8)) }
                }
                val code = conn.responseCode
                val text = (if (code in 200..299) conn.inputStream else conn.errorStream)
                    ?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
                conn.disconnect()
                return code to text
            }

            LoopbackControlServer(requestedPort = 0, configStore = store).use { loopback ->
                val port = loopback.start()

                // 1. Empty store + empty POST -> 400 MODEL_ENDPOINT_NOT_CONFIGURED
                val (emptyCode, emptyBody) = postProbe(port, "{}")
                assertEquals(400, emptyCode)
                assertTrue(emptyBody.contains("MODEL_ENDPOINT_NOT_CONFIGURED"))

                // 2. Unsaved URL (with trailing /v1/) + unsaved API key works immediately without saving!
                val (unsavedCode, unsavedBody) = postProbe(
                    port,
                    """{"baseUrl":"$primaryUrl/v1/","apiKey":"sk-unsaved-live-123"}""",
                )
                assertEquals(200, unsavedCode)
                val unsavedObj = Json.parseToJsonElement(unsavedBody).jsonObject
                assertEquals(true, unsavedObj["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(1, unsavedObj["count"]?.jsonPrimitive?.intOrNull)
                assertEquals("openai/gpt-5.4", unsavedObj["models"]!!.jsonArray[0].jsonObject["id"]!!.jsonPrimitive.content)
                assertEquals("Bearer sk-unsaved-live-123", lastAuth.get())

                // 3. Saved config + blank or masked key falls back to saved key on same origin
                store.saveGatewayConfig(apiBaseUrl = primaryUrl, apiKey = "sk-saved-android-9988")
                lastAuth.set(null)
                val (blankCode, _) = postProbe(port, """{"baseUrl":"$primaryUrl/v1/models"}""")
                assertEquals(200, blankCode)
                assertEquals("Bearer sk-saved-android-9988", lastAuth.get())

                lastAuth.set(null)
                val (maskedCode, _) = postProbe(port, """{"baseUrl":"$primaryUrl/v1","apiKey":"sk-s••••9988"}""")
                assertEquals(200, maskedCode)
                assertEquals("Bearer sk-saved-android-9988", lastAuth.get())

                // 4. clearApiKey=true disables saved-key fallback
                lastAuth.set("stale")
                val (clearedCode, _) = postProbe(port, """{"baseUrl":"$primaryUrl/v1","clearApiKey":true}""")
                assertEquals(200, clearedCode)
                assertNull(lastAuth.get())

                // 5. Cross-origin unsaved URL never leaks saved key and parses {models:[...]} filtering whisper
                lastAuth.set("stale")
                val (crossCode, crossBody) = postProbe(port, """{"baseUrl":"$secondaryUrl/v1"}""")
                assertEquals(200, crossCode)
                val crossObj = Json.parseToJsonElement(crossBody).jsonObject
                assertEquals(1, crossObj["count"]?.jsonPrimitive?.intOrNull)
                assertEquals("anthropic/claude-sonnet-4-5", crossObj["models"]!!.jsonArray[0].jsonObject["id"]!!.jsonPrimitive.content)
                assertNull(lastAuth.get())

                // 6. Upstream 401 -> 502 with upstreamStatus=401, clear message, and redacted secret
                val (authCode, authBody) = postProbe(
                    port,
                    """{"baseUrl":"$authFailUrl/v1","apiKey":"sk-leaked-android-secret"}""",
                )
                assertEquals(502, authCode)
                val authObj = Json.parseToJsonElement(authBody).jsonObject
                assertEquals(false, authObj["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(401, authObj["upstreamStatus"]?.jsonPrimitive?.intOrNull)
                val msg = authObj["message"]!!.jsonPrimitive.content
                assertTrue(msg.contains("HTTP 401"))
                assertFalse(msg.contains("sk-leaked-android-secret"))
                assertFalse(msg.contains("请先保存"))
            }
        } finally {
            upstreamPrimary.stop(0)
            upstreamModelsKey.stop(0)
            upstream401.stop(0)
        }
    }
}
