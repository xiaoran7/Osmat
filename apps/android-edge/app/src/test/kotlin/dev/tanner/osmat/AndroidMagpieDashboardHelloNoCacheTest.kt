package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.magpie.MagpieCloudGatewayClient
import dev.tanner.osmat.magpie.MagpiePayloadNormalizer
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetSocketAddress
import java.nio.charset.StandardCharsets
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * JVM regression tests verifying `/api/hello` alone does not mark Android Magpie dashboard healthy
 * or populate DashboardCache, matching Node parity.
 * Author: Tanner
 */
class AndroidMagpieDashboardHelloNoCacheTest {
    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun `buildDashboardSnapshot treats hello-only 200 with 9 auth failures as unhealthy and uncacheable`() {
        val helloOk = MagpieCloudGatewayClient.GatewayCallResult(
            ok = true,
            status = 200,
            bodyJson = """{"service":"magpie","version":"2.10.9"}""",
            rawText = """{"service":"magpie","version":"2.10.9"}""",
        )
        val authFail = MagpieCloudGatewayClient.GatewayCallResult(
            ok = false,
            status = 401,
            bodyJson = """{"error":{"code":"unauthorized","message":"invalid api key"}}""",
            errorCode = "HTTP_401",
        )
        val authKeys = listOf(
            "limit",
            "statusline",
            "quotas",
            "accounts",
            "usage",
            "usage_requests",
            "concurrency",
            "trace",
            "mcp",
        )
        val resMap = buildMap {
            put("hello", helloOk)
            authKeys.forEach { put(it, authFail) }
        }

        val (res, shouldCache) = MagpiePayloadNormalizer.buildDashboardSnapshot(
            json = json,
            resMap = resMap,
            baseUrl = "http://127.0.0.1:3425",
            enabled = true,
            window = "24h",
        )

        assertTrue(res.ok)
        assertEquals(200, res.status)
        assertFalse("hello-only snapshot must not be cached", shouldCache)

        val snap = json.parseToJsonElement(res.bodyJson).jsonObject
        assertEquals(false, snap["ok"]?.jsonPrimitive?.booleanOrNull)
        assertTrue(snap["error"]?.jsonPrimitive?.content.orEmpty().isNotBlank())
        val degraded = snap["degradedEndpoints"]!!.jsonArray.map { it.jsonPrimitive.content }
        assertEquals(9, degraded.size)
        assertFalse("hello" in degraded)
        assertEquals("2.10.9", snap["hello"]?.jsonObject?.get("version")?.jsonPrimitive?.content)
    }

    @Test
    fun `dashboard recovers after hello-only 9x401 without forceRefresh`() {
        val authRecovered = AtomicBoolean(false)
        val helloCalls = AtomicInteger(0)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            server.createContext("/api/hello") { ex ->
                helloCalls.incrementAndGet()
                val body = """{"service":"magpie","version":"2.10.9"}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            server.createContext("/v1/magpie/") { ex ->
                val path = ex.requestURI.path
                val (status, payload) = if (!authRecovered.get()) {
                    401 to """{"error":{"code":"unauthorized","message":"invalid api key"}}"""
                } else if (path.startsWith("/v1/magpie/statusline")) {
                    200 to """{"text":"Codex 90%","compact":"90%","active_requests":0}"""
                } else {
                    200 to """{"ok":true}"""
                }
                val body = payload.toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(status, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            server.start()

            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            store.saveMagpiePluginConfig(
                enabled = true,
                reusePrimaryEndpoint = false,
                baseUrl = "http://127.0.0.1:${server.address.port}",
                apiKey = "mp-bad-key-1234",
            )
            val client = MagpieCloudGatewayClient(store)

            val first = client.dashboard("24h", forceRefresh = false)
            assertEquals(200, first.status)
            val firstJson = json.parseToJsonElement(first.bodyJson).jsonObject
            assertEquals(false, firstJson["ok"]?.jsonPrimitive?.booleanOrNull)
            assertTrue(firstJson["error"]?.jsonPrimitive?.content.orEmpty().isNotBlank())
            assertEquals(9, firstJson["degradedEndpoints"]!!.jsonArray.size)
            assertEquals("2.10.9", firstJson["hello"]?.jsonObject?.get("version")?.jsonPrimitive?.content)
            assertEquals(1, helloCalls.get())

            // Recover upstream auth and poll again without forceRefresh; must not serve cached failure.
            authRecovered.set(true)
            val second = client.dashboard("24h", forceRefresh = false)
            assertEquals(200, second.status)
            val secondJson = json.parseToJsonElement(second.bodyJson).jsonObject
            assertEquals(true, secondJson["ok"]?.jsonPrimitive?.booleanOrNull)
            assertNull(secondJson["error"])
            assertEquals(2, helloCalls.get())

            // Subsequent healthy poll within TTL should be served from cache.
            val third = client.dashboard("24h", forceRefresh = false)
            assertEquals(200, third.status)
            assertEquals(2, helloCalls.get())
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `dashboard returns 502 MAGPIE_INVALID_RESPONSE when hello returns JSON and auth endpoints return HTML`() {
        val helloCalls = AtomicInteger(0)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            server.createContext("/api/hello") { ex ->
                helloCalls.incrementAndGet()
                val body = """{"service":"magpie","version":"2.10.9"}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            server.createContext("/v1/magpie/") { ex ->
                val html = "<!DOCTYPE html><html><body>Cloudflare Access Login</body></html>".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "text/html; charset=utf-8")
                ex.sendResponseHeaders(200, html.size.toLong())
                ex.responseBody.use { it.write(html) }
            }
            server.start()

            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            store.saveMagpiePluginConfig(
                enabled = true,
                reusePrimaryEndpoint = false,
                baseUrl = "http://127.0.0.1:${server.address.port}",
                apiKey = "mp-test-key",
            )
            val client = MagpieCloudGatewayClient(store)

            val first = client.dashboard("24h", forceRefresh = false)
            assertFalse(first.ok)
            assertEquals(502, first.status)
            assertEquals("MAGPIE_INVALID_RESPONSE", first.errorCode)
            val snap = json.parseToJsonElement(first.bodyJson).jsonObject
            assertEquals(false, snap["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("MAGPIE_INVALID_RESPONSE", snap["error"]?.jsonPrimitive?.content)
            assertEquals("MAGPIE_INVALID_RESPONSE", snap["code"]?.jsonPrimitive?.content)
            assertEquals(9, snap["degradedEndpoints"]!!.jsonArray.size)
            assertEquals("2.10.9", snap["hello"]?.jsonObject?.get("version")?.jsonPrimitive?.content)
            assertEquals(1, helloCalls.get())

            // Must not cache 502 MAGPIE_INVALID_RESPONSE.
            val second = client.dashboard("24h", forceRefresh = false)
            assertEquals(502, second.status)
            assertEquals(2, helloCalls.get())
        } finally {
            server.stop(0)
        }
    }
}
