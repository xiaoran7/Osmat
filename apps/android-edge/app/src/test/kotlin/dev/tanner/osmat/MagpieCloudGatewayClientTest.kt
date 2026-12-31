package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.magpie.MagpieCloudGatewayClient
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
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
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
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
                val reqId = Json.parseToJsonElement(reqBody).jsonObject["id"]?.jsonPrimitive?.content ?: "1"
                val resp = if ("tools/list" in reqBody) {
                    """{"jsonrpc":"2.0","id":"$reqId","result":{"tools":[{"name":"search","description":"Web search"}]}}"""
                } else {
                    "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":\"$reqId\",\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"ANDROID_MCP_OK\"}]}}\n\n"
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
            "https://cpa.example.com",
            MagpieCloudGatewayClient.validateEndpoint("https://cpa.example.com/v1/models/")?.baseUrl,
        )
        assertEquals(
            "https://cpa.example.com",
            MagpieCloudGatewayClient.validateEndpoint("https://cpa.example.com/v1/chat/completions")?.baseUrl,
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

    private fun httpRequest(port: Int, method: String, path: String, bodyJson: String? = null): Pair<Int, String> {
        val conn = (URI("http://127.0.0.1:$port$path").toURL().openConnection() as HttpURLConnection).apply {
            requestMethod = method
            if (bodyJson != null) {
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
                outputStream.use { it.write(bodyJson.toByteArray(StandardCharsets.UTF_8)) }
            }
        }
        val code = conn.responseCode
        val text = (if (code in 200..299) conn.inputStream else conn.errorStream)
            ?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
        conn.disconnect()
        return code to text
    }

    @Test
    fun `enforces disabled plugin 403 gate and MCP server allowlist 403 gate with zero upstream traffic`() {
        val upstreamHits = AtomicInteger(0)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            server.createContext("/") { ex ->
                upstreamHits.incrementAndGet()
                val path = ex.requestURI.path
                val payload = when {
                    path == "/api/hello" -> """{"service":"magpie","version":"0.1.5568"}"""
                    path == "/v1/magpie/mcp/web-search" -> {
                        val reqBody = ex.requestBody.bufferedReader(StandardCharsets.UTF_8).use { it.readText() }
                        val id = Json.parseToJsonElement(reqBody).jsonObject.getValue("id")
                        if ("tools/list" in reqBody) {
                            """{"jsonrpc":"2.0","id":$id,"result":{"tools":[{"name":"search"}]}}"""
                        } else {
                            """{"jsonrpc":"2.0","id":$id,"result":{"content":[{"type":"text","text":"ALLOWED_OK"}]}}"""
                        }
                    }
                    else -> """{"ok":true,"data":[]}"""
                }
                val b = payload.toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            server.start()

            val base = "http://127.0.0.1:${server.address.port}"
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            store.saveGatewayConfig(apiBaseUrl = base, apiKey = "mp-test")
            store.saveMagpiePluginConfig(enabled = false, reusePrimaryEndpoint = true, enabledMcpServers = listOf("web-search"))

            // Direct client.dashboard() guard returns 403 MAGPIE_PLUGIN_DISABLED with zero upstream hits
            val directDash = MagpieCloudGatewayClient(store).dashboard("24h")
            assertFalse(directDash.ok)
            assertEquals(403, directDash.status)
            assertEquals("MAGPIE_PLUGIN_DISABLED", directDash.errorCode)
            assertEquals(0, upstreamHits.get())

            LoopbackControlServer(requestedPort = 0, configStore = store).use { loopback ->
                val port = loopback.start()

                // Proxy routes return 403 MAGPIE_PLUGIN_DISABLED and make zero upstream calls
                val disabledGets = listOf(
                    "/v1/plugins/magpie/dashboard?window=24h",
                    "/v1/plugins/magpie/models",
                    "/v1/plugins/magpie/quotas",
                    "/v1/plugins/magpie/usage?window=24h",
                    "/v1/plugins/magpie/limit",
                )
                for (path in disabledGets) {
                    val (code, body) = httpRequest(port, "GET", path)
                    assertEquals("Expected 403 for $path", 403, code)
                    assertTrue(body.contains("MAGPIE_PLUGIN_DISABLED"))
                }
                val (mcpToolsCode, mcpToolsBody) = httpRequest(port, "POST", "/v1/plugins/magpie/mcp/tools", """{"server":"web-search"}""")
                assertEquals(403, mcpToolsCode)
                assertTrue(mcpToolsBody.contains("MAGPIE_PLUGIN_DISABLED"))

                val (mcpCallCode, mcpCallBody) = httpRequest(port, "POST", "/v1/plugins/magpie/mcp/call", """{"server":"web-search","tool":"search"}""")
                assertEquals(403, mcpCallCode)
                assertTrue(mcpCallBody.contains("MAGPIE_PLUGIN_DISABLED"))
                assertEquals(0, upstreamHits.get())

                // /config remains accessible while disabled; /probe requires an explicit draft baseUrl
                val (cfgCode, _) = httpRequest(port, "GET", "/v1/plugins/magpie/config")
                assertEquals(200, cfgCode)
                val (emptyProbeCode, emptyProbeBody) = httpRequest(port, "POST", "/v1/plugins/magpie/probe", "{}")
                assertEquals(403, emptyProbeCode)
                assertTrue(emptyProbeBody.contains("MAGPIE_PLUGIN_DISABLED"))
                assertEquals(0, upstreamHits.get())
                val (probeCode, probeBody) = httpRequest(port, "POST", "/v1/plugins/magpie/probe", """{"baseUrl":"http://127.0.0.1:${server.address.port}"}""")
                assertEquals(200, probeCode)
                assertTrue(probeBody.contains("\"ok\":true"))

                // Enable plugin and verify MCP allowlist gate
                val (enCode, _) = httpRequest(port, "PUT", "/v1/plugins/magpie/config", """{"enabled":true,"enabledMcpServers":["web-search"]}""")
                assertEquals(200, enCode)
                upstreamHits.set(0)

                val (unlistedToolsCode, unlistedToolsBody) = httpRequest(port, "POST", "/v1/plugins/magpie/mcp/tools", """{"server":"secret-mcp"}""")
                assertEquals(403, unlistedToolsCode)
                assertTrue(unlistedToolsBody.contains("MAGPIE_MCP_SERVER_NOT_ENABLED"))

                val (unlistedCallCode, unlistedCallBody) = httpRequest(port, "POST", "/v1/plugins/magpie/mcp/call", """{"server":"secret-mcp","tool":"run"}""")
                assertEquals(403, unlistedCallCode)
                assertTrue(unlistedCallBody.contains("MAGPIE_MCP_SERVER_NOT_ENABLED"))
                assertEquals(0, upstreamHits.get())

                val (allowedToolsCode, allowedToolsBody) = httpRequest(port, "POST", "/v1/plugins/magpie/mcp/tools", """{"server":"web-search"}""")
                assertEquals(200, allowedToolsCode)
                assertTrue(allowedToolsBody.contains("\"search\""))

                val (allowedCallCode, allowedCallBody) = httpRequest(port, "POST", "/v1/plugins/magpie/mcp/call", """{"server":"web-search","tool":"search"}""")
                assertEquals(200, allowedCallCode)
                assertTrue(allowedCallBody.contains("ALLOWED_OK"))
            }
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `wipes apiKey, cfClientSecret, and cfClientId before storing new URL when switching from reusePrimaryEndpoint to Tailnet HTTP`() {
        val opLog = Collections.synchronizedList(mutableListOf<String>())
        val recordingMap = object : LinkedHashMap<String, String>() {
            override fun put(key: String, value: String): String? {
                opLog.add("put:$key")
                return super.put(key, value)
            }

            override fun remove(key: String): String? {
                opLog.add("remove:$key")
                return super.remove(key)
            }
        }
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), backingMap = recordingMap)
        store.saveGatewayConfig(apiBaseUrl = "https://primary.example.com", apiKey = "sk-primary-secret")
        store.saveMagpiePluginConfig(
            enabled = true,
            reusePrimaryEndpoint = true,
            baseUrl = "",
            apiKey = "mp-old-secret",
            cfClientId = "cf-old-id",
            cfClientSecret = "cf-old-secret",
        )
        opLog.clear()

        val switched = store.saveMagpiePluginConfig(
            reusePrimaryEndpoint = false,
            baseUrl = "http://100.64.0.42:3425",
        )
        assertEquals(false, switched.reusePrimaryEndpoint)
        assertEquals("http://100.64.0.42:3425", switched.baseUrl)
        assertEquals("", switched.apiKey)
        assertEquals("", switched.cfClientSecret)
        assertEquals("", switched.cfClientId)

        val baseUrlIdx = opLog.indexOf("put:magpie_plugin_base_url")
        val wipeApiKeyIdx = opLog.indexOf("remove:magpie_plugin_api_key")
        val wipeCfSecIdx = opLog.indexOf("remove:magpie_plugin_cf_secret")
        val wipeCfIdIdx = opLog.indexOf("remove:magpie_plugin_cf_id")
        assertTrue("baseUrl should be written", baseUrlIdx >= 0)
        assertTrue("apiKey must be wiped before baseUrl", wipeApiKeyIdx in 0 until baseUrlIdx)
        assertTrue("cfClientSecret must be wiped before baseUrl", wipeCfSecIdx in 0 until baseUrlIdx)
        assertTrue("cfClientId must be wiped before baseUrl", wipeCfIdIdx in 0 until baseUrlIdx)

        // Tailnet HTTP endpoint now passes validation because cfClientId and cfClientSecret were both wiped
        val validated = MagpieCloudGatewayClient.validateEndpoint(
            switched.baseUrl,
            hasCfAccess = switched.cfClientId.isNotBlank() || switched.cfClientSecret.isNotBlank(),
        )
        assertNotNull(validated)
        assertEquals("http://100.64.0.42:3425", validated!!.baseUrl)
    }

    @Test
    fun `normalizes limit and usage 24h and 7d series, surfaces MCP isError as 502, and rejects 512 KiB overflow`() {
        val now = Instant.now().truncatedTo(ChronoUnit.DAYS)
        val todayIso = now.toString()
        val threeDaysAgoIso = now.minus(3, ChronoUnit.DAYS).toString()
        val tenDaysAgoIso = now.minus(10, ChronoUnit.DAYS).toString()
        val exact512KiB = ("{\"p\":\"" + "a".repeat(512 * 1024 - 8) + "\"}").toByteArray(StandardCharsets.UTF_8)
        assertEquals(512 * 1024, exact512KiB.size)
        val over512KiB = ("{\"p\":\"" + "b".repeat(512 * 1024) + "\"}").toByteArray(StandardCharsets.UTF_8)

        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            server.createContext("/v1/magpie/limit") { ex ->
                val b = """{"full":true,"held":false,"label":"prod-key","rpm_limit":60,"tpm_limit":120000,"daily_budget_usd":10.5,"daily_spent_usd":2.25,"monthly_budget_usd":200,"monthly_spent_usd":45.5,"allowed_models":["anthropic/claude-opus-4-6","openai/gpt-5.4"]}"""
                    .toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            server.createContext("/v1/magpie/usage") { ex ->
                val payload = """{
                  "series": [
                    {"time":"$tenDaysAgoIso","calls":10,"input":1000,"output":500,"cache_read":0,"cache_write":0,"cost":0.5,"errors":1,"by":{"model":{"old-model":{"calls":10,"tokens":1500,"cost":0.5}},"provider":{"legacy":{"calls":10,"tokens":1500,"cost":0.5}}}},
                    {"time":"$threeDaysAgoIso","calls":5,"input":400,"output":200,"cache_read":100,"cache_write":50,"cost":0.3,"errors":0,"by":{"model":{"gpt-5.4":{"calls":5,"tokens":750,"cost":0.3}},"provider":{"openai":{"calls":5,"tokens":750,"cost":0.3}}}},
                    {"time":"$todayIso","calls":3,"input":300,"output":150,"cache_read":50,"cache_write":25,"cost":0.2,"errors":0,"by":{"model":{"claude-opus-4-6":{"calls":3,"tokens":525,"cost":0.2}},"provider":{"anthropic":{"calls":3,"tokens":525,"cost":0.2}},"account":{"acct-a":{"calls":3,"tokens":525,"cost":0.2}}}}
                  ],
                  "by_account": {"acct-a": {"requests": 8, "input_tokens": 700, "output_tokens": 350, "cost_usd": 0.5}}
                }"""
                val b = payload.toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            server.createContext("/v1/magpie/mcp/err-tool") { ex ->
                val reqBody = ex.requestBody.bufferedReader(StandardCharsets.UTF_8).use { it.readText() }
                val id = Json.parseToJsonElement(reqBody).jsonObject.getValue("id")
                val b = """{"jsonrpc":"2.0","id":$id,"result":{"isError":true,"content":[{"type":"text","text":"MCP_TOOL_BOOM"}]}}"""
                    .toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            server.createContext("/v1/magpie/exact-limit") { ex ->
                ex.sendResponseHeaders(200, exact512KiB.size.toLong()); ex.responseBody.use { it.write(exact512KiB) }
            }
            server.createContext("/v1/magpie/overflow") { ex ->
                ex.sendResponseHeaders(200, over512KiB.size.toLong()); ex.responseBody.use { it.write(over512KiB) }
            }
            server.createContext("/") { ex ->
                val b = """{"ok":true}""".toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            server.start()

            val base = "http://127.0.0.1:${server.address.port}"
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            store.saveGatewayConfig(apiBaseUrl = base, apiKey = "mp-test")
            store.saveMagpiePluginConfig(enabled = true, reusePrimaryEndpoint = true, enabledMcpServers = listOf("err-tool"))
            val client = MagpieCloudGatewayClient(store)

            // 1. Normalized camelCase /limit
            val lim = Json.parseToJsonElement(client.getKeyLimit().bodyJson).jsonObject
            assertEquals(60L, lim["rpmLimit"]?.jsonPrimitive?.longOrNull)
            assertEquals(120000L, lim["tpmLimit"]?.jsonPrimitive?.longOrNull)
            assertEquals(10.5, lim["dailyBudgetUsd"]?.jsonPrimitive?.doubleOrNull!!, 1e-6)
            assertEquals(2.25, lim["dailySpentUsd"]?.jsonPrimitive?.doubleOrNull!!, 1e-6)
            assertEquals(200L, lim["monthlyBudgetUsd"]?.jsonPrimitive?.longOrNull)
            assertEquals(45.5, lim["monthlySpentUsd"]?.jsonPrimitive?.doubleOrNull!!, 1e-6)
            assertEquals(2, lim["allowedModels"]?.jsonArray?.size)

            // 2. Normalized 24h & 7d /usage and /dashboard
            val u24 = Json.parseToJsonElement(client.getUsage("24h").bodyJson).jsonObject
            assertEquals(3L, u24["requests"]?.jsonPrimitive?.longOrNull)
            assertEquals(525L, u24["totalTokens"]?.jsonPrimitive?.longOrNull)
            assertEquals("claude-opus-4-6", u24["byModel"]!!.jsonArray[0].jsonObject["key"]!!.jsonPrimitive.content)
            assertEquals("anthropic", u24["byProvider"]!!.jsonArray[0].jsonObject["key"]!!.jsonPrimitive.content)
            assertEquals("acct-a", u24["byAccount"]!!.jsonArray[0].jsonObject["key"]!!.jsonPrimitive.content)

            val dash7d = Json.parseToJsonElement(client.dashboard("7d").bodyJson).jsonObject
            val u7 = dash7d["usage"]!!.jsonObject
            assertEquals(8L, u7["requests"]?.jsonPrimitive?.longOrNull)
            assertEquals(1125L, u7["totalTokens"]?.jsonPrimitive?.longOrNull)
            assertEquals(2, u7["byModel"]!!.jsonArray.size)
            assertEquals("gpt-5.4", u7["byModel"]!!.jsonArray[0].jsonObject["key"]!!.jsonPrimitive.content)
            assertEquals(60L, dash7d["limit"]!!.jsonObject["rpmLimit"]?.jsonPrimitive?.longOrNull)

            // 3. MCP result.isError == true -> ok=false, HTTP 502
            val errCall = client.callMcpTool("err-tool", "explode", buildJsonObject {})
            assertFalse(errCall.ok)
            assertEquals(502, errCall.status)
            val errObj = Json.parseToJsonElement(errCall.bodyJson).jsonObject
            assertEquals(false, errObj["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("MCP_TOOL_BOOM", errObj["error"]?.jsonPrimitive?.content)

            // 4. Exact 512 KiB succeeds, > 512 KiB returns 502 MAGPIE_PAYLOAD_TOO_LARGE
            val exactRes = client.proxyJson("GET", "/v1/magpie/exact-limit")
            assertTrue(exactRes.ok)
            assertEquals(200, exactRes.status)

            val overflowRes = client.proxyJson("GET", "/v1/magpie/overflow")
            assertFalse(overflowRes.ok)
            assertEquals(502, overflowRes.status)
            assertEquals("MAGPIE_PAYLOAD_TOO_LARGE", overflowRes.errorCode)
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `fans out 10 dashboard endpoints concurrently on 10 threads and enforces 8s TTL single-flight cache with invalidation`() {
        val active = AtomicInteger(0)
        val maxConcurrent = AtomicInteger(0)
        val upstreamHits = AtomicInteger(0)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val serverPool = Executors.newCachedThreadPool()
        server.executor = serverPool
        try {
            server.createContext("/") { ex ->
                upstreamHits.incrementAndGet()
                val cur = active.incrementAndGet()
                maxConcurrent.accumulateAndGet(cur, Math::max)
                try {
                    if (ex.requestURI.path != "/v1/magpie/quotas/refresh") Thread.sleep(180)
                    val b = """{"ok":true}""".toByteArray(StandardCharsets.UTF_8)
                    ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
                } finally {
                    active.decrementAndGet()
                }
            }
            server.start()

            val base = "http://127.0.0.1:${server.address.port}"
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            store.saveGatewayConfig(apiBaseUrl = base, apiKey = "mp-test")
            store.saveMagpiePluginConfig(enabled = true, reusePrimaryEndpoint = true)

            LoopbackControlServer(requestedPort = 0, configStore = store).use { loopback ->
                val port = loopback.start()

                // 1. Single-flight + 10-thread fan-out: 4 concurrent callers trigger only 1 batch of 10 calls
                val startLatch = CountDownLatch(1)
                val callerPool = Executors.newFixedThreadPool(4)
                val t0 = System.nanoTime()
                val futs = (1..4).map {
                    callerPool.submit<Pair<Int, String>> {
                        startLatch.await(2, TimeUnit.SECONDS)
                        httpRequest(port, "GET", "/v1/plugins/magpie/dashboard?window=24h")
                    }
                }
                startLatch.countDown()
                for (f in futs) {
                    val (code, body) = f.get(5, TimeUnit.SECONDS)
                    assertEquals(200, code)
                    assertTrue(body.contains("\"ok\":true"))
                }
                val firstElapsedMs = (System.nanoTime() - t0) / 1_000_000L
                callerPool.shutdown()

                assertEquals("4 concurrent callers should coalesce into 10 upstream hits", 10, upstreamHits.get())
                assertTrue("All 10 endpoints should run in parallel (observed max=$maxConcurrent)", maxConcurrent.get() >= 10)
                assertTrue("10 parallel 180ms calls should finish well under 1s (was ${firstElapsedMs}ms)", firstElapsedMs < 1_000L)

                // 2. Sequential repeat within 8s TTL hits cache (0 extra upstream calls)
                val (cachedCode, _) = httpRequest(port, "GET", "/v1/plugins/magpie/dashboard?window=24h")
                assertEquals(200, cachedCode)
                assertEquals(10, upstreamHits.get())

                // 3. refresh=1 bypasses cache
                val (refreshCode, _) = httpRequest(port, "GET", "/v1/plugins/magpie/dashboard?window=24h&refresh=1")
                assertEquals(200, refreshCode)
                assertEquals(20, upstreamHits.get())

                // 4. /config write invalidates cache
                val (cfgCode, _) = httpRequest(port, "PUT", "/v1/plugins/magpie/config", """{"pinnedAccount":"acct-1"}""")
                assertEquals(200, cfgCode)
                val (afterCfgCode, _) = httpRequest(port, "GET", "/v1/plugins/magpie/dashboard?window=24h")
                assertEquals(200, afterCfgCode)
                assertEquals(30, upstreamHits.get())

                // 5. /quotas/refresh invalidates cache
                val (qRefCode, _) = httpRequest(port, "POST", "/v1/plugins/magpie/quotas/refresh", "{}")
                assertEquals(200, qRefCode)
                val hitsAfterQuotaRefresh = upstreamHits.get()
                val (afterQuotaCode, _) = httpRequest(port, "GET", "/v1/plugins/magpie/dashboard?window=24h")
                assertEquals(200, afterQuotaCode)
                assertEquals(hitsAfterQuotaRefresh + 10, upstreamHits.get())
            }
        } finally {
            server.stop(0)
            serverPool.shutdownNow()
        }
    }

    @Test
    fun `isolates disabled plugin probes, omits CF headers on HTTP probes, wipes secrets and cache on primary origin change, and honors probe flags`() {
        val lastAuth = AtomicReference<String?>(null)
        val lastXApiKey = AtomicReference<String?>(null)
        val lastCfId = AtomicReference<String?>(null)
        val lastCfSec = AtomicReference<String?>(null)
        val hits = AtomicInteger(0)
        val srv1 = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val srv2 = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            srv1.createContext("/") { ex ->
                hits.incrementAndGet()
                lastAuth.set(ex.requestHeaders.getFirst("Authorization"))
                lastXApiKey.set(ex.requestHeaders.getFirst("x-api-key"))
                lastCfId.set(ex.requestHeaders.getFirst("CF-Access-Client-Id"))
                lastCfSec.set(ex.requestHeaders.getFirst("CF-Access-Client-Secret"))
                val b = """{"ok":true,"data":[{"id":"openai/gpt-5.4"}]}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            srv2.createContext("/") { ex ->
                val b = """{"ok":true,"service":"magpie-2"}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            srv1.start(); srv2.start()
            val url1 = "http://127.0.0.1:${srv1.address.port}"
            val url2 = "http://127.0.0.1:${srv2.address.port}"

            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            store.saveGatewayConfig(apiBaseUrl = "", apiKey = "sk-orphan-primary")
            store.saveMagpiePluginConfig(
                enabled = false,
                reusePrimaryEndpoint = false,
                baseUrl = url1,
                apiKey = "sk-test-fixture-redaction-0001",
                cfClientId = "cf-id-fixture",
                cfClientSecret = "cf-sec-fixture",
            )
            val client = MagpieCloudGatewayClient(store)

            // 1. Disabled plugin URL is not used as fallback when primary URL is empty
            val noFallback = client.probeModelsWithMetadata(explicitProbe = true)
            assertEquals(400, noFallback.status)
            assertEquals("MODEL_ENDPOINT_NOT_CONFIGURED", noFallback.errorCode)
            assertEquals(0, hits.get())

            // 2. Disabled plugin key & CF headers are NOT sent on explicit same-origin HTTP probe
            lastAuth.set("stale"); lastXApiKey.set("stale"); lastCfId.set("stale"); lastCfSec.set("stale")
            val disabledRes = client.probeModelsWithMetadata(baseUrlOverride = url1, explicitProbe = true)
            assertTrue("Expected local http probe to succeed, got: ${disabledRes.bodyJson}", disabledRes.ok)
            assertNull("Disabled plugin key must not be sent in Authorization", lastAuth.get())
            assertNull("Disabled plugin key must not be sent in x-api-key", lastXApiKey.get())
            assertNull("CF-Access-Client-Id must not be sent on http://", lastCfId.get())
            assertNull("CF-Access-Client-Secret must not be sent on http://", lastCfSec.get())

            // 3. Enabled plugin reuses plugin key on same-origin local http:// probe while still omitting CF headers
            store.saveGatewayConfig(apiBaseUrl = "https://other.example.com", apiKey = "sk-primary-other")
            store.saveMagpiePluginConfig(
                enabled = true,
                reusePrimaryEndpoint = false,
                baseUrl = url1,
                apiKey = "sk-test-fixture-redaction-0001",
                cfClientId = "cf-id-fixture",
                cfClientSecret = "cf-sec-fixture",
            )
            lastAuth.set(null); lastXApiKey.set(null); lastCfId.set("stale"); lastCfSec.set("stale")
            val enabledRes = client.probeModelsWithMetadata(baseUrlOverride = url1, explicitProbe = true)
            assertTrue("Expected enabled local http probe to succeed, got: ${enabledRes.bodyJson}", enabledRes.ok)
            assertEquals("Bearer sk-test-fixture-redaction-0001", lastAuth.get())
            assertEquals("sk-test-fixture-redaction-0001", lastXApiKey.get())
            assertNull("CF-Access-Client-Id must still be omitted on local http://", lastCfId.get())
            assertNull("CF-Access-Client-Secret must still be omitted on local http://", lastCfSec.get())

            // 4. Public cleartext http:// endpoint remains rejected by validateEndpoint
            val publicHttpRes = client.probeModelsWithMetadata(baseUrlOverride = "http://public.example.com", explicitProbe = true)
            assertFalse(publicHttpRes.ok)
            assertEquals(400, publicHttpRes.status)
            assertEquals("invalid_api_url", publicHttpRes.errorCode)

            // 5. reusePrimaryEndpoint=false with blank baseUrl does not fall back to primary
            store.saveGatewayConfig(apiBaseUrl = url1, apiKey = "sk-primary-1")
            store.saveMagpiePluginConfig(enabled = true, reusePrimaryEndpoint = false, baseUrl = "")
            assertEquals("", client.resolveEffectiveConnection().baseUrl)

            // 6. Loopback /v1/plugins/magpie/probe flags & primary origin change wipes secrets + dashboard cache
            store.saveMagpiePluginConfig(enabled = true, reusePrimaryEndpoint = true, baseUrl = "", apiKey = "mp-bound-1", cfClientId = "cf-id", cfClientSecret = "cf-sec")
            LoopbackControlServer(requestedPort = 0, configStore = store).use { loopback ->
                val port = loopback.start()
                val (noReuseCode, noReuseBody) = httpRequest(port, "POST", "/v1/plugins/magpie/probe", """{"reusePrimaryEndpoint":false,"baseUrl":""}""")
                assertEquals(503, noReuseCode)
                assertTrue(noReuseBody.contains("MAGPIE_NOT_CONFIGURED"))

                lastAuth.set("stale"); lastCfId.set("stale"); lastCfSec.set("stale")
                val (clearCode, clearBody) = httpRequest(
                    port, "POST", "/v1/plugins/magpie/probe",
                    """{"baseUrl":"$url1","apiKey":"sk-ignored","clearApiKey":true,"cfClientId":"cf-ignored","cfClientSecret":"cf-ignored","clearCfSecret":true}""",
                )
                assertEquals(200, clearCode)
                assertTrue(clearBody.contains("\"ok\":true"))
                assertNull(lastAuth.get())
                assertNull(lastCfId.get())
                assertNull(lastCfSec.get())

                store.saveMagpiePluginConfig(enabled = true, reusePrimaryEndpoint = true, baseUrl = "", apiKey = "mp-bound-1", cfClientId = "", clearCfSecret = true)
                val (d1Code, _) = httpRequest(port, "GET", "/v1/plugins/magpie/dashboard?window=24h")
                assertEquals(200, d1Code)
                store.saveMagpiePluginConfig(cfClientId = "cf-old", cfClientSecret = "cf-old-sec")
                val (cfgCode, _) = httpRequest(port, "POST", "/v1/config", """{"apiBaseUrl":"$url2"}""")
                assertEquals(200, cfgCode)
                val after = store.getMagpiePluginConfig()
                assertTrue(after.reusePrimaryEndpoint); assertEquals("", after.baseUrl); assertEquals(url1, after.boundOrigin)
                assertEquals("", after.apiKey); assertEquals("", after.cfClientId); assertEquals("", after.cfClientSecret)
                val (dUnboundCode, dUnboundBody) = httpRequest(port, "GET", "/v1/plugins/magpie/dashboard?window=24h")
                assertEquals(409, dUnboundCode)
                assertTrue(dUnboundBody.contains("MAGPIE_ORIGIN_CHANGED"))
                assertFalse(dUnboundBody.contains("magpie-2"))
                val (rebindCode, _) = httpRequest(port, "POST", "/v1/plugins/magpie/config", """{"reusePrimaryEndpoint":true}""")
                assertEquals(200, rebindCode)
                val (d2Code, d2Body) = httpRequest(port, "GET", "/v1/plugins/magpie/dashboard?window=24h")
                assertEquals(200, d2Code)
                assertTrue(d2Body.contains("magpie-2"))
            }
        } finally {
            srv1.stop(0); srv2.stop(0)
        }
    }
}
