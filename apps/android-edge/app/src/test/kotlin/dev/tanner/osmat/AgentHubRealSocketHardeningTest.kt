package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.NativeAgentHubKeepAliveStream
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Real-socket (`ServerSocket` / `HttpServer` + real `HttpURLConnection`) regression tests for:
 * - SSE heartbeat survival across gaps longer than the pre-header watchdog deadline (0/5 premature timeouts)
 * - Pre-header first-byte watchdog disconnecting silent upstream SSE servers within budget
 * - Total wall-clock deadline and maximum response byte cap on both `proxyJson()` and `login()`
 * - Preservation of HTTP 401/403 non-bypass, 429/503 Retry-After, and write-once non-GET safety
 *
 * Author: Tanner
 */
class AgentHubRealSocketHardeningTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun newStore(prefix: String): Pair<File, SecureConfigStore> {
        val dir = Files.createTempDirectory(prefix).toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(dir, "store"))
        return dir to store
    }

    private fun drainHttpRequest(input: java.io.InputStream) {
        val buf = ByteArray(1024)
        val req = StringBuilder()
        var contentLength = 0
        var headerEnd = -1
        while (headerEnd < 0) {
            val n = runCatching { input.read(buf) }.getOrDefault(-1)
            if (n <= 0) return
            req.append(String(buf, 0, n, StandardCharsets.UTF_8))
            headerEnd = req.indexOf("\r\n\r\n")
        }
        val headersPart = req.substring(0, headerEnd)
        for (line in headersPart.split("\r\n")) {
            if (line.startsWith("Content-Length:", ignoreCase = true)) {
                contentLength = line.substringAfter(':').trim().toIntOrNull() ?: 0
            }
        }
        var bodyRead = req.length - (headerEnd + 4)
        while (bodyRead < contentLength) {
            val n = runCatching { input.read(buf) }.getOrDefault(-1)
            if (n <= 0) break
            bodyRead += n
        }
    }

    @Test
    fun sseProxySurvivesHeartbeatGapLongerThanPreHeaderWatchdogAcross5Trials() {
        val (dir, store) = newStore("osmat-sse-real-heartbeat-")
        val preHeaderMs = 250L
        val heartbeatGapMs = 500L
        val alive = AtomicBoolean(true)
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val acceptThread = Thread {
            while (alive.get() && !server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                Thread {
                    runCatching {
                        sock.use { s ->
                            drainHttpRequest(s.getInputStream())
                            val out = s.getOutputStream()
                            val hdr = "HTTP/1.1 200 OK\r\n" +
                                "Content-Type: text/event-stream; charset=utf-8\r\n" +
                                "Cache-Control: no-cache\r\n" +
                                "Connection: close\r\n\r\n"
                            out.write(hdr.toByteArray(StandardCharsets.UTF_8))
                            out.flush()
                            Thread.sleep(heartbeatGapMs)
                            out.write(": ping\n\ndata: {\"ok\":true}\n\n".toByteArray(StandardCharsets.UTF_8))
                            out.flush()
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        try {
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-sse")
            val client = AgentHubGatewayClient(configStore = store, json = json).apply {
                ssePreHeaderTimeoutMs = preHeaderMs
            }
            var prematureTimeouts = 0
            repeat(5) { trial ->
                val out = ByteArrayOutputStream()
                client.proxySseStream("", null, out, "127.0.0.1", 4391)
                val wire = out.toString(StandardCharsets.UTF_8.name())
                if (!wire.contains("HTTP/1.1 200 OK") || !wire.contains("data: {\"ok\":true}")) {
                    prematureTimeouts += 1
                }
                assertTrue("Trial $trial should survive ${heartbeatGapMs}ms gap (> ${preHeaderMs}ms pre-header)", wire.contains("data: {\"ok\":true}"))
            }
            assertEquals(0, prematureTimeouts)
        } finally {
            alive.set(false)
            runCatching { server.close() }
            acceptThread.join(1_000)
            dir.deleteRecursively()
        }
    }

    @Test
    fun nativeKeepAliveStreamSurvivesHeartbeatGapLongerThanPreHeaderWatchdog() {
        val (dir, store) = newStore("osmat-native-sse-heartbeat-")
        val preHeaderMs = 250L
        val heartbeatGapMs = 500L
        val alive = AtomicBoolean(true)
        val connections = AtomicInteger(0)
        val keepOpen = CountDownLatch(1)
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val acceptThread = Thread {
            while (alive.get() && !server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                connections.incrementAndGet()
                Thread {
                    runCatching {
                        sock.use { s ->
                            drainHttpRequest(s.getInputStream())
                            val out = s.getOutputStream()
                            val hdr = "HTTP/1.1 200 OK\r\n" +
                                "Content-Type: text/event-stream; charset=utf-8\r\n" +
                                "Cache-Control: no-cache\r\n" +
                                "Connection: keep-alive\r\n\r\n"
                            out.write(hdr.toByteArray(StandardCharsets.UTF_8))
                            out.flush()
                            Thread.sleep(heartbeatGapMs)
                            out.write("id: 1\nevent: ping\ndata: {\"alive\":true}\n\n".toByteArray(StandardCharsets.UTF_8))
                            out.flush()
                            keepOpen.await(3, TimeUnit.SECONDS)
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        try {
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-native")
            val client = AgentHubGatewayClient(configStore = store, json = json).apply {
                ssePreHeaderTimeoutMs = preHeaderMs
            }
            NativeAgentHubKeepAliveStream(configStore = store, agentHubClient = client).use { stream ->
                stream.start()
                val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3)
                while (System.nanoTime() < deadline && stream.telemetry().lastEventId != "1") {
                    Thread.sleep(25L)
                }
                val tel = stream.telemetry()
                assertEquals("1", tel.lastEventId)
                assertEquals("Expected zero premature reconnects across heartbeat gap", 0, tel.reconnectCount)
                assertEquals(1, connections.get())
            }
        } finally {
            keepOpen.countDown()
            alive.set(false)
            runCatching { server.close() }
            acceptThread.join(1_000)
            dir.deleteRecursively()
        }
    }

    @Test
    fun sseProxyWatchdogDisconnectsSilentPreHeaderUpstreamWithinDeadline() {
        val (dir, store) = newStore("osmat-sse-watchdog-")
        val preHeaderMs = 250L
        val release = CountDownLatch(1)
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val acceptThread = Thread {
            while (!server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                Thread {
                    sock.use { release.await(10, TimeUnit.SECONDS) }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        try {
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-silent")
            val client = AgentHubGatewayClient(configStore = store, json = json).apply {
                ssePreHeaderTimeoutMs = preHeaderMs
            }
            val out = ByteArrayOutputStream()
            val startNs = System.nanoTime()
            client.proxySseStream("", null, out, "127.0.0.1", 4391)
            val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNs)
            val wire = out.toString(StandardCharsets.UTF_8.name())

            assertTrue("Expected watchdog abort <= 2000ms, got ${elapsedMs}ms", elapsedMs <= 2_000L)
            assertTrue("Expected HTTP 502 error response, got: $wire", wire.startsWith("HTTP/1.1 502"))
            assertTrue("Expected UPSTREAM_TIMEOUT classification, got: $wire", wire.contains("UPSTREAM_TIMEOUT"))
        } finally {
            release.countDown()
            runCatching { server.close() }
            acceptThread.join(1_000)
            dir.deleteRecursively()
        }
    }

    @Test
    fun proxyJsonAndLoginAbortSlowDripResponsesWithinTotalWallClockDeadline() {
        val (dir, store) = newStore("osmat-slow-drip-")
        val stop = CountDownLatch(1)
        val hits = AtomicInteger(0)
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val acceptThread = Thread {
            while (!server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                hits.incrementAndGet()
                Thread {
                    runCatching {
                        sock.use { s ->
                            drainHttpRequest(s.getInputStream())
                            val out = s.getOutputStream()
                            val body = """{"ok":true,"padding":"${"a".repeat(200)}"}"""
                            val bytes = body.toByteArray(StandardCharsets.UTF_8)
                            val hdr = "HTTP/1.1 200 OK\r\n" +
                                "Content-Type: application/json; charset=utf-8\r\n" +
                                "Content-Length: ${bytes.size}\r\n" +
                                "Connection: close\r\n\r\n"
                            out.write(hdr.toByteArray(StandardCharsets.UTF_8))
                            out.flush()
                            // Drip 1 byte every 120ms so per-read SO_TIMEOUT (>= 500ms) never fires
                            for (b in bytes) {
                                if (stop.await(120, TimeUnit.MILLISECONDS)) break
                                out.write(b.toInt())
                                out.flush()
                            }
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        try {
            val baseUrl = "http://127.0.0.1:${server.localPort}"
            store.saveAgentHubConfig(baseUrl = baseUrl, token = "tok-drip")
            val client = AgentHubGatewayClient(configStore = store, json = json).apply {
                loginReadTimeoutMs = 500
            }

            // 1. proxyJson GET with allowRetry = false and readTimeoutMs = 1_000
            val proxyStartNs = System.nanoTime()
            val proxyRes = client.proxyJson("GET", "/v3/remote/sessions", null, readTimeoutMs = 1_000, allowRetry = false)
            val proxyElapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - proxyStartNs)
            assertFalse(proxyRes.ok)
            assertEquals(502, proxyRes.status)
            assertTrue("Expected proxyJson slow-drip abort <= 3000ms, got ${proxyElapsedMs}ms", proxyElapsedMs <= 3_000L)
            assertEquals("UPSTREAM_TIMEOUT", json.parseToJsonElement(proxyRes.bodyJson).jsonObject["causeCode"]?.jsonPrimitive?.content)

            // 2. login() with loginReadTimeoutMs = 500
            val loginStartNs = System.nanoTime()
            val loginRes = client.login(baseUrlOverride = baseUrl, email = "a@b.com", password = "pw")
            val loginElapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - loginStartNs)
            assertFalse(loginRes.ok)
            assertEquals(502, loginRes.status)
            assertTrue("Expected login slow-drip abort <= 2500ms, got ${loginElapsedMs}ms", loginElapsedMs <= 2_500L)
            assertEquals("UPSTREAM_TIMEOUT", json.parseToJsonElement(loginRes.bodyJson).jsonObject["causeCode"]?.jsonPrimitive?.content)

            // 3. Non-GET POST write-once safety under slow-drip
            val hitsBeforePost = hits.get()
            val postRes = client.proxyJson("POST", "/v3/remote/sessions", """{"a":1}""", readTimeoutMs = 1_000, allowRetry = true)
            assertFalse(postRes.ok)
            assertEquals(502, postRes.status)
            assertEquals("Non-GET POST must never retry on slow-drip timeout", hitsBeforePost + 1, hits.get())
        } finally {
            stop.countDown()
            runCatching { server.close() }
            acceptThread.join(1_000)
            dir.deleteRecursively()
        }
    }

    @Test
    fun proxyJsonAndLoginRejectOversizedPayloadsAtByteCapWithoutRetrying() {
        val (dir, store) = newStore("osmat-byte-cap-")
        val proxyHits = AtomicInteger(0)
        val loginHits = AtomicInteger(0)
        val oversizedJson = """{"ok":true,"blob":"${"x".repeat(12_000)}"}""".toByteArray(StandardCharsets.UTF_8)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/v3/remote/sessions") { ex ->
            proxyHits.incrementAndGet()
            ex.responseHeaders.add("Content-Type", "application/json; charset=utf-8")
            ex.sendResponseHeaders(200, oversizedJson.size.toLong())
            ex.responseBody.use { it.write(oversizedJson) }
        }
        server.createContext("/v1/auth/login") { ex ->
            loginHits.incrementAndGet()
            ex.responseHeaders.add("Content-Type", "application/json; charset=utf-8")
            ex.sendResponseHeaders(200, oversizedJson.size.toLong())
            ex.responseBody.use { it.write(oversizedJson) }
        }
        server.start()

        try {
            val baseUrl = "http://127.0.0.1:${server.address.port}"
            store.saveAgentHubConfig(baseUrl = baseUrl, token = "tok-cap")
            val client = AgentHubGatewayClient(configStore = store, json = json).apply {
                maxResponseBytes = 4_096
            }

            val proxyRes = client.proxyJson("GET", "/v3/remote/sessions", null, allowRetry = true)
            assertFalse(proxyRes.ok)
            assertEquals(502, proxyRes.status)
            assertEquals("Oversized payload must not trigger GET retries", 1, proxyHits.get())

            val loginRes = client.login(baseUrlOverride = baseUrl, email = "a@b.com", password = "pw")
            assertFalse(loginRes.ok)
            assertEquals(502, loginRes.status)
            assertEquals(1, loginHits.get())
        } finally {
            server.stop(0)
            dir.deleteRecursively()
        }
    }

    @Test
    fun hardenedHttpPathsPreserve401_403_429RetryAfterAndWriteOnceNonGetSafety() {
        val (dir, store) = newStore("osmat-http-semantics-")
        val writeCounts = AtomicInteger(0)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/v3/remote/auth401") { ex ->
            val b = """{"ok":false,"error":"unauthorized"}""".toByteArray(StandardCharsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "application/json")
            ex.sendResponseHeaders(401, b.size.toLong())
            ex.responseBody.use { it.write(b) }
        }
        server.createContext("/v3/remote/auth403") { ex ->
            val b = """{"ok":false,"error":"forbidden"}""".toByteArray(StandardCharsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "application/json")
            ex.sendResponseHeaders(403, b.size.toLong())
            ex.responseBody.use { it.write(b) }
        }
        server.createContext("/v3/remote/rate429") { ex ->
            val b = """{"ok":false,"error":"rate_limited"}""".toByteArray(StandardCharsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "application/json")
            ex.responseHeaders.add("Retry-After", "19")
            ex.sendResponseHeaders(429, b.size.toLong())
            ex.responseBody.use { it.write(b) }
        }
        server.createContext("/v3/remote/write503") { ex ->
            writeCounts.incrementAndGet()
            val b = """{"ok":false,"error":"unavailable"}""".toByteArray(StandardCharsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "application/json")
            ex.responseHeaders.add("Retry-After", "12")
            ex.sendResponseHeaders(503, b.size.toLong())
            ex.responseBody.use { it.write(b) }
        }
        server.createContext("/v1/auth/login") { ex ->
            val b = """{"ok":false,"error":"rate_limited"}""".toByteArray(StandardCharsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "application/json")
            ex.responseHeaders.add("Retry-After", "25")
            ex.sendResponseHeaders(429, b.size.toLong())
            ex.responseBody.use { it.write(b) }
        }
        server.start()

        try {
            val baseUrl = "http://127.0.0.1:${server.address.port}"
            store.saveAgentHubConfig(baseUrl = baseUrl, token = "tok-sem")
            val client = AgentHubGatewayClient(configStore = store, json = json)

            val r401 = client.proxyJson("GET", "/v3/remote/auth401", null)
            assertFalse(r401.ok)
            assertEquals(401, r401.status)

            val r403 = client.proxyJson("GET", "/v3/remote/auth403", null)
            assertFalse(r403.ok)
            assertEquals(403, r403.status)

            val r429 = client.proxyJson("GET", "/v3/remote/rate429", null)
            assertFalse(r429.ok)
            assertEquals(429, r429.status)
            assertEquals("19", r429.retryAfter)

            val login429 = client.login(baseUrlOverride = baseUrl, email = "a@b.com", password = "pw")
            assertFalse(login429.ok)
            assertEquals(429, login429.status)
            assertEquals("25", login429.retryAfter)

            for (method in listOf("POST", "PUT", "DELETE")) {
                writeCounts.set(0)
                val body = if (method == "DELETE") null else """{"cmd":"x"}"""
                val res = client.proxyJson(method, "/v3/remote/write503", body, allowRetry = true)
                assertFalse(res.ok)
                assertEquals(503, res.status)
                assertEquals("12", res.retryAfter)
                assertEquals("$method must execute strictly once (0 duplicate writes)", 1, writeCounts.get())
            }
        } finally {
            server.stop(0)
            dir.deleteRecursively()
        }
    }
}
