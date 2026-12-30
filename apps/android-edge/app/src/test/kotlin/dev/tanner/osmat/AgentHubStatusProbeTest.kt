package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.AgentHubStatusProbe
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.URI
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * Targeted JVM and loopback route tests for [AgentHubStatusProbe] and `GET /v1/agenthub/status`.
 *
 * Author: Tanner
 */
class AgentHubStatusProbeTest {

    private val json = Json { ignoreUnknownKeys = true }

    private data class LoopbackHttpResult(
        val status: Int,
        val body: String,
        val retryAfter: String?,
    )

    private fun getStatus(baseUrl: String): LoopbackHttpResult {
        val conn = (URI("$baseUrl/v1/agenthub/status").toURL().openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = 5_000
            readTimeout = 8_000
        }
        return try {
            val status = conn.responseCode
            val stream = if (status in 200..299) conn.inputStream else conn.errorStream
            val body = stream?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
            LoopbackHttpResult(status = status, body = body, retryAfter = conn.getHeaderField("Retry-After"))
        } finally {
            conn.disconnect()
        }
    }

    private fun parseObj(raw: String): JsonObject = json.parseToJsonElement(raw).jsonObject

    @Test
    fun loopbackStatusCoversUnconfigured200Success401And503RetryAfterWithoutRetries() {
        val tempRoot = Files.createTempDirectory("osmat-status-probe-").toFile()
        val upstreamHits = AtomicInteger(0)
        val responseStatus = AtomicInteger(200)
        var responseBody = """{"runners":[{"id":"r1"},{"id":"r2"}],"sessions":[{"hub_session_id":"s1"},{"hub_session_id":"s2"},{"hub_session_id":"s3"}]}"""
        var responseRetryAfter: String? = null
        val upstream = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            upstream.createContext("/v3/remote/sessions") { ex ->
                upstreamHits.incrementAndGet()
                val bytes = responseBody.toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json; charset=utf-8")
                responseRetryAfter?.let { ex.responseHeaders.add("Retry-After", it) }
                ex.sendResponseHeaders(responseStatus.get(), bytes.size.toLong())
                ex.responseBody.use { it.write(bytes) }
            }
            upstream.start()

            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            LoopbackControlServer(
                requestedPort = 0,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
            ).use { server ->
                server.start()

                // 1. Unconfigured
                val uncfg = getStatus(server.baseUrl)
                assertEquals(200, uncfg.status)
                assertNull(uncfg.retryAfter)
                val uncfgJson = parseObj(uncfg.body)
                assertEquals(true, uncfgJson["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(false, uncfgJson["configured"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(false, uncfgJson["connected"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("AGENTHUB_NOT_CONFIGURED", uncfgJson["code"]?.jsonPrimitive?.content)
                assertEquals(0, upstreamHits.get())

                // Configure gateway with secret bearer token
                val upstreamUrl = "http://127.0.0.1:${upstream.address.port}"
                val secretToken = "secret-bearer-tok-999"
                store.saveAgentHubConfig(baseUrl = upstreamUrl, token = secretToken)

                // 2. HTTP 200 success with runner & session counts
                val okRes = getStatus(server.baseUrl)
                assertEquals(200, okRes.status)
                assertNull(okRes.retryAfter)
                assertFalse(okRes.body.contains(secretToken))
                val okJson = parseObj(okRes.body)
                assertEquals(true, okJson["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(true, okJson["configured"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(true, okJson["connected"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(upstreamUrl, okJson["baseUrl"]?.jsonPrimitive?.content)
                assertEquals(true, okJson["hasAuth"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(200, okJson["statusCode"]?.jsonPrimitive?.intOrNull)
                assertEquals(2, okJson["runnersCount"]?.jsonPrimitive?.intOrNull)
                assertEquals(3, okJson["sessionsCount"]?.jsonPrimitive?.intOrNull)
                assertNull(okJson["code"])
                assertNull(okJson["causeCode"])
                assertNull(okJson["message"])
                assertNull(okJson["retryAfterMs"])
                assertEquals(1, upstreamHits.get())

                // 3. HTTP 401 unauthorized (0 retries, structured code + message, no token leak)
                upstreamHits.set(0)
                responseStatus.set(401)
                responseRetryAfter = null
                responseBody = """{"ok":false,"error":"unauthorized","message":"Session expired"}"""
                val authRes = getStatus(server.baseUrl)
                assertEquals(200, authRes.status)
                assertNull(authRes.retryAfter)
                assertFalse(authRes.body.contains(secretToken))
                val authJson = parseObj(authRes.body)
                assertEquals(false, authJson["connected"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(401, authJson["statusCode"]?.jsonPrimitive?.intOrNull)
                assertEquals("unauthorized", authJson["code"]?.jsonPrimitive?.content)
                assertEquals("Session expired", authJson["message"]?.jsonPrimitive?.content)
                assertEquals(0, authJson["runnersCount"]?.jsonPrimitive?.intOrNull)
                assertEquals(0, authJson["sessionsCount"]?.jsonPrimitive?.intOrNull)
                assertNull(authJson["retryAfterMs"])
                assertEquals(1, upstreamHits.get())

                // 4. HTTP 503 with Retry-After (0 retries: 3 probes == 3 upstream hits; Retry-After forwarded)
                upstreamHits.set(0)
                responseStatus.set(503)
                responseRetryAfter = "17"
                responseBody = """{"ok":false,"error":"service_unavailable","message":"Gateway overloaded"}"""
                repeat(3) {
                    val res503 = getStatus(server.baseUrl)
                    assertEquals(200, res503.status)
                    assertEquals("17", res503.retryAfter)
                    val j503 = parseObj(res503.body)
                    assertEquals(false, j503["connected"]?.jsonPrimitive?.booleanOrNull)
                    assertEquals(503, j503["statusCode"]?.jsonPrimitive?.intOrNull)
                    assertEquals("service_unavailable", j503["code"]?.jsonPrimitive?.content)
                    assertEquals("Gateway overloaded", j503["message"]?.jsonPrimitive?.content)
                    assertEquals(17_000L, j503["retryAfterMs"]?.jsonPrimitive?.longOrNull)
                    assertEquals(0, j503["runnersCount"]?.jsonPrimitive?.intOrNull)
                    assertEquals(0, j503["sessionsCount"]?.jsonPrimitive?.intOrNull)
                }
                assertEquals(3, upstreamHits.get())

                // 5. HTTP 429 with Retry-After
                upstreamHits.set(0)
                responseStatus.set(429)
                responseRetryAfter = "23"
                responseBody = """{"ok":false,"error":"rate_limited","message":"Slow down"}"""
                val res429 = getStatus(server.baseUrl)
                assertEquals(200, res429.status)
                assertEquals("23", res429.retryAfter)
                val j429 = parseObj(res429.body)
                assertEquals(429, j429["statusCode"]?.jsonPrimitive?.intOrNull)
                assertEquals("rate_limited", j429["code"]?.jsonPrimitive?.content)
                assertEquals(23_000L, j429["retryAfterMs"]?.jsonPrimitive?.longOrNull)
                assertEquals(1, upstreamHits.get())
            }
        } finally {
            upstream.stop(0)
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun stalledUpstreamTimesOutWithinBoundedProbeBudgetWithZeroRetries() {
        val tempRoot = Files.createTempDirectory("osmat-status-timeout-").toFile()
        val acceptCount = AtomicInteger(0)
        val releaseSockets = CountDownLatch(1)
        val silentServer = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val acceptThread = Thread {
            while (!silentServer.isClosed) {
                val sock = runCatching { silentServer.accept() }.getOrNull() ?: break
                acceptCount.incrementAndGet()
                Thread {
                    sock.use { releaseSockets.await(15, TimeUnit.SECONDS) }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${silentServer.localPort}", token = "tok-timeout")
            val observedTimeouts = mutableListOf<Pair<Int, Int>>()
            val client = AgentHubGatewayClient(
                configStore = store,
                json = json,
                openConnection = { url ->
                    val real = URI(url).toURL().openConnection() as HttpURLConnection
                    object : HttpURLConnection(real.url) {
                        override fun setConnectTimeout(timeout: Int) { real.connectTimeout = timeout }
                        override fun setReadTimeout(timeout: Int) {
                            real.readTimeout = timeout
                            observedTimeouts.add(real.connectTimeout to timeout)
                        }
                        override fun setRequestMethod(method: String?) { real.requestMethod = method }
                        override fun setInstanceFollowRedirects(followRedirects: Boolean) { real.instanceFollowRedirects = followRedirects }
                        override fun setRequestProperty(key: String?, value: String?) { real.setRequestProperty(key, value) }
                        override fun connect() = real.connect()
                        override fun disconnect() = real.disconnect()
                        override fun usingProxy(): Boolean = real.usingProxy()
                        override fun getResponseCode(): Int = real.responseCode
                        override fun getInputStream() = real.inputStream
                        override fun getErrorStream() = real.errorStream
                        override fun getHeaderField(name: String?) = real.getHeaderField(name)
                        override fun getHeaderField(n: Int) = real.getHeaderField(n)
                        override fun getContentType() = real.contentType
                    }
                },
            )

            val startedNs = System.nanoTime()
            val result = client.statusProbeResult()
            val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startedNs)

            assertTrue("Expected bounded probe <= 5000ms, got ${elapsedMs}ms", elapsedMs <= 5_000L)
            assertEquals(1, acceptCount.get())
            assertEquals(1, observedTimeouts.size)
            assertEquals(AgentHubStatusProbe.STATUS_PROBE_TIMEOUT_MS, observedTimeouts[0].first)
            assertEquals(AgentHubStatusProbe.STATUS_PROBE_TIMEOUT_MS, observedTimeouts[0].second)
            assertNull(result.retryAfter)

            val body = result.body
            assertEquals(true, body["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(true, body["configured"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(false, body["connected"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(502, body["statusCode"]?.jsonPrimitive?.intOrNull)
            assertEquals("AGENTHUB_UNREACHABLE", body["code"]?.jsonPrimitive?.content)
            assertEquals("UPSTREAM_TIMEOUT", body["causeCode"]?.jsonPrimitive?.content)
            assertNotNull(body["message"]?.jsonPrimitive?.content?.takeIf { it.isNotBlank() })
            assertEquals(0, body["runnersCount"]?.jsonPrimitive?.intOrNull)
            assertEquals(0, body["sessionsCount"]?.jsonPrimitive?.intOrNull)
        } finally {
            releaseSockets.countDown()
            runCatching { silentServer.close() }
            acceptThread.join(1_000)
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun slowChunked200ResponseTimesOutWithinTotalDeadlineAndReleasesConnection() {
        val tempRoot = Files.createTempDirectory("osmat-status-slow-chunked-").toFile()
        val requestCount = AtomicInteger(0)
        val disconnectCount = AtomicInteger(0)
        val peerClosed = CountDownLatch(1)
        val stopServer = CountDownLatch(1)
        val chunks = listOf("""{"runne""", """rs":[],""", """"sessio""", """ns":[]}""")
        val totalLen = chunks.sumOf { it.toByteArray(StandardCharsets.UTF_8).size }
        assertEquals(28, totalLen)

        val slowServer = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val acceptThread = Thread {
            while (!slowServer.isClosed) {
                val sock = runCatching { slowServer.accept() }.getOrNull() ?: break
                requestCount.incrementAndGet()
                Thread {
                    sock.use { s ->
                        val input = s.getInputStream()
                        val buf = ByteArray(1024)
                        val reqText = StringBuilder()
                        while (!reqText.contains("\r\n\r\n")) {
                            val n = runCatching { input.read(buf) }.getOrDefault(-1)
                            if (n <= 0) return@use
                            reqText.append(String(buf, 0, n, StandardCharsets.UTF_8))
                        }
                        Thread {
                            runCatching {
                                while (input.read() != -1) {
                                    // drain until peer closes
                                }
                            }
                            peerClosed.countDown()
                        }.apply { isDaemon = true; start() }

                        val out = s.getOutputStream()
                        val header = "HTTP/1.1 200 OK\r\n" +
                            "Content-Type: application/json; charset=utf-8\r\n" +
                            "Content-Length: $totalLen\r\n" +
                            "Connection: close\r\n\r\n"
                        runCatching {
                            out.write(header.toByteArray(StandardCharsets.UTF_8))
                            out.flush()
                            for ((idx, chunk) in chunks.withIndex()) {
                                if (idx > 0 && stopServer.await(1_850, TimeUnit.MILLISECONDS)) break
                                out.write(chunk.toByteArray(StandardCharsets.UTF_8))
                                out.flush()
                            }
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${slowServer.localPort}", token = "tok-slow-chunk")
            val client = AgentHubGatewayClient(
                configStore = store,
                json = json,
                openConnection = { url ->
                    val real = URI(url).toURL().openConnection() as HttpURLConnection
                    object : HttpURLConnection(real.url) {
                        override fun setConnectTimeout(timeout: Int) { real.connectTimeout = timeout }
                        override fun setReadTimeout(timeout: Int) { real.readTimeout = timeout }
                        override fun setRequestMethod(method: String?) { real.requestMethod = method }
                        override fun setInstanceFollowRedirects(followRedirects: Boolean) { real.instanceFollowRedirects = followRedirects }
                        override fun setRequestProperty(key: String?, value: String?) { real.setRequestProperty(key, value) }
                        override fun connect() = real.connect()
                        override fun disconnect() {
                            disconnectCount.incrementAndGet()
                            real.disconnect()
                        }
                        override fun usingProxy(): Boolean = real.usingProxy()
                        override fun getResponseCode(): Int = real.responseCode
                        override fun getInputStream() = real.inputStream
                        override fun getErrorStream() = real.errorStream
                        override fun getHeaderField(name: String?) = real.getHeaderField(name)
                        override fun getHeaderField(n: Int) = real.getHeaderField(n)
                        override fun getContentType() = real.contentType
                    }
                },
            )

            val startedNs = System.nanoTime()
            val result = client.statusProbeResult()
            val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startedNs)

            assertTrue("Expected total-deadline timeout <= 4500ms, got ${elapsedMs}ms", elapsedMs <= 4_500L)
            assertEquals(1, requestCount.get())
            assertTrue("Expected upstream TCP connection to be closed by client", peerClosed.await(2_500, TimeUnit.MILLISECONDS))
            assertTrue("Expected active HttpURLConnection.disconnect(), got ${disconnectCount.get()}", disconnectCount.get() >= 1)
            assertNull(result.retryAfter)

            val body = result.body
            assertEquals(true, body["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(true, body["configured"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(false, body["connected"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(502, body["statusCode"]?.jsonPrimitive?.intOrNull)
            assertEquals("AGENTHUB_UNREACHABLE", body["code"]?.jsonPrimitive?.content)
            assertEquals("UPSTREAM_TIMEOUT", body["causeCode"]?.jsonPrimitive?.content)
            assertNotNull(body["message"]?.jsonPrimitive?.content?.takeIf { it.isNotBlank() })
            assertEquals(0, body["runnersCount"]?.jsonPrimitive?.intOrNull)
            assertEquals(0, body["sessionsCount"]?.jsonPrimitive?.intOrNull)
        } finally {
            stopServer.countDown()
            runCatching { slowServer.close() }
            acceptThread.join(1_000)
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun normalizeSanitizesRetryAfterAndFallsBackToHttpStatusCode() {
        val cfg = SecureConfigStore.AgentHubGatewayConfig(
            baseUrl = "https://hub.example.org",
            token = "secret-tok",
            cookie = "",
            cfClientId = "",
            cfClientSecret = "",
        )
        val probe = AgentHubGatewayClient.GatewayCallResult(
            ok = false,
            status = 503,
            bodyJson = "plain text error",
            retryAfter = "invalid\r\nInjected: yes",
        )
        val res = AgentHubStatusProbe.normalize(cfg = cfg, probe = probe, json = json)
        assertNull(res.retryAfter)
        assertNull(res.body["retryAfterMs"])
        assertEquals("HTTP_503", res.body["code"]?.jsonPrimitive?.content)
        assertFalse(res.body.toString().contains("secret-tok"))
    }

    @Test
    fun stripsEmbeddedUrlCredentialsInNormalizeTimeoutAndLoopbackStatus() {
        val rawCfg = SecureConfigStore.AgentHubGatewayConfig(
            baseUrl = "https://alice:s3cr3t@hub.example.org/api",
            token = "tok-1",
        )
        val norm = AgentHubStatusProbe.normalize(
            cfg = rawCfg,
            probe = AgentHubGatewayClient.GatewayCallResult(ok = true, status = 200, bodyJson = """{"runners":[],"sessions":[]}"""),
            json = json,
        )
        assertEquals("https://hub.example.org/api", norm.body["baseUrl"]?.jsonPrimitive?.content)
        assertFalse(norm.body.toString().contains("s3cr3t"))
        assertFalse(norm.body.toString().contains("alice"))

        val tempRoot = Files.createTempDirectory("osmat-status-cred-").toFile()
        val upstream = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            upstream.createContext("/v3/remote/sessions") { ex ->
                val bytes = """{"runners":[{"id":"r1"}],"sessions":[]}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json; charset=utf-8")
                ex.sendResponseHeaders(200, bytes.size.toLong())
                ex.responseBody.use { it.write(bytes) }
            }
            upstream.start()

            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            // Pre-persisted raw credential-bearing URL is sanitized on read & timeout error message
            store.putSecret("agenthub_base_url", "https://alice:s3cr3t@hub.example.org")
            val timedOut = AgentHubStatusProbe.probe(
                configStore = store,
                json = json,
                totalTimeoutMs = 50L,
                executeProbe = { _, _, _, _ ->
                    Thread.sleep(300L)
                    AgentHubGatewayClient.GatewayCallResult(ok = false, status = 502, bodyJson = "{}")
                },
            )
            assertEquals("https://hub.example.org", timedOut.body["baseUrl"]?.jsonPrimitive?.content)
            assertEquals("UPSTREAM_TIMEOUT", timedOut.body["causeCode"]?.jsonPrimitive?.content)
            assertFalse(timedOut.body.toString().contains("s3cr3t"))
            assertFalse(timedOut.body.toString().contains("alice"))

            // Saving credential-bearing URL strips userinfo so AgentHubGatewayClient connects cleanly
            val cleanUpstream = "http://127.0.0.1:${upstream.address.port}"
            store.saveAgentHubConfig(baseUrl = "http://bob:topsecret@127.0.0.1:${upstream.address.port}", token = "tok-2")
            LoopbackControlServer(
                requestedPort = 0,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
            ).use { server ->
                server.start()
                val res = getStatus(server.baseUrl)
                assertEquals(200, res.status)
                assertFalse(res.body.contains("topsecret"))
                assertFalse(res.body.contains("bob"))
                val obj = parseObj(res.body)
                assertEquals(true, obj["connected"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(cleanUpstream, obj["baseUrl"]?.jsonPrimitive?.content)
                assertEquals(1, obj["runnersCount"]?.jsonPrimitive?.intOrNull)
            }
        } finally {
            upstream.stop(0)
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun burstProbesRespectBoundedExecutorConcurrencyAndRejectExcessCleanly() {
        val tempRoot = Files.createTempDirectory("osmat-status-burst-").toFile()
        val active = AtomicInteger(0)
        val peakActive = AtomicInteger(0)
        val started = CountDownLatch(AgentHubStatusProbe.MAX_CONCURRENT_PROBES)
        val release = CountDownLatch(1)
        val totalCalls = 18
        val callerDone = CountDownLatch(totalCalls)
        val results = java.util.concurrent.CopyOnWriteArrayList<AgentHubStatusProbe.StatusProbeResult>()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:4399", token = "tok-burst")

            val threads = (0 until totalCalls).map {
                Thread {
                    try {
                        val res = AgentHubStatusProbe.probe(
                            configStore = store,
                            json = json,
                            totalTimeoutMs = 2_000L,
                            executeProbe = { _, _, _, _ ->
                                val cur = active.incrementAndGet()
                                peakActive.accumulateAndGet(cur, ::maxOf)
                                started.countDown()
                                try {
                                    release.await(2, TimeUnit.SECONDS)
                                    AgentHubGatewayClient.GatewayCallResult(
                                        ok = true,
                                        status = 200,
                                        bodyJson = """{"runners":[{"id":"r1"}],"sessions":[]}""",
                                    )
                                } finally {
                                    active.decrementAndGet()
                                }
                            },
                        )
                        results.add(res)
                    } finally {
                        callerDone.countDown()
                    }
                }.apply { isDaemon = true; start() }
            }

            assertTrue("Expected worker pool to reach max concurrency", started.await(2, TimeUnit.SECONDS))
            Thread.sleep(150L)
            assertTrue(
                "Expected peak concurrency <= ${AgentHubStatusProbe.MAX_CONCURRENT_PROBES}, got ${peakActive.get()}",
                peakActive.get() <= AgentHubStatusProbe.MAX_CONCURRENT_PROBES,
            )
            release.countDown()
            assertTrue("All burst callers should complete promptly", callerDone.await(5, TimeUnit.SECONDS))
            threads.forEach { it.join(1_000) }

            assertEquals(totalCalls, results.size)
            val busyCount = results.count { it.body["code"]?.jsonPrimitive?.content == "STATUS_PROBE_BUSY" }
            assertTrue("Expected excess burst probes to fast-fail with STATUS_PROBE_BUSY, got $busyCount", busyCount >= 1)
            assertTrue("Expected at least ${AgentHubStatusProbe.MAX_CONCURRENT_PROBES} probes to succeed", results.count { it.body["connected"]?.jsonPrimitive?.booleanOrNull == true } >= AgentHubStatusProbe.MAX_CONCURRENT_PROBES)
        } finally {
            release.countDown()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun midFlightAccountOrConfigChangeDiscardsStaleProbeResultBeforeNormalize() {
        val tempRoot = Files.createTempDirectory("osmat-status-fence-").toFile()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            store.saveAgentHubConfig(baseUrl = "https://acct-a.example.org", token = "tok-a")

            // 1. Account generation changes mid-flight
            val gen = java.util.concurrent.atomic.AtomicLong(1L)
            val genSwitched = AgentHubStatusProbe.probe(
                configStore = store,
                json = json,
                accountGenerationProvider = { gen.get() },
                executeProbe = { _, _, _, _ ->
                    gen.incrementAndGet()
                    AgentHubGatewayClient.GatewayCallResult(
                        ok = true,
                        status = 200,
                        bodyJson = """{"runners":[{"id":"r-stale"}],"sessions":[{"hub_session_id":"s-stale"}]}""",
                    )
                },
            )
            assertEquals(false, genSwitched.body["connected"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(499, genSwitched.body["statusCode"]?.jsonPrimitive?.intOrNull)
            assertEquals("CLIENT_ABORTED", genSwitched.body["code"]?.jsonPrimitive?.content)
            assertEquals(0, genSwitched.body["runnersCount"]?.jsonPrimitive?.intOrNull)
            assertEquals(0, genSwitched.body["sessionsCount"]?.jsonPrimitive?.intOrNull)

            // 2. Config identity changes mid-flight (switch to account B without bumping gen)
            val cfgSwitched = AgentHubStatusProbe.probe(
                configStore = store,
                json = json,
                executeProbe = { _, _, _, _ ->
                    store.saveAgentHubConfig(baseUrl = "https://acct-b.example.org", token = "tok-b")
                    AgentHubGatewayClient.GatewayCallResult(
                        ok = true,
                        status = 200,
                        bodyJson = """{"runners":[{"id":"r-a1"},{"id":"r-a2"}],"sessions":[{"hub_session_id":"s-a1"}]}""",
                    )
                },
            )
            assertEquals(false, cfgSwitched.body["connected"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("https://acct-b.example.org", cfgSwitched.body["baseUrl"]?.jsonPrimitive?.content)
            assertEquals(499, cfgSwitched.body["statusCode"]?.jsonPrimitive?.intOrNull)
            assertEquals("CLIENT_ABORTED", cfgSwitched.body["code"]?.jsonPrimitive?.content)
            assertEquals(0, cfgSwitched.body["runnersCount"]?.jsonPrimitive?.intOrNull)
            assertEquals(0, cfgSwitched.body["sessionsCount"]?.jsonPrimitive?.intOrNull)

            // 3. Config cleared mid-flight -> returns unconfigured instead of stale connected status
            val cleared = AgentHubStatusProbe.probe(
                configStore = store,
                json = json,
                executeProbe = { _, _, _, _ ->
                    store.saveAgentHubConfig(baseUrl = "", clearAuth = true)
                    AgentHubGatewayClient.GatewayCallResult(
                        ok = true,
                        status = 200,
                        bodyJson = """{"runners":[{"id":"r-old"}],"sessions":[]}""",
                    )
                },
            )
            assertEquals(false, cleared.body["configured"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(false, cleared.body["connected"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("AGENTHUB_NOT_CONFIGURED", cleared.body["code"]?.jsonPrimitive?.content)
        } finally {
            tempRoot.deleteRecursively()
        }
    }
}
