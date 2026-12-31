package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.magpie.MagpieCloudGatewayClient
import dev.tanner.osmat.magpie.MagpiePayloadNormalizer
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.URI
import java.nio.charset.StandardCharsets
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * JVM unit tests for Android Edge Magpie response validation, forceRefresh cache consistency,
 * empty usage windows, and cached input token parity.
 * Author: Tanner
 */
class MagpieParityValidationTest {

    @Test
    fun `rejects HTML login walls, malformed JSON, and invalid MCP envelopes with 502 MAGPIE_INVALID_RESPONSE`() {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            server.createContext("/v1/magpie/mcp/bad-rpc") { ex ->
                val reqBody = ex.requestBody.bufferedReader(StandardCharsets.UTF_8).use { it.readText() }
                val id = Json.parseToJsonElement(reqBody).jsonObject.getValue("id")
                val b = """{"jsonrpc":"2.0","id":$id}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            server.createContext("/v1/magpie/mcp/wrong-id") { ex ->
                val b = """{"jsonrpc":"2.0","id":"other","result":{"tools":[]}}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            server.createContext("/v1/magpie/bad-json") { ex ->
                val b = "{broken".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            server.createContext("/") { ex ->
                val b = "<!DOCTYPE html><html><body>Cloudflare Access Login</body></html>".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "text/html; charset=utf-8")
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            server.start()
            val base = "http://127.0.0.1:${server.address.port}"
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            store.saveGatewayConfig(apiBaseUrl = base, apiKey = "mp-test")
            store.saveMagpiePluginConfig(enabled = true, reusePrimaryEndpoint = true, enabledMcpServers = listOf("html-srv", "bad-rpc", "wrong-id"))
            val client = MagpieCloudGatewayClient(store)

            for (res in listOf(
                client.probe(),
                client.dashboard("24h"),
                client.listMcpTools("html-srv"),
                client.callMcpTool("html-srv", "search"),
                client.listMcpTools("bad-rpc"),
                client.callMcpTool("bad-rpc", "search"),
                client.listMcpTools("wrong-id"),
                client.callMcpTool("wrong-id", "search"),
                client.proxyJson("GET", "/v1/magpie/bad-json"),
            )) {
                assertFalse(res.ok)
                assertEquals(502, res.status)
                assertEquals("MAGPIE_INVALID_RESPONSE", res.errorCode)
            }
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `updates dashboard cache on forceRefresh, returns zero on empty windows, and avoids double-counting cached tokens`() {
        val version = AtomicInteger(1)
        val slowFirst = CountDownLatch(1)
        val releaseFirst = CountDownLatch(1)
        val hits = AtomicInteger(0)
        val now = Instant.now().truncatedTo(ChronoUnit.DAYS)
        val todayIso = now.toString()
        val tenDaysAgoIso = now.minus(10, ChronoUnit.DAYS).toString()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val pool = Executors.newCachedThreadPool()
        server.executor = pool
        try {
            server.createContext("/api/hello") { ex ->
                val v = version.get()
                if (v == 1 && hits.incrementAndGet() == 1) {
                    slowFirst.countDown(); releaseFirst.await(2, TimeUnit.SECONDS)
                }
                val b = """{"service":"magpie","version":"v$v"}""".toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            server.createContext("/v1/magpie/usage") { ex ->
                val q = ex.requestURI.rawQuery.orEmpty()
                val payload = when {
                    "window=7d" in q -> """{"series":[{"time":"$tenDaysAgoIso","calls":9,"input":900,"output":100,"cache_read":0,"cache_write":0}]}"""
                    "window=30d" in q -> """{"totals":{"requests":4,"input_tokens":1000,"output_tokens":200,"cache_read_tokens":400,"cache_write_tokens":0},"by_model":{"gpt-5":{"requests":4,"input_tokens":1000,"output_tokens":200,"cache_read_tokens":400}}}"""
                    else -> """{"series":[{"time":"$todayIso","calls":2,"input":1000,"output":200,"cache_read":400,"cache_write":0}]}"""
                }
                val b = payload.toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            server.createContext("/") { ex ->
                val b = """{"ok":true}""".toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            server.start()
            val base = "http://127.0.0.1:${server.address.port}"
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            store.saveGatewayConfig(apiBaseUrl = base, apiKey = "mp-test")
            store.saveMagpiePluginConfig(enabled = true, reusePrimaryEndpoint = true)
            val client = MagpieCloudGatewayClient(store)

            val staleFut = pool.submit<MagpieCloudGatewayClient.GatewayCallResult> { client.dashboard("24h", forceRefresh = false) }
            assertTrue(slowFirst.await(2, TimeUnit.SECONDS))
            version.set(2)
            val fresh = client.dashboard("24h", forceRefresh = true)
            assertTrue(fresh.bodyJson.contains("\"v2\""))
            releaseFirst.countDown()
            staleFut.get(3, TimeUnit.SECONDS)
            val afterCached = client.dashboard("24h", forceRefresh = false)
            assertTrue(afterCached.bodyJson.contains("\"v2\""))

            val empty7d = Json.parseToJsonElement(client.getUsage("7d").bodyJson).jsonObject
            assertEquals(0L, empty7d["requests"]?.jsonPrimitive?.longOrNull)
            assertEquals(0L, empty7d["totalTokens"]?.jsonPrimitive?.longOrNull)
            assertTrue(empty7d["byModel"]!!.jsonArray.isEmpty())

            val openai24h = Json.parseToJsonElement(client.getUsage("24h").bodyJson).jsonObject
            assertEquals(1200L, openai24h["totalTokens"]?.jsonPrimitive?.longOrNull)

            val openai30d = Json.parseToJsonElement(client.getUsage("30d").bodyJson).jsonObject
            assertEquals(1200L, openai30d["totalTokens"]?.jsonPrimitive?.longOrNull)
            assertEquals(1200L, openai30d["byModel"]!!.jsonArray[0].jsonObject["totalTokens"]?.jsonPrimitive?.longOrNull)
        } finally {
            server.stop(0); pool.shutdownNow()
        }
    }

    private fun httpRequest(port: Int, method: String, path: String, bodyJson: String? = null): Pair<Int, String> {
        if (method == "PATCH") {
            val req = java.net.http.HttpRequest.newBuilder(URI("http://127.0.0.1:$port$path"))
                .header("Content-Type", "application/json; charset=utf-8")
                .method(method, java.net.http.HttpRequest.BodyPublishers.ofString(bodyJson.orEmpty(), StandardCharsets.UTF_8))
                .build()
            val res = java.net.http.HttpClient.newHttpClient()
                .send(req, java.net.http.HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8))
            return res.statusCode() to res.body()
        }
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
    fun `routes reusePrimaryEndpoint strictly to primaryBase, honors probe override, evicts failed forceRefresh cache, and validates MCP args and path encoding`() {
        val primaryAuth = AtomicReference<String?>(null)
        val customAuth = AtomicReference<String?>(null)
        val lastMcpBody = AtomicReference<String?>(null)
        val primaryDown = AtomicBoolean(false)

        val primarySrv = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val customSrv = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            primarySrv.createContext("/") { ex ->
                primaryAuth.set(ex.requestHeaders.getFirst("Authorization"))
                if (primaryDown.get()) {
                    ex.sendResponseHeaders(500, -1); ex.close(); return@createContext
                }
                val path = ex.requestURI.path
                val payload = when {
                    path == "/api/hello" -> """{"service":"magpie","version":"primary"}"""
                    path == "/v1/magpie/mcp" -> """{"servers":["web search","code-tools"]}"""
                    path == "/v1/magpie/mcp/code-tools" -> {
                        val reqBody = ex.requestBody.bufferedReader(StandardCharsets.UTF_8).use { it.readText() }
                        lastMcpBody.set(reqBody)
                        val id = Json.parseToJsonElement(reqBody).jsonObject.getValue("id")
                        """{"jsonrpc":"2.0","id":$id,"result":{"content":[{"type":"text","text":"MCP_OK"}]}}"""
                    }
                    else -> """{"ok":true}"""
                }
                val b = payload.toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            customSrv.createContext("/") { ex ->
                customAuth.set(ex.requestHeaders.getFirst("Authorization"))
                val b = """{"service":"magpie","version":"custom"}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            primarySrv.start(); customSrv.start()
            val primaryUrl = "http://127.0.0.1:${primarySrv.address.port}"
            val customUrl = "http://127.0.0.1:${customSrv.address.port}"

            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            store.saveGatewayConfig(apiBaseUrl = primaryUrl, apiKey = "sk-primary-secret")
            store.saveMagpiePluginConfig(
                enabled = true,
                reusePrimaryEndpoint = false,
                baseUrl = customUrl,
                apiKey = "sk-custom-secret",
                enabledMcpServers = listOf("code-tools"),
            )
            val client = MagpieCloudGatewayClient(store)

            // 1. Switching reusePrimaryEndpoint=true resolves strictly to primaryBase despite stale custom baseUrl
            store.saveMagpiePluginConfig(reusePrimaryEndpoint = true)
            val resolved = client.resolveEffectiveConnection()
            assertEquals(primaryUrl, resolved.baseUrl)
            assertEquals("sk-primary-secret", resolved.apiKey)

            LoopbackControlServer(requestedPort = 0, configStore = store).use { loopback ->
                val port = loopback.start()

                // 2. /probe honors reusePrimaryEndpoint override with same-origin credential isolation
                store.saveMagpiePluginConfig(reusePrimaryEndpoint = false, baseUrl = customUrl, apiKey = "sk-custom-secret")
                primaryAuth.set(null); customAuth.set(null)
                val (probePrimCode, probePrimBody) = httpRequest(
                    port, "POST", "/v1/plugins/magpie/probe",
                    """{"reusePrimaryEndpoint":true,"baseUrl":"$customUrl"}""",
                )
                assertEquals(200, probePrimCode)
                assertEquals(primaryUrl, Json.parseToJsonElement(probePrimBody).jsonObject["baseUrl"]?.jsonPrimitive?.content)
                assertEquals("Bearer sk-primary-secret", primaryAuth.get())
                assertNull(customAuth.get())

                // Switch back to reusePrimaryEndpoint=true for dashboard & MCP checks
                store.saveMagpiePluginConfig(reusePrimaryEndpoint = true)

                // 3. Failed forceRefresh evicts prior cached dashboard so next non-forced read does not return stale ok:true
                val (dOkCode, dOkBody) = httpRequest(port, "GET", "/v1/plugins/magpie/dashboard?window=24h")
                assertEquals(200, dOkCode)
                assertEquals(true, Json.parseToJsonElement(dOkBody).jsonObject["ok"]?.jsonPrimitive?.booleanOrNull)

                primaryDown.set(true)
                val (_, dRefBody) = httpRequest(port, "GET", "/v1/plugins/magpie/dashboard?window=24h&refresh=1")
                assertEquals(false, Json.parseToJsonElement(dRefBody).jsonObject["ok"]?.jsonPrimitive?.booleanOrNull)
                val (_, dAfterBody) = httpRequest(port, "GET", "/v1/plugins/magpie/dashboard?window=24h")
                assertEquals(false, Json.parseToJsonElement(dAfterBody).jsonObject["ok"]?.jsonPrimitive?.booleanOrNull)
                primaryDown.set(false)

                // 4. GET /mcp encodes spaces as %20 (not '+') in path segments
                val (mcpListCode, mcpListBody) = httpRequest(port, "GET", "/v1/plugins/magpie/mcp")
                assertEquals(200, mcpListCode)
                val serversArr = Json.parseToJsonElement(mcpListBody).jsonObject["servers"]!!.jsonArray
                assertEquals("/v1/magpie/mcp/web%20search", serversArr[0].jsonObject["endpoint"]?.jsonPrimitive?.content)

                // 5. POST /mcp/call coerces non-object arguments via objOrNull() to {}
                lastMcpBody.set(null)
                val (mcpCallCode, mcpCallBody) = httpRequest(
                    port, "POST", "/v1/plugins/magpie/mcp/call",
                    """{"server":"code-tools","tool":"ping","arguments":["not-an-object"]}""",
                )
                assertEquals(200, mcpCallCode)
                assertTrue(mcpCallBody.contains("MCP_OK"))
                val sentParams = Json.parseToJsonElement(lastMcpBody.get()!!).jsonObject["params"]!!.jsonObject
                assertEquals(0, sentParams["arguments"]!!.jsonObject.size)
            }
        } finally {
            primarySrv.stop(0); customSrv.stop(0)
        }
    }

    @Test
    fun `rejects insecure or credential-bearing Magpie config saves with HTTP 400 and strips legacy URL credentials on read`() {
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
        store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:3425", apiKey = "sk-primary-local")

        LoopbackControlServer(requestedPort = 0, configStore = store).use { loopback ->
            val port = loopback.start()

            // 1. Save valid local http:// standalone endpoint
            val (initCode, _) = httpRequest(
                port,
                "PATCH",
                "/v1/plugins/magpie/config",
                """{"enabled":true,"reusePrimaryEndpoint":false,"baseUrl":"http://127.0.0.1:3425","apiKey":"mp-local-key"}""",
            )
            assertEquals(200, initCode)

            // 2. Patching CF Access headers without baseUrl onto http:// must fail with 400 MAGPIE_CF_REQUIRES_HTTPS
            val (cfHttpCode, cfHttpBody) = httpRequest(
                port,
                "PATCH",
                "/v1/plugins/magpie/config",
                """{"cfClientId":"cf-id-1","cfClientSecret":"cf-sec-1"}""",
            )
            assertEquals(400, cfHttpCode)
            val cfHttpJson = Json.parseToJsonElement(cfHttpBody).jsonObject
            assertEquals(false, cfHttpJson["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("MAGPIE_CF_REQUIRES_HTTPS", cfHttpJson["code"]?.jsonPrimitive?.content)

            // Prior valid config must be unchanged
            val afterCfFail = store.getMagpiePluginConfig()
            assertEquals("http://127.0.0.1:3425", afterCfFail.baseUrl)
            assertEquals("mp-local-key", afterCfFail.apiKey)
            assertEquals("", afterCfFail.cfClientId)
            assertEquals("", afterCfFail.cfClientSecret)

            // 3. Embedded user:pass@ credentials must be rejected with 400 MAGPIE_INVALID_OR_INSECURE_URL and never echoed
            val (credsCode, credsBody) = httpRequest(
                port,
                "PATCH",
                "/v1/plugins/magpie/config",
                """{"reusePrimaryEndpoint":false,"baseUrl":"https://alice:topsecret@magpie.example.com"}""",
            )
            assertEquals(400, credsCode)
            val credsJson = Json.parseToJsonElement(credsBody).jsonObject
            assertEquals("MAGPIE_INVALID_OR_INSECURE_URL", credsJson["code"]?.jsonPrimitive?.content)
            assertFalse(credsBody.contains("topsecret"))
            assertEquals("http://127.0.0.1:3425", store.getMagpiePluginConfig().baseUrl)

            // 4. Control port :3430 and public cleartext http:// must be rejected with 400 MAGPIE_INVALID_OR_INSECURE_URL
            for (badUrl in listOf("http://127.0.0.1:3430", "http://public.example.com:3425")) {
                val (badCode, badBody) = httpRequest(
                    port,
                    "PATCH",
                    "/v1/plugins/magpie/config",
                    """{"reusePrimaryEndpoint":false,"baseUrl":"$badUrl"}""",
                )
                assertEquals(400, badCode)
                assertEquals(
                    "MAGPIE_INVALID_OR_INSECURE_URL",
                    Json.parseToJsonElement(badBody).jsonObject["code"]?.jsonPrimitive?.content,
                )
            }

            // 5. Switching standalone -> reusePrimaryEndpoint=true against a primary URL containing userinfo
            // must be rejected on save with sanitized 400 (instead of saving 200 and failing at runtime)
            store.saveGatewayConfig(
                apiBaseUrl = "https://demo:placeholder@relay.example/v1",
                apiKey = "sk-primary-userinfo",
            )
            val (reuseUserinfoCode, reuseUserinfoBody) = httpRequest(
                port,
                "PATCH",
                "/v1/plugins/magpie/config",
                """{"reusePrimaryEndpoint":true}""",
            )
            assertEquals(400, reuseUserinfoCode)
            assertEquals(
                "MAGPIE_INVALID_OR_INSECURE_URL",
                Json.parseToJsonElement(reuseUserinfoBody).jsonObject["code"]?.jsonPrimitive?.content,
            )
            assertFalse(reuseUserinfoBody.contains("demo"))
            assertFalse(reuseUserinfoBody.contains("placeholder"))
            val afterReuseReject = store.getMagpiePluginConfig()
            assertFalse(afterReuseReject.reusePrimaryEndpoint)
            assertEquals("http://127.0.0.1:3425", afterReuseReject.baseUrl)

            // Enabling while already reusing a primary URL with userinfo is also rejected, while disabling still succeeds
            store.saveMagpiePluginConfig(enabled = false, reusePrimaryEndpoint = true)
            val (enableUserinfoCode, enableUserinfoBody) = httpRequest(
                port,
                "PATCH",
                "/v1/plugins/magpie/config",
                """{"enabled":true}""",
            )
            assertEquals(400, enableUserinfoCode)
            assertEquals(
                "MAGPIE_INVALID_OR_INSECURE_URL",
                Json.parseToJsonElement(enableUserinfoBody).jsonObject["code"]?.jsonPrimitive?.content,
            )
            assertFalse(enableUserinfoBody.contains("demo"))
            assertFalse(enableUserinfoBody.contains("placeholder"))
            assertFalse(store.getMagpiePluginConfig().enabled)

            val (disableCode, _) = httpRequest(
                port,
                "PATCH",
                "/v1/plugins/magpie/config",
                """{"enabled":false}""",
            )
            assertEquals(200, disableCode)

            // 6. Defense-in-depth read stripping: legacy stored credentials in URL are never echoed by GET /config
            store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:3425", apiKey = "sk-primary-local")
            store.saveMagpiePluginConfig(
                reusePrimaryEndpoint = false,
                baseUrl = "https://legacyuser:legacypass@magpie-legacy.example.com:3425/v1",
            )
            assertEquals("https://magpie-legacy.example.com:3425/v1", store.getMagpiePluginConfig().baseUrl)
            val (getCode, getBody) = httpRequest(port, "GET", "/v1/plugins/magpie/config")
            assertEquals(200, getCode)
            assertFalse(getBody.contains("legacyuser"))
            assertFalse(getBody.contains("legacypass"))
            val cfgObj = Json.parseToJsonElement(getBody).jsonObject["config"]!!.jsonObject
            assertEquals("https://magpie-legacy.example.com:3425/v1", cfgObj["baseUrl"]?.jsonPrimitive?.content)
            assertEquals("https://magpie-legacy.example.com:3425/v1", cfgObj["effectiveBaseUrl"]?.jsonPrimitive?.content)
        }
    }

    @Test
    fun `preserves standalone Magpie secrets when primary gateway origin changes but still wipes when reusePrimaryEndpoint is true`() {
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
        store.saveGatewayConfig(apiBaseUrl = "https://gateway-a.example.com", apiKey = "sk-primary-a")
        store.saveMagpiePluginConfig(
            enabled = true,
            reusePrimaryEndpoint = false,
            baseUrl = "https://gateway-a.example.com",
            apiKey = "mp-standalone-secret",
            cfClientId = "cf-standalone-id",
            cfClientSecret = "cf-standalone-secret",
        )
        val before = store.getMagpiePluginConfig()
        assertEquals("https://gateway-a.example.com", before.credentialOrigin)

        // Changing primary gateway origin while reusePrimaryEndpoint == false must preserve standalone Magpie secrets
        store.saveGatewayConfig(apiBaseUrl = "https://gateway-b.example.com", apiKey = "sk-primary-b")
        val afterStandalone = store.getMagpiePluginConfig()
        assertFalse(afterStandalone.reusePrimaryEndpoint)
        assertEquals("https://gateway-a.example.com", afterStandalone.baseUrl)
        assertEquals("mp-standalone-secret", afterStandalone.apiKey)
        assertEquals("cf-standalone-id", afterStandalone.cfClientId)
        assertEquals("cf-standalone-secret", afterStandalone.cfClientSecret)
        assertEquals("https://gateway-a.example.com", afterStandalone.credentialOrigin)

        // Switching to reusePrimaryEndpoint == true and changing primary origin must wipe bound Magpie secrets while preserving boundOrigin
        store.saveMagpiePluginConfig(
            reusePrimaryEndpoint = true,
            apiKey = "mp-reused-secret",
            cfClientId = "cf-reused-id",
            cfClientSecret = "cf-reused-secret",
            pinnedAccount = "acct-reused",
        )
        store.saveGatewayConfig(apiBaseUrl = "https://gateway-c.example.com", apiKey = "sk-primary-c")
        val afterReused = store.getMagpiePluginConfig()
        assertTrue(afterReused.reusePrimaryEndpoint)
        assertEquals("https://gateway-a.example.com", afterReused.baseUrl)
        assertEquals("https://gateway-b.example.com", afterReused.boundOrigin)
        assertEquals("", afterReused.apiKey)
        assertEquals("", afterReused.cfClientId)
        assertEquals("", afterReused.cfClientSecret)
        assertEquals("", afterReused.pinnedAccount)
        assertEquals("", afterReused.credentialOrigin)
    }

    @Test
    fun `accepts plain-text statusline, counts accounts-only dashboard as reachable, and rejects messageless MCP errors with 502`() {
        val statuslineHtml = AtomicBoolean(false)
        val accountsOnly = AtomicBoolean(false)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            server.createContext("/v1/magpie/statusline") { ex ->
                if (accountsOnly.get()) {
                    ex.sendResponseHeaders(503, -1); ex.close(); return@createContext
                }
                if (statuslineHtml.get()) {
                    val b = "<!DOCTYPE html><html><body>Login</body></html>".toByteArray(StandardCharsets.UTF_8)
                    ex.responseHeaders.add("Content-Type", "text/html; charset=utf-8")
                    ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
                } else {
                    val b = "claude-opus 12% | \$0.42".toByteArray(StandardCharsets.UTF_8)
                    ex.responseHeaders.add("Content-Type", "text/plain; charset=utf-8")
                    ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
                }
            }
            server.createContext("/v1/magpie/accounts") { ex ->
                val b = """[{"id":"acc-1","provider":"openai"}]""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            server.createContext("/v1/magpie/mcp/err-field") { ex ->
                val b = """{"jsonrpc":"2.0","error":{"code":-32601,"error":"Method not found"}}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            server.createContext("/v1/magpie/mcp/code-only") { ex ->
                val b = """{"jsonrpc":"2.0","error":{"code":-32000}}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            server.createContext("/") { ex ->
                if (accountsOnly.get()) {
                    ex.sendResponseHeaders(503, -1); ex.close(); return@createContext
                }
                val b = """{"ok":true}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            server.start()
            val base = "http://127.0.0.1:${server.address.port}"
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            store.saveGatewayConfig(apiBaseUrl = base, apiKey = "mp-test")
            store.saveMagpiePluginConfig(
                enabled = true,
                reusePrimaryEndpoint = true,
                enabledMcpServers = listOf("err-field", "code-only"),
            )
            val client = MagpieCloudGatewayClient(store)

            LoopbackControlServer(requestedPort = 0, configStore = store).use { loopback ->
                val port = loopback.start()

                // 1. Plain-text statusline succeeds on /v1/plugins/magpie/statusline, /probe, and /dashboard
                val (slCode, slBody) = httpRequest(port, "GET", "/v1/plugins/magpie/statusline")
                assertEquals(200, slCode)
                val slObj = Json.parseToJsonElement(slBody).jsonObject["statusline"]!!.jsonObject
                assertEquals(true, slObj["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("claude-opus 12% | \$0.42", slObj["text"]?.jsonPrimitive?.content)
                assertEquals("claude-opus 12% | \$0.42", slObj["compact"]?.jsonPrimitive?.content)

                val probeRes = client.probe()
                assertTrue(probeRes.ok)
                val probeSl = Json.parseToJsonElement(probeRes.bodyJson).jsonObject["statusline"]!!.jsonObject
                assertEquals("claude-opus 12% | \$0.42", probeSl["text"]?.jsonPrimitive?.content)

                val dashRes = client.dashboard("24h", forceRefresh = true)
                assertTrue(dashRes.ok)
                val dashSl = Json.parseToJsonElement(dashRes.bodyJson).jsonObject["statusline"]!!.jsonObject
                assertEquals("claude-opus 12% | \$0.42", dashSl["text"]?.jsonPrimitive?.content)

                // 2. HTML error page on statusline still fails with 502 MAGPIE_INVALID_RESPONSE
                statuslineHtml.set(true)
                val (htmlCode, htmlBody) = httpRequest(port, "GET", "/v1/plugins/magpie/statusline")
                assertEquals(502, htmlCode)
                assertEquals("MAGPIE_INVALID_RESPONSE", Json.parseToJsonElement(htmlBody).jsonObject["error"]?.jsonPrimitive?.content)
                statuslineHtml.set(false)

                // 3. Accounts-only dashboard returns ok=true with 9 degraded endpoints
                accountsOnly.set(true)
                val partialDash = client.dashboard("24h", forceRefresh = true)
                assertEquals(200, partialDash.status)
                val partialObj = Json.parseToJsonElement(partialDash.bodyJson).jsonObject
                assertEquals(true, partialObj["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(9, partialObj["degradedEndpoints"]!!.jsonArray.size)
                assertFalse(partialObj["degradedEndpoints"]!!.jsonArray.any { it.jsonPrimitive.content == "accounts" })
                accountsOnly.set(false)

                // 4. Messageless MCP JSON-RPC errors return HTTP 502 ok=false MCP_RPC_ERROR
                for (res in listOf(
                    client.listMcpTools("err-field"),
                    client.callMcpTool("err-field", "ping"),
                    client.listMcpTools("code-only"),
                    client.callMcpTool("code-only", "ping"),
                )) {
                    assertFalse(res.ok)
                    assertEquals(502, res.status)
                    assertEquals("MCP_RPC_ERROR", res.errorCode)
                    val bodyObj = Json.parseToJsonElement(res.bodyJson).jsonObject
                    assertEquals(false, bodyObj["ok"]?.jsonPrimitive?.booleanOrNull)
                    assertTrue(bodyObj["error"]?.jsonPrimitive?.content.orEmpty().isNotBlank())
                }
            }
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `prefers primary key on reusePrimaryEndpoint, reflects rotation, and clears stale plugin key on toggle`() {
        val lastAuth = AtomicReference<String>("")
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            server.createContext("/v1/magpie/limit") { ex ->
                lastAuth.set(ex.requestHeaders.getFirst("Authorization").orEmpty())
                val b = """{"ok":true}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            server.createContext("/api/hello") { ex ->
                val b = """{"service":"magpie","version":"1.0"}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            server.createContext("/") { ex ->
                val b = """{"ok":true}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            server.start()
            val base = "http://127.0.0.1:${server.address.port}"
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            store.saveGatewayConfig(apiBaseUrl = base, apiKey = "mp-primary-v1")
            store.saveMagpiePluginConfig(
                enabled = true,
                reusePrimaryEndpoint = false,
                baseUrl = base,
                apiKey = "mp-stale-plugin",
                cfClientId = "cf-id-keep",
                cfClientSecret = "cf-secret-keep",
            )
            val client = MagpieCloudGatewayClient(store)
            assertEquals("mp-stale-plugin", client.resolveEffectiveConnection().apiKey)

            // Toggling reusePrimaryEndpoint false -> true clears stored plugin apiKey while preserving same-origin CF creds
            val toggled = store.saveMagpiePluginConfig(reusePrimaryEndpoint = true)
            assertEquals("", toggled.apiKey)
            assertEquals("cf-id-keep", toggled.cfClientId)
            assertEquals("cf-secret-keep", toggled.cfClientSecret)
            assertEquals("mp-primary-v1", client.resolveEffectiveConnection().apiKey)

            // Clear CF creds so loopback http:// probe is allowed by HTTPS-for-CF policy, then verify live Authorization header
            store.saveMagpiePluginConfig(cfClientId = "", clearCfSecret = true)
            assertTrue(client.probe().ok)
            assertEquals("Bearer mp-primary-v1", lastAuth.get())

            // Rotating primary gateway key takes effect immediately on normal calls
            store.saveGatewayConfig(apiKey = "mp-primary-v2")
            assertEquals("mp-primary-v2", client.resolveEffectiveConnection().apiKey)
            assertTrue(client.probe().ok)
            assertEquals("Bearer mp-primary-v2", lastAuth.get())

            // Even if a plugin apiKey is stored on the same origin, primary key takes precedence while non-empty
            store.saveMagpiePluginConfig(reusePrimaryEndpoint = true, apiKey = "mp-plugin-fallback")
            assertEquals("mp-primary-v2", client.resolveEffectiveConnection().apiKey)
            assertTrue(client.probe().ok)
            assertEquals("Bearer mp-primary-v2", lastAuth.get())

            // When primary key is cleared, same-origin plugin key serves as fallback
            store.saveGatewayConfig(clearApiKey = true)
            assertEquals("mp-plugin-fallback", client.resolveEffectiveConnection().apiKey)
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `aggregates 30d and all usage windows from series when totals are absent while preserving explicit totals`() {
        val now = Instant.parse("2026-12-25T12:00:00Z")
        val nowMs = now.toEpochMilli()
        val d5 = now.minus(5, ChronoUnit.DAYS).truncatedTo(ChronoUnit.DAYS).toString()
        val d20 = now.minus(20, ChronoUnit.DAYS).truncatedTo(ChronoUnit.DAYS).toString()
        val d45 = now.minus(45, ChronoUnit.DAYS).truncatedTo(ChronoUnit.DAYS).toString()

        val seriesOnly = Json.parseToJsonElement(
            """{"series":[
                {"time":"$d5","calls":2,"input":100,"output":50,"cost":0.10,"errors":1},
                {"time":"$d20","calls":3,"input":200,"output":100,"cost":0.20,"errors":0},
                {"time":"$d45","calls":10,"input":1000,"output":500,"cost":1.00,"errors":2}
            ]}""",
        ).jsonObject

        val win30d = MagpiePayloadNormalizer.normalizeUsageSummary(seriesOnly, "30d", nowMs)
        assertEquals(5L, win30d["requests"]?.jsonPrimitive?.longOrNull)
        assertEquals(300L, win30d["inputTokens"]?.jsonPrimitive?.longOrNull)
        assertEquals(150L, win30d["outputTokens"]?.jsonPrimitive?.longOrNull)
        assertEquals(450L, win30d["totalTokens"]?.jsonPrimitive?.longOrNull)
        assertEquals(0.30, win30d["costUsd"]?.jsonPrimitive?.doubleOrNull ?: -1.0, 1e-6)
        assertEquals(1L, win30d["errors"]?.jsonPrimitive?.longOrNull)

        val winAll = MagpiePayloadNormalizer.normalizeUsageSummary(seriesOnly, "all", nowMs)
        assertEquals(15L, winAll["requests"]?.jsonPrimitive?.longOrNull)
        assertEquals(1300L, winAll["inputTokens"]?.jsonPrimitive?.longOrNull)
        assertEquals(650L, winAll["outputTokens"]?.jsonPrimitive?.longOrNull)
        assertEquals(1950L, winAll["totalTokens"]?.jsonPrimitive?.longOrNull)
        assertEquals(1.30, winAll["costUsd"]?.jsonPrimitive?.doubleOrNull ?: -1.0, 1e-6)
        assertEquals(3L, winAll["errors"]?.jsonPrimitive?.longOrNull)

        val withExplicitTotals = Json.parseToJsonElement(
            """{"totals":{"requests":99,"input_tokens":5000,"output_tokens":1000,"cost_usd":9.99,"errors":0},
                "series":[{"time":"$d5","calls":2,"input":100,"output":50,"cost":0.10}]}""",
        ).jsonObject
        for (win in listOf("30d", "all")) {
            val res = MagpiePayloadNormalizer.normalizeUsageSummary(withExplicitTotals, win, nowMs)
            assertEquals(99L, res["requests"]?.jsonPrimitive?.longOrNull)
            assertEquals(5000L, res["inputTokens"]?.jsonPrimitive?.longOrNull)
            assertEquals(1000L, res["outputTokens"]?.jsonPrimitive?.longOrNull)
            assertEquals(6000L, res["totalTokens"]?.jsonPrimitive?.longOrNull)
            assertEquals(9.99, res["costUsd"]?.jsonPrimitive?.doubleOrNull ?: -1.0, 1e-6)
        }
    }

    @Test
    fun `separates whole-day bucket overlap from exact event-timestamp cutoffs and preserves unknown requests`() {
        val middayMs = Instant.parse("2026-12-25T12:00:00Z").toEpochMilli()
        val midnightMs = Instant.parse("2026-12-25T00:00:00Z").toEpochMilli()

        // 1. Whole-day buckets (YYYY-MM-DD): half-open [ts, ts + DAY_MS) overlaps [cutoffMs, nowMs + 14h] iff ts <= nowMs + 14h && ts + DAY_MS > cutoffMs
        val dayBucketPayload = Json.parseToJsonElement(
            """{"series":[
                {"time":"2026-11-24","calls":10,"input":1000,"output":100},
                {"time":"2026-11-25","calls":7,"input":700,"output":70},
                {"time":"2026-12-17","calls":5,"input":500,"output":50},
                {"time":"2026-12-18","calls":4,"input":400,"output":40},
                {"time":"2026-12-23","calls":3,"input":300,"output":30},
                {"time":"2026-12-24","calls":2,"input":200,"output":20},
                {"time":"2026-12-25","calls":1,"input":100,"output":10},
                {"time":"2026-12-27","calls":8,"input":800,"output":80}
            ]}""",
        ).jsonObject
        assertEquals(3L, MagpiePayloadNormalizer.normalizeUsageSummary(dayBucketPayload, "24h", middayMs)["requests"]?.jsonPrimitive?.longOrNull)
        assertEquals(10L, MagpiePayloadNormalizer.normalizeUsageSummary(dayBucketPayload, "7d", middayMs)["requests"]?.jsonPrimitive?.longOrNull)
        assertEquals(22L, MagpiePayloadNormalizer.normalizeUsageSummary(dayBucketPayload, "30d", middayMs)["requests"]?.jsonPrimitive?.longOrNull)
        assertEquals(40L, MagpiePayloadNormalizer.normalizeUsageSummary(dayBucketPayload, "all", middayMs)["requests"]?.jsonPrimitive?.longOrNull)
        // Exact midnight boundary: 2026-12-23 ends at 2026-12-24T00:00:00Z == cutoffMs, so 24h includes only 2026-12-24 + 2026-12-25
        assertEquals(3L, MagpiePayloadNormalizer.normalizeUsageSummary(dayBucketPayload, "24h", midnightMs)["requests"]?.jsonPrimitive?.longOrNull)

        // 2. Event timestamps (ISO datetime): cutoffMs <= ts <= nowMs + 5m without + DAY_MS extension
        val eventPayload = Json.parseToJsonElement(
            """{"series":[
                {"time":"2026-11-25T11:59:59Z","calls":10,"input":1000,"output":100},
                {"time":"2026-11-25T12:00:00Z","calls":7,"input":700,"output":70},
                {"time":"2026-12-18T11:59:59Z","calls":5,"input":500,"output":50},
                {"time":"2026-12-18T12:00:00Z","calls":4,"input":400,"output":40},
                {"time":"2026-12-24T11:59:59Z","calls":3,"input":300,"output":30},
                {"time":"2026-12-24T12:00:00Z","calls":1,"input":100,"output":10},
                {"time":"2026-12-25T12:00:00Z","calls":2,"input":200,"output":20},
                {"time":"2026-12-25T12:06:00Z","calls":8,"input":800,"output":80}
            ]}""",
        ).jsonObject
        assertEquals(3L, MagpiePayloadNormalizer.normalizeUsageSummary(eventPayload, "24h", middayMs)["requests"]?.jsonPrimitive?.longOrNull)
        assertEquals(10L, MagpiePayloadNormalizer.normalizeUsageSummary(eventPayload, "7d", middayMs)["requests"]?.jsonPrimitive?.longOrNull)
        assertEquals(22L, MagpiePayloadNormalizer.normalizeUsageSummary(eventPayload, "30d", middayMs)["requests"]?.jsonPrimitive?.longOrNull)
        assertEquals(40L, MagpiePayloadNormalizer.normalizeUsageSummary(eventPayload, "all", middayMs)["requests"]?.jsonPrimitive?.longOrNull)

        // 3. Unknown request count stays null (not coerced to 0) when series omits calls/requests
        val unknownReqPayload = Json.parseToJsonElement(
            """{"series":[{"time":"2026-12-24","input":200,"output":50,"costUsd":0.25}]}""",
        ).jsonObject
        val unknownSummary = MagpiePayloadNormalizer.normalizeUsageSummary(unknownReqPayload, "24h", middayMs)
        assertEquals(kotlinx.serialization.json.JsonNull, unknownSummary["requests"])
        assertEquals(250L, unknownSummary["totalTokens"]?.jsonPrimitive?.longOrNull)
    }
    @Test
    fun `empty aggregate objects fall back without overriding explicit zero totals`() {
        val cases = listOf(
            Triple("""{"totals":{},"summary":{"requests":5,"input_tokens":100,"output_tokens":20}}""", 5L, 120L),
            Triple("""{"totals":{},"summary":{},"requests":7,"input_tokens":90,"output_tokens":10}""", 7L, 100L),
            Triple("""{"totals":{"requests":0,"total_tokens":0},"summary":{"requests":5,"input_tokens":100,"output_tokens":20}}""", 0L, 0L),
        )
        for (win in listOf("24h", "7d", "30d", "all")) {
            for ((payload, requests, tokens) in cases) {
                val result = MagpiePayloadNormalizer.normalizeUsageSummary(Json.parseToJsonElement(payload).jsonObject, win)
                assertEquals(requests, result["requests"]?.jsonPrimitive?.longOrNull)
                assertEquals(tokens, result["totalTokens"]?.jsonPrimitive?.longOrNull)
            }
            val unknown = MagpiePayloadNormalizer.normalizeUsageSummary(Json.parseToJsonElement("""{"totals":{},"summary":{}}""").jsonObject, win)
            assertEquals(kotlinx.serialization.json.JsonNull, unknown["requests"])
            assertEquals(kotlinx.serialization.json.JsonNull, unknown["totalTokens"])
        }
    }

    @Test
    fun `summary aliases skip invalid values and retain explicit zeros`() {
        val payload = Json.parseToJsonElement(
            """{"totals":{},"summary":{"requests":"","calls":5,"total_tokens":"invalid","tokens":120,
                "input_tokens":" ","inputTokens":"10","output_tokens":false,"output":2,
                "cache_read_tokens":"","cacheReadTokens":3,"cache_write_tokens":"bad","cache_write":4,
                "cost_usd":"","cost":0.5}}""",
        ).jsonObject
        for (win in listOf("24h", "7d", "30d", "all")) {
            val result = MagpiePayloadNormalizer.normalizeUsageSummary(payload, win)
            for ((key, value) in mapOf("requests" to 5L, "totalTokens" to 120L, "inputTokens" to 10L,
                "outputTokens" to 2L, "cacheReadTokens" to 3L, "cacheWriteTokens" to 4L)) {
                assertEquals(value, result[key]?.jsonPrimitive?.longOrNull)
            }
            assertEquals(0.5, result["costUsd"]?.jsonPrimitive?.doubleOrNull ?: -1.0, 1e-6)
            val zero = MagpiePayloadNormalizer.normalizeUsageSummary(
                Json.parseToJsonElement("""{"totals":{"requests":0,"calls":5,"total_tokens":0,"tokens":120}}""").jsonObject, win,
            )
            assertEquals(0L, zero["requests"]?.jsonPrimitive?.longOrNull)
            assertEquals(0L, zero["totalTokens"]?.jsonPrimitive?.longOrNull)
            val unknown = MagpiePayloadNormalizer.normalizeUsageSummary(
                Json.parseToJsonElement("""{"summary":{"requests":"","calls":"bad","total_tokens":"","tokens":"bad"}}""").jsonObject, win,
            )
            assertEquals(kotlinx.serialization.json.JsonNull, unknown["requests"])
            assertEquals(kotlinx.serialization.json.JsonNull, unknown["totalTokens"])
        }
    }

}
