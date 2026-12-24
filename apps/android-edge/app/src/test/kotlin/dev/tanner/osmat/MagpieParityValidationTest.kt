package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.magpie.MagpieCloudGatewayClient
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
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
                val b = """{"jsonrpc":"2.0","id":"1"}""".toByteArray(StandardCharsets.UTF_8)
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
            store.saveMagpiePluginConfig(enabled = true, reusePrimaryEndpoint = true, enabledMcpServers = listOf("html-srv", "bad-rpc"))
            val client = MagpieCloudGatewayClient(store)

            for (res in listOf(
                client.probe(),
                client.dashboard("24h"),
                client.listMcpTools("html-srv"),
                client.callMcpTool("html-srv", "search"),
                client.listMcpTools("bad-rpc"),
                client.callMcpTool("bad-rpc", "search"),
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
                        lastMcpBody.set(ex.requestBody.bufferedReader(StandardCharsets.UTF_8).use { it.readText() })
                        """{"jsonrpc":"2.0","id":"1","result":{"content":[{"type":"text","text":"MCP_OK"}]}}"""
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
}
