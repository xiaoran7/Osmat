package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.dovet.DovetGatewayClient
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetSocketAddress
import java.nio.charset.StandardCharsets
import java.util.Collections
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * JVM unit tests for [DovetGatewayClient.probe] error and auth parity with Node `@osmat/plugins`.
 * Author: Tanner
 */
class DovetProbeParityTest {
    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun `probe fails with non-200 on non-JSON server or rooms 500, non-JSON, and redirect while preserving 401 auth failure`() {
        val serverMode = AtomicReference("html")
        val roomsMode = AtomicReference("500")
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            server.createContext("/server") { ex ->
                val body = when (serverMode.get()) {
                    "html" -> "<!DOCTYPE html><html><body>Login Portal</body></html>"
                    "array" -> """["not","an","object"]"""
                    else -> """{"auth":true,"protocolVersion":2,"capabilities":["rooms"]}"""
                }.toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", if (serverMode.get() == "html") "text/html" else "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            server.createContext("/rooms") { ex ->
                when (roomsMode.get()) {
                    "500" -> {
                        val b = "Internal Server Error".toByteArray(StandardCharsets.UTF_8)
                        ex.sendResponseHeaders(500, b.size.toLong())
                        ex.responseBody.use { it.write(b) }
                    }
                    "html" -> {
                        val b = "<html><body>Proxy Gateway</body></html>".toByteArray(StandardCharsets.UTF_8)
                        ex.responseHeaders.add("Content-Type", "text/html")
                        ex.sendResponseHeaders(200, b.size.toLong())
                        ex.responseBody.use { it.write(b) }
                    }
                    "redirect" -> {
                        ex.responseHeaders.add("Location", "https://evil.example.com/rooms")
                        ex.sendResponseHeaders(302, -1)
                        ex.close()
                    }
                    "401" -> {
                        ex.sendResponseHeaders(401, -1)
                        ex.close()
                    }
                    "env403" -> {
                        val b = """{"code":403,"msg":"invalid auth code"}""".toByteArray(StandardCharsets.UTF_8)
                        ex.responseHeaders.add("Content-Type", "application/json")
                        ex.sendResponseHeaders(200, b.size.toLong())
                        ex.responseBody.use { it.write(b) }
                    }
                }
            }
            server.start()
            val baseUrl = "http://127.0.0.1:${server.address.port}"
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            val client = DovetGatewayClient(store, json)
            client.saveConfig(enabled = true, serverUrl = baseUrl, authCode = "test-secret")

            // 1. /server HTML 200 -> 502 DOVET_INVALID_JSON
            serverMode.set("html")
            val htmlServer = client.probe()
            assertFalse(htmlServer.ok)
            assertEquals(502, htmlServer.status)
            assertEquals("DOVET_INVALID_JSON", json.parseToJsonElement(htmlServer.bodyJson).jsonObject["error"]?.jsonPrimitive?.contentOrNull)

            // 2. /server JSON array 200 -> 502 DOVET_INVALID_JSON
            serverMode.set("array")
            val arrServer = client.probe()
            assertFalse(arrServer.ok)
            assertEquals(502, arrServer.status)
            assertEquals("DOVET_INVALID_JSON", json.parseToJsonElement(arrServer.bodyJson).jsonObject["error"]?.jsonPrimitive?.contentOrNull)

            // 3. /rooms 500 -> 500 DOVET_UPSTREAM_ERROR
            serverMode.set("ok")
            roomsMode.set("500")
            val rooms500 = client.probe()
            assertFalse(rooms500.ok)
            assertEquals(500, rooms500.status)
            assertEquals("DOVET_UPSTREAM_ERROR", json.parseToJsonElement(rooms500.bodyJson).jsonObject["error"]?.jsonPrimitive?.contentOrNull)

            // 4. /rooms non-JSON 200 -> 502 DOVET_INVALID_JSON
            roomsMode.set("html")
            val roomsHtml = client.probe()
            assertFalse(roomsHtml.ok)
            assertEquals(502, roomsHtml.status)
            assertEquals("DOVET_INVALID_JSON", json.parseToJsonElement(roomsHtml.bodyJson).jsonObject["error"]?.jsonPrimitive?.contentOrNull)

            // 5. /rooms 302 redirect -> 502 DOVET_REDIRECT_BLOCKED
            roomsMode.set("redirect")
            val roomsRedirect = client.probe()
            assertFalse(roomsRedirect.ok)
            assertEquals(502, roomsRedirect.status)
            assertEquals("DOVET_REDIRECT_BLOCKED", json.parseToJsonElement(roomsRedirect.bodyJson).jsonObject["error"]?.jsonPrimitive?.contentOrNull)

            // 6. /rooms 401 and envelope 403 -> 401 authValid=false DOVET_AUTH_FAILED
            for (mode in listOf("401", "env403")) {
                roomsMode.set(mode)
                val authFail = client.probe()
                assertFalse(authFail.ok)
                assertEquals(401, authFail.status)
                val obj = json.parseToJsonElement(authFail.bodyJson).jsonObject
                assertEquals(false, obj["authValid"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("DOVET_AUTH_FAILED", obj["error"]?.jsonPrimitive?.contentOrNull)
            }
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `disabled probe rejects omitted or blank serverUrl with 403 and zero requests while preserving same-origin and cross-origin draft probes`() {
        val savedHits = AtomicInteger(0)
        val savedAuthHeaders = Collections.synchronizedList(mutableListOf<String?>())
        val otherHits = AtomicInteger(0)
        val otherAuthHeaders = Collections.synchronizedList(mutableListOf<String?>())

        val savedRelay = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val otherRelay = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            savedRelay.createContext("/server") { ex ->
                savedHits.incrementAndGet()
                val body = """{"auth":true,"protocolVersion":2,"capabilities":["rooms"]}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            savedRelay.createContext("/rooms") { ex ->
                savedHits.incrementAndGet()
                val auth = ex.requestHeaders.getFirst("Authorization")
                savedAuthHeaders.add(auth)
                if (auth == "Bearer disabled-secret-333") {
                    val body = """{"code":200,"result":{"rooms":["osmat"]}}""".toByteArray(StandardCharsets.UTF_8)
                    ex.responseHeaders.add("Content-Type", "application/json")
                    ex.sendResponseHeaders(200, body.size.toLong())
                    ex.responseBody.use { it.write(body) }
                } else {
                    ex.sendResponseHeaders(401, -1)
                    ex.close()
                }
            }
            otherRelay.createContext("/server") { ex ->
                otherHits.incrementAndGet()
                otherAuthHeaders.add(ex.requestHeaders.getFirst("Authorization"))
                val body = """{"auth":false,"protocolVersion":2,"capabilities":["rooms"]}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            otherRelay.createContext("/rooms") { ex ->
                otherHits.incrementAndGet()
                otherAuthHeaders.add(ex.requestHeaders.getFirst("Authorization"))
                val body = """{"code":200,"result":{"rooms":[]}}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            savedRelay.start()
            otherRelay.start()

            val savedBaseUrl = "http://127.0.0.1:${savedRelay.address.port}"
            val otherBaseUrl = "http://127.0.0.1:${otherRelay.address.port}"
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            val client = DovetGatewayClient(store, json)
            client.saveConfig(enabled = false, serverUrl = savedBaseUrl, authCode = "disabled-secret-333")

            // 1. Omitted and whitespace-only serverUrl while disabled -> 403 DOVET_PLUGIN_DISABLED, zero outbound requests
            for (draftUrl in listOf(null, "", "   \t  ")) {
                val res = client.probe(serverUrlOverride = draftUrl)
                assertFalse("Expected disabled probe ($draftUrl) to fail", res.ok)
                assertEquals(403, res.status)
                val obj = json.parseToJsonElement(res.bodyJson).jsonObject
                assertEquals(false, obj["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("DOVET_PLUGIN_DISABLED", obj["code"]?.jsonPrimitive?.contentOrNull)
                assertEquals("DOVET_PLUGIN_DISABLED", obj["error"]?.jsonPrimitive?.contentOrNull)
                assertEquals(false, obj["enabled"]?.jsonPrimitive?.booleanOrNull)
                assertTrue(obj["message"]?.jsonPrimitive?.contentOrNull?.isNotBlank() == true)
            }
            assertEquals(0, savedHits.get())
            assertEquals(0, otherHits.get())

            // 2. Explicit same-origin draft serverUrl while disabled -> 200 using saved authCode
            val sameOriginRes = client.probe(serverUrlOverride = savedBaseUrl)
            assertTrue("Expected same-origin draft probe to succeed: ${sameOriginRes.bodyJson}", sameOriginRes.ok)
            assertEquals(200, sameOriginRes.status)
            assertTrue(savedAuthHeaders.contains("Bearer disabled-secret-333"))

            // 3. Explicit cross-origin draft serverUrl while disabled -> 200 without leaking saved authCode
            val crossOriginRes = client.probe(serverUrlOverride = otherBaseUrl)
            assertTrue("Expected cross-origin draft probe to succeed: ${crossOriginRes.bodyJson}", crossOriginRes.ok)
            assertEquals(200, crossOriginRes.status)
            assertTrue(otherHits.get() > 0)
            assertTrue("Cross-origin draft probe must not leak saved authCode: $otherAuthHeaders", otherAuthHeaders.all { it == null })
        } finally {
            savedRelay.stop(0)
            otherRelay.stop(0)
        }
    }
}
