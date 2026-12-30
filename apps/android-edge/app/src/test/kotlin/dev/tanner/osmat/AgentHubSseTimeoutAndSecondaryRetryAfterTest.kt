package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
import dev.tanner.osmat.agenthub.AndroidCrossDevicePcClient
import dev.tanner.osmat.agenthub.MobileNodeRelayWorker
import dev.tanner.osmat.agenthub.NativeAgentHubStreamPolicy
import dev.tanner.osmat.agenthub.RetryAfterHeaderCodec
import dev.tanner.osmat.keepalive.RemoteWork
import dev.tanner.osmat.keepalive.RemoteWorkMonitor
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import javax.crypto.spec.SecretKeySpec

/**
 * Unit tests for:
 * - Pre-header 10s SSE readTimeout -> 65s post-200 SSE upgrade & 64 KiB non-2xx error body cap
 * - MobileNodeRelayWorker.postCommandResult Retry-After honoring on HTTP 429 & 503
 * - RemoteWorkMonitor Retry-After honoring on 429/503 and watched state preservation on 429
 * - AndroidCrossDevicePcClient.buildPeersResponseJson() 401/403/429 propagation from both endpoints
 *
 * Author: Tanner
 */
@OptIn(ExperimentalCoroutinesApi::class)
class AgentHubSseTimeoutAndSecondaryRetryAfterTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun newStore(prefix: String): Pair<java.io.File, SecureConfigStore> {
        val dir = Files.createTempDirectory(prefix).toFile()
        val key = SecretKeySpec(ByteArray(32) { 0x62 }, "AES")
        return dir to SecureConfigStore(secretKey = key, storageDir = dir)
    }

    private class RecordingSseConnection(
        url: URL,
        private val status: Int,
        private val respContentType: String?,
        private val bodyBytes: ByteArray = ByteArray(0),
        private val errorBytes: ByteArray = ByteArray(0),
        private val headers: Map<String, String> = emptyMap(),
    ) : HttpURLConnection(url) {
        val readTimeoutHistory = mutableListOf<Int>()
        var readTimeoutDuringStatusRead: Int = -1
        var bytesReadFromErrorStream: Int = 0

        override fun setReadTimeout(timeout: Int) {
            super.setReadTimeout(timeout)
            readTimeoutHistory.add(timeout)
        }

        override fun getResponseCode(): Int {
            readTimeoutDuringStatusRead = readTimeout
            return status
        }

        override fun getContentType(): String? = respContentType

        override fun getHeaderField(name: String?): String? {
            if (name == null) return null
            return headers.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value
        }

        override fun getInputStream(): InputStream = ByteArrayInputStream(bodyBytes)

        override fun getErrorStream(): InputStream = object : InputStream() {
            private var pos = 0
            override fun read(): Int {
                if (pos >= errorBytes.size) return -1
                bytesReadFromErrorStream += 1
                return errorBytes[pos++].toInt() and 0xff
            }

            override fun read(b: ByteArray, off: Int, len: Int): Int {
                if (pos >= errorBytes.size) return -1
                val count = minOf(len, errorBytes.size - pos)
                System.arraycopy(errorBytes, pos, b, off, count)
                pos += count
                bytesReadFromErrorStream += count
                return count
            }
        }

        override fun connect() = Unit
        override fun disconnect() = Unit
        override fun usingProxy(): Boolean = false
    }

    @Test
    fun sseProxyConfigures65sReadTimeoutBeforeConnectWithoutPostHeaderMutation() {
        val (dir, store) = newStore("osmat-sse-timeout-")
        try {
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:4399", token = "tok-1")

            lateinit var okConn: RecordingSseConnection
            val okClient = AgentHubGatewayClient(
                configStore = store,
                openConnection = { rawUrl ->
                    RecordingSseConnection(
                        url = URL(rawUrl),
                        status = 200,
                        respContentType = "text/event-stream; charset=utf-8",
                        bodyBytes = ": ok\n\n".toByteArray(StandardCharsets.UTF_8),
                    ).also { okConn = it }
                },
            )
            val okOut = ByteArrayOutputStream()
            okClient.proxySseStream("", null, okOut, "127.0.0.1", 4391)
            assertEquals(AgentHubGatewayClient.SSE_READ_TIMEOUT_MS, okConn.readTimeoutDuringStatusRead)
            assertEquals(listOf(AgentHubGatewayClient.SSE_READ_TIMEOUT_MS), okConn.readTimeoutHistory)
            assertTrue(okOut.toString(StandardCharsets.UTF_8.name()).contains("HTTP/1.1 200 OK"))

            lateinit var htmlConn: RecordingSseConnection
            val htmlClient = AgentHubGatewayClient(
                configStore = store,
                openConnection = { rawUrl ->
                    RecordingSseConnection(
                        url = URL(rawUrl),
                        status = 200,
                        respContentType = "text/html; charset=utf-8",
                    ).also { htmlConn = it }
                },
            )
            val htmlOut = ByteArrayOutputStream()
            htmlClient.proxySseStream("", null, htmlOut, "127.0.0.1", 4391)
            assertEquals(AgentHubGatewayClient.SSE_READ_TIMEOUT_MS, htmlConn.readTimeoutDuringStatusRead)
            assertEquals(listOf(AgentHubGatewayClient.SSE_READ_TIMEOUT_MS), htmlConn.readTimeoutHistory)
            assertTrue(htmlOut.toString(StandardCharsets.UTF_8.name()).contains("HTTP/1.1 502"))

            val nativeConn = NativeAgentHubStreamPolicy.openUpstreamSseConnection(
                targetUrl = "http://127.0.0.1:4399/v3/remote/stream",
                connectTimeoutMs = 10_000,
                sentCursor = null,
                attachCredentials = {},
            )
            try {
                assertEquals(AgentHubGatewayClient.SSE_READ_TIMEOUT_MS, nativeConn.readTimeout)
            } finally {
                runCatching { nativeConn.disconnect() }
            }
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun sseProxyCapsNon2xxErrorBodyReadAt64KiB() {
        val oversized = ByteArray(150_000) { 'x'.code.toByte() }
        val bounded = RetryAfterHeaderCodec.readBoundedUtf8(ByteArrayInputStream(oversized))
        assertEquals(RetryAfterHeaderCodec.MAX_ERROR_BODY_BYTES, bounded.toByteArray(StandardCharsets.UTF_8).size)

        val (dir, store) = newStore("osmat-sse-err-cap-")
        try {
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:4399", token = "tok-cap")
            lateinit var errConn: RecordingSseConnection
            val client = AgentHubGatewayClient(
                configStore = store,
                openConnection = { rawUrl ->
                    RecordingSseConnection(
                        url = URL(rawUrl),
                        status = 503,
                        respContentType = "text/plain",
                        errorBytes = oversized,
                        headers = mapOf("Retry-After" to "30"),
                    ).also { errConn = it }
                },
            )
            val out = ByteArrayOutputStream()
            client.proxySseStream("", null, out, "127.0.0.1", 4391)
            assertEquals(RetryAfterHeaderCodec.MAX_ERROR_BODY_BYTES, errConn.bytesReadFromErrorStream)
            assertEquals(listOf(AgentHubGatewayClient.SSE_READ_TIMEOUT_MS), errConn.readTimeoutHistory)
            val wire = out.toString(StandardCharsets.UTF_8.name())
            assertTrue(wire.startsWith("HTTP/1.1 503"))
            assertTrue(wire.contains("Retry-After: 30\r\n"))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun mobileNodeRelayPostCommandResultHonorsRetryAfterOn429And503() {
        val (dir, store) = newStore("osmat-relay-retry-after-")
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val alive = AtomicBoolean(true)
        val resultAttempts = AtomicInteger(0)
        val attemptNanos = CopyOnWriteArrayList<Long>()
        val acceptThread = Thread {
            while (alive.get() && !server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                Thread {
                    runCatching {
                        sock.use { s ->
                            val reader = s.getInputStream().bufferedReader(StandardCharsets.UTF_8)
                            val reqLine = reader.readLine().orEmpty()
                            var contentLen = 0
                            while (true) {
                                val line = reader.readLine() ?: break
                                if (line.isEmpty()) break
                                if (line.startsWith("Content-Length:", ignoreCase = true)) {
                                    contentLen = line.substringAfter(':').trim().toIntOrNull() ?: 0
                                }
                            }
                            if (contentLen > 0) {
                                val buf = CharArray(contentLen)
                                var off = 0
                                while (off < contentLen) {
                                    val n = reader.read(buf, off, contentLen - off)
                                    if (n <= 0) break
                                    off += n
                                }
                            }
                            val target = reqLine.split(' ').getOrNull(1).orEmpty()
                            val (status, extraHeaders, body) = if (target.endsWith("/result")) {
                                val n = resultAttempts.incrementAndGet()
                                attemptNanos.add(System.nanoTime())
                                when (n) {
                                    1 -> Triple(429, "Retry-After: 1\r\n", """{"ok":false,"error":"rate_limited"}""")
                                    2 -> Triple(503, "Retry-After: 1\r\n", """{"ok":false,"error":"service_unavailable"}""")
                                    else -> Triple(200, "", """{"ok":true}""")
                                }
                            } else {
                                Triple(200, "", """{"ok":true}""")
                            }
                            val bytes = body.toByteArray(StandardCharsets.UTF_8)
                            val resp = "HTTP/1.1 $status OK\r\nContent-Type: application/json\r\n" +
                                extraHeaders + "Content-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
                            s.getOutputStream().write(resp.toByteArray(StandardCharsets.UTF_8))
                            s.getOutputStream().write(bytes)
                            s.getOutputStream().flush()
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        try {
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-relay")
            val gateway = AgentHubGatewayClient(store, json)
            val worker = MobileNodeRelayWorker(
                nodeId = "node-1",
                configStore = store,
                agentHubClient = gateway,
                json = json,
                isRemoteControlAllowed = { true },
                executeCommand = { _, _ -> buildJsonObject { put("ok", true) } },
            )
            assertEquals(
                45_000L,
                worker.computeFailureDelayMs(
                    AgentHubGatewayClient.GatewayCallResult(false, 429, "{}", retryAfter = "45"),
                    fallbackBackoffMs = 250L,
                ),
            )
            assertEquals(
                20_000L,
                worker.computeFailureDelayMs(
                    AgentHubGatewayClient.GatewayCallResult(false, 503, "{}", retryAfter = "20"),
                    fallbackBackoffMs = 750L,
                ),
            )
            assertEquals(
                250L,
                worker.computeFailureDelayMs(
                    AgentHubGatewayClient.GatewayCallResult(false, 502, "{}", retryAfter = "30"),
                    fallbackBackoffMs = 250L,
                ),
            )

            assertTrue(
                worker.handlePollBody(
                    """{"command":{"command_id":"cmd-ra-1","action":"observe","params":{}}}""",
                    inline = true,
                ),
            )
            assertEquals("Expected 3 result POST attempts (429 -> 503 -> 200)", 3, resultAttempts.get())
            val gap429Ms = TimeUnit.NANOSECONDS.toMillis(attemptNanos[1] - attemptNanos[0])
            val gap503Ms = TimeUnit.NANOSECONDS.toMillis(attemptNanos[2] - attemptNanos[1])
            assertTrue("Expected >= 800ms honoring 429 Retry-After: 1 instead of 250ms, got ${gap429Ms}ms", gap429Ms >= 800L)
            assertTrue("Expected >= 800ms honoring 503 Retry-After: 1 instead of 750ms, got ${gap503Ms}ms", gap503Ms >= 800L)
        } finally {
            alive.set(false)
            runCatching { server.close() }
            runCatching { acceptThread.join(1_000) }
            dir.deleteRecursively()
        }
    }

    @Test
    fun remoteWorkMonitorHonorsRetryAfterOn429And503AndPreservesStateOn429() = runTest {
        val (dir, store) = newStore("osmat-rwm-429-")
        try {
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:4399", token = "tok-rwm")
            val gateway429 = AgentHubGatewayClient(
                configStore = store,
                openConnection = { rawUrl ->
                    RecordingSseConnection(
                        url = URL(rawUrl),
                        status = 429,
                        respContentType = "application/json",
                        errorBytes = """{"ok":false,"error":"rate_limited"}""".toByteArray(StandardCharsets.UTF_8),
                        headers = mapOf("Retry-After" to "45"),
                    )
                },
            )
            val work = RemoteWork(
                runnerId = "pc-1",
                hubSessionId = "hub-1",
                turnId = "turn-1",
                startedAtMs = 1_000L,
                state = "running",
                start = true,
            )
            val defaultRes = RemoteWorkMonitor.defaultPollGateway(gateway429, mapOf(work.key to work))
            assertEquals(429, defaultRes.status)
            assertEquals("45", defaultRes.retryAfter)
            assertTrue("HTTP 429 must not emit offline updates", defaultRes.updates.isEmpty())

            val dispatcher = StandardTestDispatcher(testScheduler)
            val pollCount = AtomicInteger(0)
            val monitor = RemoteWorkMonitor(
                onChange = {},
                onFinish = {},
                scope = this,
                ioDispatcher = dispatcher,
                pollGateway = { _, _ ->
                    when (pollCount.incrementAndGet()) {
                        1 -> RemoteWorkMonitor.GatewayPollResult(429, emptyList(), retryAfter = "45")
                        2 -> RemoteWorkMonitor.GatewayPollResult(503, emptyList(), retryAfter = "20")
                        else -> RemoteWorkMonitor.GatewayPollResult(200, emptyList())
                    }
                },
            )
            monitor.bind(gateway429)
            monitor.setBackground(true)
            monitor.update(work)
            runCurrent()

            assertEquals(1, pollCount.get())
            assertEquals("running", monitor.visibleWork().single().state)

            advanceTimeBy(44_000L)
            runCurrent()
            assertEquals("Must wait full 45s Retry-After on 429", 1, pollCount.get())
            assertEquals("running", monitor.visibleWork().single().state)

            advanceTimeBy(1_500L)
            runCurrent()
            assertEquals(2, pollCount.get())

            advanceTimeBy(19_000L)
            runCurrent()
            assertEquals("Must wait full 20s Retry-After on 503", 2, pollCount.get())

            advanceTimeBy(1_500L)
            runCurrent()
            assertEquals(3, pollCount.get())
            monitor.setBackground(false)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun crossDevicePeersPropagates401_403_429FromSessionsAndMobileNodes() {
        val (dir, store) = newStore("osmat-peers-err-")
        try {
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:4399", token = "tok-peers")

            fun runCase(
                sessionsStatus: Int,
                sessionsRetryAfter: String? = null,
                mobileStatus: Int = 200,
                mobileRetryAfter: String? = null,
            ): AgentHubGatewayClient.GatewayCallResult {
                val client = AgentHubGatewayClient(
                    configStore = store,
                    openConnection = { rawUrl ->
                        val isMobile = rawUrl.contains("/v3/remote/mobile-nodes")
                        val status = if (isMobile) mobileStatus else sessionsStatus
                        val retryAfter = if (isMobile) mobileRetryAfter else sessionsRetryAfter
                        val okBody = if (isMobile) """{"ok":true,"nodes":[]}""" else """{"ok":true,"runners":[]}"""
                        val errBody = """{"ok":false,"error":"HTTP_$status"}"""
                        RecordingSseConnection(
                            url = URL(rawUrl),
                            status = status,
                            respContentType = "application/json",
                            bodyBytes = okBody.toByteArray(StandardCharsets.UTF_8),
                            errorBytes = errBody.toByteArray(StandardCharsets.UTF_8),
                            headers = if (retryAfter != null) mapOf("Retry-After" to retryAfter) else emptyMap(),
                        )
                    },
                )
                val pcClient = AndroidCrossDevicePcClient(
                    agentHubClient = client,
                    json = json,
                    getConfig = { AndroidCrossDeviceBridge.CrossDeviceConfig() },
                )
                return pcClient.buildPeersResponseJson()
            }

            // /v3/remote/sessions -> 401, 403, 429
            for (code in listOf(401, 403)) {
                val res = runCase(sessionsStatus = code)
                assertFalse(res.ok)
                assertEquals(code, res.status)
                assertNull(res.retryAfter)
            }
            val sess429 = runCase(sessionsStatus = 429, sessionsRetryAfter = "42")
            assertFalse(sess429.ok)
            assertEquals(429, sess429.status)
            assertEquals("42", sess429.retryAfter)

            // /v3/remote/mobile-nodes -> 401, 403, 429
            for (code in listOf(401, 403)) {
                val res = runCase(sessionsStatus = 200, mobileStatus = code)
                assertFalse(res.ok)
                assertEquals(code, res.status)
                assertNull(res.retryAfter)
            }
            val mobile429 = runCase(sessionsStatus = 200, mobileStatus = 429, mobileRetryAfter = "37")
            assertFalse(mobile429.ok)
            assertEquals(429, mobile429.status)
            assertEquals("37", mobile429.retryAfter)

            // Non-auth/non-429 failure on mobile-nodes still degrades to 200 + warning
            val mobile500 = runCase(sessionsStatus = 200, mobileStatus = 500)
            assertTrue(mobile500.ok)
            assertEquals(200, mobile500.status)
            val parsed = json.parseToJsonElement(mobile500.bodyJson).jsonObject
            assertTrue(parsed["warning"]?.jsonPrimitive?.content.orEmpty().isNotBlank())
        } finally {
            dir.deleteRecursively()
        }
    }
}
