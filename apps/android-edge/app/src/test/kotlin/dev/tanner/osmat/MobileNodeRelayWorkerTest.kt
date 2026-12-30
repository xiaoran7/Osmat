package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.MobileNodeRelayWorker
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * Unit tests for monotonic clock timing (heartbeat & fast-poll intervals) and pre-request
 * `wakeSeq` capture in [MobileNodeRelayWorker].
 *
 * Author: Tanner
 */
class MobileNodeRelayWorkerTest {

    private val json = Json { ignoreUnknownKeys = true }

    private data class ParsedRequest(
        val method: String,
        val target: String,
        val body: String,
    )

    private fun readHttpRequest(sock: Socket): ParsedRequest? {
        val ins: InputStream = sock.getInputStream()
        val headerBuf = StringBuilder()
        var prev = -1
        while (true) {
            val b = ins.read()
            if (b < 0) break
            headerBuf.append(b.toChar())
            if (headerBuf.length >= 4 && headerBuf.endsWith("\r\n\r\n")) break
            prev = b
        }
        if (prev == -1 && headerBuf.isEmpty()) return null
        val lines = headerBuf.toString().split("\r\n")
        val parts = lines.firstOrNull().orEmpty().split(' ')
        val method = parts.getOrNull(0).orEmpty()
        val target = parts.getOrNull(1).orEmpty()
        val contentLen = lines.drop(1)
            .firstOrNull { it.startsWith("Content-Length:", ignoreCase = true) }
            ?.substringAfter(':')?.trim()?.toIntOrNull() ?: 0
        val bodyBytes = if (contentLen > 0) {
            val buf = ByteArray(contentLen)
            var off = 0
            while (off < contentLen) {
                val n = ins.read(buf, off, contentLen - off)
                if (n <= 0) break
                off += n
            }
            buf
        } else {
            ByteArray(0)
        }
        return ParsedRequest(method, target, String(bodyBytes, StandardCharsets.UTF_8))
    }

    private fun writeJsonResponse(
        sock: Socket,
        status: Int,
        body: String,
        extraHeaders: String = "",
    ) {
        val bytes = body.toByteArray(StandardCharsets.UTF_8)
        val hdr = buildString {
            append("HTTP/1.1 $status Status\r\n")
            append("Content-Type: application/json; charset=utf-8\r\n")
            if (extraHeaders.isNotEmpty()) append(extraHeaders)
            append("Content-Length: ${bytes.size}\r\n")
            append("Connection: close\r\n\r\n")
        }
        val out = sock.getOutputStream()
        out.write(hdr.toByteArray(StandardCharsets.UTF_8))
        out.write(bytes)
        out.flush()
    }

    private fun startMockHub(
        handler: (Socket, ParsedRequest, CountDownLatch) -> Unit,
    ): Pair<ServerSocket, () -> Unit> {
        val stopServer = CountDownLatch(1)
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val acceptThread = Thread {
            while (!server.isClosed && stopServer.count > 0) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                Thread {
                    sock.use { s ->
                        val req = runCatching { readHttpRequest(s) }.getOrNull() ?: return@use
                        runCatching { handler(s, req, stopServer) }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }
        val cleanup = {
            stopServer.countDown()
            runCatching { server.close() }
            acceptThread.join(1_000)
        }
        return server to cleanup
    }

    private fun newWorker(
        prefix: String,
        port: Int,
        monotonicClockMs: () -> Long,
    ): Pair<File, MobileNodeRelayWorker> {
        val tempDir = Files.createTempDirectory(prefix).toFile()
        val store = SecureConfigStore(secretKey = SecureConfigStore.generateJvmTestKey(), storageDir = tempDir)
        store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:$port", token = "tok-relay-clock")
        val worker = MobileNodeRelayWorker(
            nodeId = "phone-clock-test",
            configStore = store,
            agentHubClient = AgentHubGatewayClient(store),
            json = json,
            isRemoteControlAllowed = { true },
            executeCommand = { _, _ -> buildJsonObject { put("ok", true) } },
            monotonicClockMs = monotonicClockMs,
        )
        return tempDir to worker
    }

    @Test
    fun `heartbeat and fast poll intervals follow monotonic clock from negative origin and zero timestamp`() {
        val fakeClockMs = AtomicLong(-50_000L)
        val heartbeatCount = AtomicInteger(0)
        val pollCount = AtomicInteger(0)
        val poll2Seen = CountDownLatch(1)
        val poll3Seen = CountDownLatch(1)
        val secondHeartbeatSeen = CountDownLatch(1)
        val poll4Entered = CountDownLatch(1)
        val poll5Seen = CountDownLatch(1)

        val (server, stopServer) = startMockHub { sock, req, stopLatch ->
            when {
                req.target.startsWith("/v3/remote/mobile-nodes/heartbeat") -> {
                    val n = heartbeatCount.incrementAndGet()
                    if (n == 2) {
                        // Record second heartbeat at exact 0L to prove 0L does not collide with unset sentinel.
                        fakeClockMs.set(0L)
                        secondHeartbeatSeen.countDown()
                    }
                    writeJsonResponse(sock, 200, """{"ok":true}""")
                }
                req.target.contains("/poll") -> {
                    when (pollCount.incrementAndGet()) {
                        1 -> {
                            // Advance >= FAST_POLL_FLOOR_MS (1000ms) so poll #2 runs without fast-poll sleep.
                            fakeClockMs.addAndGet(1_200L)
                            writeJsonResponse(sock, 200, """{"ok":true,"command":null}""")
                        }
                        2 -> {
                            poll2Seen.countDown()
                            // Total elapsed since HB #1 = 29_999ms (< 30_000ms): must NOT trigger HB #2 yet.
                            fakeClockMs.addAndGet(28_799L)
                            writeJsonResponse(sock, 200, """{"ok":true,"command":null}""")
                        }
                        3 -> {
                            poll3Seen.countDown()
                            // Cross 30_000ms heartbeat interval -> next loop must send HB #2.
                            fakeClockMs.addAndGet(1_001L)
                            writeJsonResponse(sock, 200, """{"ok":true,"command":null}""")
                        }
                        4 -> {
                            // Fast poll (elapsed = 50ms < 1000ms) after HB #2 at 0L -> must enter 2s fast-poll sleep.
                            fakeClockMs.addAndGet(50L)
                            poll4Entered.countDown()
                            writeJsonResponse(sock, 200, """{"ok":true,"command":null}""")
                        }
                        else -> {
                            poll5Seen.countDown()
                            writeJsonResponse(sock, 200, """{"ok":true,"command":null}""")
                            stopLatch.await(5, TimeUnit.SECONDS)
                        }
                    }
                }
                else -> writeJsonResponse(sock, 404, """{"ok":false}""")
            }
        }

        val (tempDir, worker) = newWorker("osmat-relay-mono-", server.localPort) { fakeClockMs.get() }
        try {
            worker.start()

            assertTrue("Poll #2 should run immediately after >= 1s monotonic poll", poll2Seen.await(2, TimeUnit.SECONDS))
            assertTrue("Poll #3 should run before 30s heartbeat threshold", poll3Seen.await(2, TimeUnit.SECONDS))
            assertTrue("Second heartbeat should fire once monotonic delta >= 30s", secondHeartbeatSeen.await(2, TimeUnit.SECONDS))
            assertTrue("Poll #4 should run after second heartbeat", poll4Entered.await(2, TimeUnit.SECONDS))

            // Fast poll #4 elapsed only 50ms on monotonic clock -> must sleep FAST_POLL_SLEEP_MS (2s), not tight-loop.
            assertFalse("Poll #5 should be throttled by fast-poll sleep", poll5Seen.await(400, TimeUnit.MILLISECONDS))
            // Heartbeat #2 recorded timestamp 0L; with clock at 50ms, no extra heartbeat should fire on wake.
            worker.wake()
            assertTrue("Wake should break fast-poll sleep promptly", poll5Seen.await(1, TimeUnit.SECONDS))
            assertEquals("Zero monotonic heartbeat timestamp must not re-trigger heartbeat", 2, heartbeatCount.get())
        } finally {
            worker.close()
            stopServer()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun `in-flight wake during heartbeat 404 and 503 backoff interrupts sleep immediately`() {
        val hbCount = AtomicInteger(0)
        val hb1Entered = CountDownLatch(1)
        val releaseHb1 = CountDownLatch(1)
        val hb2Entered = CountDownLatch(1)
        val releaseHb2 = CountDownLatch(1)
        val hb3Entered = CountDownLatch(1)
        val fakeClockMs = AtomicLong(1_000L)

        val (server, stopServer) = startMockHub { sock, req, stopLatch ->
            if (req.target.startsWith("/v3/remote/mobile-nodes/heartbeat")) {
                when (hbCount.incrementAndGet()) {
                    1 -> {
                        hb1Entered.countDown()
                        releaseHb1.await(3, TimeUnit.SECONDS)
                        // Without pre-request wakeSeq, 404 sleeps INITIAL_UNSUPPORTED_BACKOFF_MS (30s).
                        writeJsonResponse(sock, 404, """{"ok":false,"error":"NOT_FOUND"}""")
                    }
                    2 -> {
                        hb2Entered.countDown()
                        releaseHb2.await(3, TimeUnit.SECONDS)
                        // Without pre-request wakeSeq, 503 Retry-After sleeps 60s.
                        writeJsonResponse(
                            sock,
                            503,
                            """{"ok":false,"error":"OVERLOADED"}""",
                            extraHeaders = "Retry-After: 60\r\n",
                        )
                    }
                    else -> {
                        hb3Entered.countDown()
                        writeJsonResponse(sock, 200, """{"ok":true}""")
                    }
                }
            } else {
                writeJsonResponse(sock, 200, """{"ok":true,"command":null}""")
                stopLatch.await(3, TimeUnit.SECONDS)
            }
        }

        val (tempDir, worker) = newWorker("osmat-relay-hb-wake-", server.localPort) { fakeClockMs.get() }
        try {
            worker.start()

            assertTrue("Heartbeat #1 should reach mock server", hb1Entered.await(3, TimeUnit.SECONDS))
            val wake1StartNanos = System.nanoTime()
            worker.wake()
            releaseHb1.countDown()
            assertTrue("In-flight wake must interrupt heartbeat 404 backoff", hb2Entered.await(1, TimeUnit.SECONDS))
            val wake1LatencyMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - wake1StartNanos)
            assertTrue("Expected heartbeat 404 wake latency < 1000ms, got ${wake1LatencyMs}ms", wake1LatencyMs < 1_000L)

            val wake2StartNanos = System.nanoTime()
            worker.wake()
            releaseHb2.countDown()
            assertTrue("In-flight wake must interrupt heartbeat 503 Retry-After backoff", hb3Entered.await(1, TimeUnit.SECONDS))
            val wake2LatencyMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - wake2StartNanos)
            assertTrue("Expected heartbeat 503 wake latency < 1000ms, got ${wake2LatencyMs}ms", wake2LatencyMs < 1_000L)
        } finally {
            releaseHb1.countDown()
            releaseHb2.countDown()
            worker.close()
            stopServer()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun `in-flight wake during poll 404, 503, and fast poll interrupts backoff and sleep immediately`() {
        val pollCount = AtomicInteger(0)
        val poll1Entered = CountDownLatch(1)
        val releasePoll1 = CountDownLatch(1)
        val poll2Entered = CountDownLatch(1)
        val releasePoll2 = CountDownLatch(1)
        val poll3Entered = CountDownLatch(1)
        val releasePoll3 = CountDownLatch(1)
        val poll4Entered = CountDownLatch(1)
        val fakeClockMs = AtomicLong(10_000L)

        val (server, stopServer) = startMockHub { sock, req, stopLatch ->
            when {
                req.target.startsWith("/v3/remote/mobile-nodes/heartbeat") -> {
                    writeJsonResponse(sock, 200, """{"ok":true}""")
                }
                req.target.contains("/poll") -> {
                    when (pollCount.incrementAndGet()) {
                        1 -> {
                            poll1Entered.countDown()
                            releasePoll1.await(3, TimeUnit.SECONDS)
                            writeJsonResponse(sock, 404, """{"ok":false,"error":"NOT_FOUND"}""")
                        }
                        2 -> {
                            poll2Entered.countDown()
                            releasePoll2.await(3, TimeUnit.SECONDS)
                            writeJsonResponse(
                                sock,
                                503,
                                """{"ok":false,"error":"OVERLOADED"}""",
                                extraHeaders = "Retry-After: 60\r\n",
                            )
                        }
                        3 -> {
                            poll3Entered.countDown()
                            releasePoll3.await(3, TimeUnit.SECONDS)
                            // Monotonic clock did not advance (elapsed = 0 < 1000ms): would sleep 2s without pre-request wakeSeq.
                            writeJsonResponse(sock, 200, """{"ok":true,"command":null}""")
                        }
                        else -> {
                            poll4Entered.countDown()
                            writeJsonResponse(sock, 200, """{"ok":true,"command":null}""")
                            stopLatch.await(3, TimeUnit.SECONDS)
                        }
                    }
                }
                else -> writeJsonResponse(sock, 404, """{"ok":false}""")
            }
        }

        val (tempDir, worker) = newWorker("osmat-relay-poll-wake-", server.localPort) { fakeClockMs.get() }
        try {
            worker.start()

            assertTrue("Poll #1 should reach mock server", poll1Entered.await(3, TimeUnit.SECONDS))
            val wake1StartNanos = System.nanoTime()
            worker.wake()
            releasePoll1.countDown()
            assertTrue("In-flight wake must interrupt poll 404 backoff", poll2Entered.await(1, TimeUnit.SECONDS))
            val wake1LatencyMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - wake1StartNanos)
            assertTrue("Expected poll 404 wake latency < 1000ms, got ${wake1LatencyMs}ms", wake1LatencyMs < 1_000L)

            val wake2StartNanos = System.nanoTime()
            worker.wake()
            releasePoll2.countDown()
            assertTrue("In-flight wake must interrupt poll 503 Retry-After backoff", poll3Entered.await(1, TimeUnit.SECONDS))
            val wake2LatencyMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - wake2StartNanos)
            assertTrue("Expected poll 503 wake latency < 1000ms, got ${wake2LatencyMs}ms", wake2LatencyMs < 1_000L)

            val wake3StartNanos = System.nanoTime()
            worker.wake()
            releasePoll3.countDown()
            assertTrue("In-flight wake must interrupt 2s fast-poll sleep", poll4Entered.await(1, TimeUnit.SECONDS))
            val wake3LatencyMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - wake3StartNanos)
            assertTrue("Expected fast-poll wake latency < 1000ms, got ${wake3LatencyMs}ms", wake3LatencyMs < 1_000L)
        } finally {
            releasePoll1.countDown()
            releasePoll2.countDown()
            releasePoll3.countDown()
            worker.close()
            stopServer()
            tempDir.deleteRecursively()
        }
    }
}
