package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.NativeAgentHubKeepAliveStream
import dev.tanner.osmat.agenthub.NativeAgentHubScreenBackoffPolicy
import dev.tanner.osmat.agenthub.NativeAgentHubStreamPolicy
import dev.tanner.osmat.agenthub.UpstreamHttpDirective
import dev.tanner.osmat.security.SecureConfigStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.spec.SecretKeySpec

class NativeAgentHubScreenOffBackoffTest {

    private fun newTestStore(prefix: String): Pair<java.io.File, SecureConfigStore> {
        val tempDir = Files.createTempDirectory(prefix).toFile()
        val secretKey = SecretKeySpec(ByteArray(32) { 0x42 }, "AES")
        return tempDir to SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
    }

    private fun waitUntil(timeoutMs: Long = 4_000L, condition: () -> Boolean): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (condition()) return true
            Thread.sleep(15)
        }
        return condition()
    }

    private fun readHttpRequestHeaders(sock: Socket) {
        val reader = sock.getInputStream().bufferedReader(StandardCharsets.UTF_8)
        while (true) {
            val line = reader.readLine() ?: break
            if (line.isEmpty()) break
        }
    }

    private fun startMockServer(stopServer: CountDownLatch, handler: (Socket, Int) -> Unit): Pair<ServerSocket, Thread> {
        val attempt = AtomicInteger(0)
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val thread = Thread {
            while (!server.isClosed && stopServer.count > 0) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                val idx = attempt.incrementAndGet()
                Thread { sock.use { handler(it, idx) } }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }
        return server to thread
    }

    private fun withStreamHarness(
        prefix: String,
        policy: NativeAgentHubScreenBackoffPolicy = NativeAgentHubScreenBackoffPolicy(),
        initialScreenInteractive: Boolean = true,
        handler: (Socket, Int, CountDownLatch) -> Unit,
        block: (NativeAgentHubKeepAliveStream) -> Unit,
    ) {
        val stopServer = CountDownLatch(1)
        val (server, serverThread) = startMockServer(stopServer) { s, idx -> handler(s, idx, stopServer) }
        val (tempDir, configStore) = newTestStore(prefix)
        configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-screen-off")
        val stream = NativeAgentHubKeepAliveStream(
            configStore = configStore,
            agentHubClient = AgentHubGatewayClient(configStore),
            backoffPolicy = policy,
        )
        stream.setScreenInteractive(initialScreenInteractive)
        try {
            stream.start()
            block(stream)
        } finally {
            stream.close()
            stopServer.countDown()
            runCatching { server.close() }
            serverThread.join(1_000)
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun policyConstantsAndProgressionDistinguishInteractiveFromScreenOff() {
        val policy = NativeAgentHubScreenBackoffPolicy()

        assertEquals(1_000L, NativeAgentHubScreenBackoffPolicy.INITIAL_BACKOFF_MS)
        assertEquals(15_000L, NativeAgentHubScreenBackoffPolicy.MAX_BACKOFF_MS)
        assertEquals(120_000L, NativeAgentHubScreenBackoffPolicy.SCREEN_OFF_MAX_BACKOFF_MS)
        assertEquals(10_000L, NativeAgentHubScreenBackoffPolicy.HEARTBEAT_INTERVAL_MS)
        assertEquals(60_000L, NativeAgentHubScreenBackoffPolicy.SCREEN_OFF_HEARTBEAT_INTERVAL_MS)
        assertEquals(10_000L, NativeAgentHubScreenBackoffPolicy.UNCONFIGURED_IDLE_MS)
        assertEquals(60_000L, NativeAgentHubScreenBackoffPolicy.SCREEN_OFF_UNCONFIGURED_IDLE_MS)

        assertEquals(15_000L, policy.maxBackoffMs(screenInteractive = true))
        assertEquals(120_000L, policy.maxBackoffMs(screenInteractive = false))
        assertEquals(10_000L, policy.heartbeatIntervalMs(screenInteractive = true))
        assertEquals(60_000L, policy.heartbeatIntervalMs(screenInteractive = false))
        assertEquals(10_000L, policy.unconfiguredIdleMs(screenInteractive = true))
        assertEquals(60_000L, policy.unconfiguredIdleMs(screenInteractive = false))

        var interactiveBackoff = policy.initialBackoffMs
        val interactiveSteps = mutableListOf(interactiveBackoff)
        repeat(5) {
            interactiveBackoff = policy.nextBackoffMs(interactiveBackoff, screenInteractive = true)
            interactiveSteps.add(interactiveBackoff)
        }
        assertEquals(listOf(1_000L, 2_000L, 4_000L, 8_000L, 15_000L, 15_000L), interactiveSteps)

        var screenOffBackoff = policy.initialBackoffMs
        val screenOffSteps = mutableListOf(screenOffBackoff)
        repeat(8) {
            screenOffBackoff = policy.nextBackoffMs(screenOffBackoff, screenInteractive = false)
            screenOffSteps.add(screenOffBackoff)
        }
        assertEquals(
            listOf(1_000L, 2_000L, 4_000L, 8_000L, 16_000L, 32_000L, 64_000L, 120_000L, 120_000L),
            screenOffSteps,
        )

        assertEquals(
            1_000L,
            policy.advanceBackoffMs(currentBackoffMs = 64_000L, screenInteractive = true, resetRequested = true),
        )
    }

    @Test
    fun retryAfterHeaderRespectsActiveScreenStateBounds() {
        val policy = NativeAgentHubScreenBackoffPolicy()

        assertEquals(15_000L, policy.clampRetryAfterMs(90_000L, screenInteractive = true))
        assertEquals(90_000L, policy.clampRetryAfterMs(90_000L, screenInteractive = false))
        assertEquals(120_000L, policy.clampRetryAfterMs(300_000L, screenInteractive = false))
        assertEquals(50L, policy.clampRetryAfterMs(0L, screenInteractive = false))

        val interactiveDirective = NativeAgentHubStreamPolicy.classifyNon2xx(
            statusCode = 503,
            retryAfterHeader = "90",
            maxRetryAfterMs = policy.maxBackoffMs(screenInteractive = true),
        )
        assertEquals(UpstreamHttpDirective.DisconnectAndBackoff(15_000L), interactiveDirective)

        val screenOffDirective = NativeAgentHubStreamPolicy.classifyNon2xx(
            statusCode = 503,
            retryAfterHeader = "90",
            maxRetryAfterMs = policy.maxBackoffMs(screenInteractive = false),
        )
        assertEquals(UpstreamHttpDirective.DisconnectAndBackoff(90_000L), screenOffDirective)

        val screenOffClampedDirective = NativeAgentHubStreamPolicy.classifyNon2xx(
            statusCode = 503,
            retryAfterHeader = "999",
            maxRetryAfterMs = policy.maxBackoffMs(screenInteractive = false),
        )
        assertEquals(UpstreamHttpDirective.DisconnectAndBackoff(120_000L), screenOffClampedDirective)
    }

    @Test
    fun http503ReplayIncrementsReconnectCountAndGrowsBeyondInteractiveCapWhenScreenOff() {
        // 1. Default policy 503 replay (reproduces REPRO_LEAD3_KEEPALIVE and verifies reconnectCount increments)
        val defaultAttempts = CountDownLatch(3)
        withStreamHarness(
            prefix = "osmat-503-default-",
            initialScreenInteractive = false,
            handler = { s, _, _ ->
                readHttpRequestHeaders(s)
                s.getOutputStream().write(
                    "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}".toByteArray(StandardCharsets.UTF_8),
                )
                s.getOutputStream().flush()
                defaultAttempts.countDown()
            },
        ) { stream ->
            assertTrue("Expected 3 upstream 503 attempts", defaultAttempts.await(8, TimeUnit.SECONDS))
            assertTrue(
                "Expected reconnectCount >= 2 after 3 upstream 503 attempts, got ${stream.telemetry().reconnectCount}",
                waitUntil(2_000L) { stream.telemetry().reconnectCount >= 2 },
            )
        }

        // 2. Scaled policy verifying screen-off delays exceed interactive cap (15s vs 120s ratio)
        val scaledPolicy = NativeAgentHubScreenBackoffPolicy(
            initialBackoffMs = 60L,
            interactiveMaxBackoffMs = 150L,
            screenOffMaxBackoffMs = 1_200L,
            interactiveHeartbeatIntervalMs = 200L,
            screenOffHeartbeatIntervalMs = 1_200L,
        )
        val attemptTimes = CopyOnWriteArrayList<Long>()
        val sixAttempts = CountDownLatch(6)
        withStreamHarness(
            prefix = "osmat-503-scaled-",
            policy = scaledPolicy,
            initialScreenInteractive = false,
            handler = { s, _, _ ->
                readHttpRequestHeaders(s)
                attemptTimes.add(System.nanoTime())
                s.getOutputStream().write(
                    "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}".toByteArray(StandardCharsets.UTF_8),
                )
                s.getOutputStream().flush()
                sixAttempts.countDown()
            },
        ) { stream ->
            assertTrue("Expected 6 screen-off 503 attempts", sixAttempts.await(10, TimeUnit.SECONDS))
            assertTrue(
                "Expected reconnectCount >= 5 after 6 attempts, got ${stream.telemetry().reconnectCount}",
                waitUntil(2_000L) { stream.telemetry().reconnectCount >= 5 },
            )
            val gapsMs = (1 until attemptTimes.size).map { idx ->
                TimeUnit.NANOSECONDS.toMillis(attemptTimes[idx] - attemptTimes[idx - 1])
            }
            val maxGapMs = gapsMs.maxOrNull() ?: 0L
            assertTrue(
                "Expected screen-off backoff gap to exceed interactiveMaxBackoffMs (150ms), gaps=$gapsMs",
                maxGapMs > scaledPolicy.interactiveMaxBackoffMs,
            )
        }
    }

    @Test
    fun setScreenInteractiveTrueWakesSleepingRetryLoopImmediatelyAndResetsBackoff() {
        val policy = NativeAgentHubScreenBackoffPolicy(
            initialBackoffMs = 100L,
            interactiveMaxBackoffMs = 400L,
            screenOffMaxBackoffMs = 30_000L,
        )
        val firstAttemptDone = CountDownLatch(1)
        val secondAttemptSeen = CountDownLatch(1)
        val thirdAttemptSeen = CountDownLatch(1)
        val secondAttemptNanos = AtomicReference<Long>(0L)
        val thirdAttemptNanos = AtomicReference<Long>(0L)

        withStreamHarness(
            prefix = "osmat-screen-on-wake-",
            policy = policy,
            initialScreenInteractive = false,
            handler = { s, idx, stopServer ->
                readHttpRequestHeaders(s)
                val out = s.getOutputStream()
                when (idx) {
                    1 -> {
                        out.write(
                            "HTTP/1.1 503 Service Unavailable\r\nRetry-After: 30\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}"
                                .toByteArray(StandardCharsets.UTF_8),
                        )
                        out.flush()
                        firstAttemptDone.countDown()
                    }
                    2 -> {
                        secondAttemptNanos.set(System.nanoTime())
                        secondAttemptSeen.countDown()
                        out.write(
                            "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}"
                                .toByteArray(StandardCharsets.UTF_8),
                        )
                        out.flush()
                    }
                    else -> {
                        thirdAttemptNanos.set(System.nanoTime())
                        thirdAttemptSeen.countDown()
                        out.write(
                            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nX-AgentHub-Replay-Epoch: ep-wake\r\n\r\n"
                                .toByteArray(StandardCharsets.UTF_8),
                        )
                        out.flush()
                        stopServer.await(10, TimeUnit.SECONDS)
                    }
                }
            },
        ) { stream ->
            assertTrue("First 503 attempt should complete", firstAttemptDone.await(3, TimeUnit.SECONDS))
            Thread.sleep(150)

            val wakeStartNanos = System.nanoTime()
            stream.setScreenInteractive(true)

            assertTrue("Screen-on should wake 30s sleep immediately", secondAttemptSeen.await(1_500, TimeUnit.MILLISECONDS))
            val wakeLatencyMs = TimeUnit.NANOSECONDS.toMillis(secondAttemptNanos.get() - wakeStartNanos)
            assertTrue("Expected immediate screen-on wakeup < 1000ms, got ${wakeLatencyMs}ms", wakeLatencyMs < 1_000L)

            assertTrue("Third attempt should connect quickly with reset backoff", thirdAttemptSeen.await(1_500, TimeUnit.MILLISECONDS))
            val resetGapMs = TimeUnit.NANOSECONDS.toMillis(thirdAttemptNanos.get() - secondAttemptNanos.get())
            assertTrue("Expected reset initial backoff (~50-100ms), got ${resetGapMs}ms", resetGapMs < 500L)

            assertTrue("Stream should connect on attempt 3", waitUntil(2_000L) { stream.telemetry().upstreamConnected })
            assertEquals(2, stream.telemetry().reconnectCount)
        }
    }

    @Test
    fun non2xxAndInvalidSseRetriesIncrementReconnectCount() {
        val fastPolicy = NativeAgentHubScreenBackoffPolicy(
            initialBackoffMs = 60L,
            interactiveMaxBackoffMs = 120L,
            screenOffMaxBackoffMs = 240L,
        )
        val connectedAttempt = CountDownLatch(1)

        withStreamHarness(
            prefix = "osmat-reconnect-telemetry-",
            policy = fastPolicy,
            initialScreenInteractive = true,
            handler = { s, idx, stopServer ->
                readHttpRequestHeaders(s)
                val out = s.getOutputStream()
                when (idx) {
                    1 -> {
                        // BackoffOnly
                        out.write("HTTP/1.1 404 Not Found\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}".toByteArray(StandardCharsets.UTF_8))
                        out.flush()
                    }
                    2 -> {
                        // ResetCursorAndRetry
                        out.write("HTTP/1.1 400 Bad Request\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}".toByteArray(StandardCharsets.UTF_8))
                        out.flush()
                    }
                    3 -> {
                        // Invalid SSE content-type
                        out.write(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}"
                                .toByteArray(StandardCharsets.UTF_8),
                        )
                        out.flush()
                    }
                    4 -> {
                        // DisconnectAndBackoff
                        out.write("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}".toByteArray(StandardCharsets.UTF_8))
                        out.flush()
                    }
                    else -> {
                        out.write(
                            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nX-AgentHub-Replay-Epoch: ep-ok\r\n\r\n"
                                .toByteArray(StandardCharsets.UTF_8),
                        )
                        out.flush()
                        connectedAttempt.countDown()
                        stopServer.await(10, TimeUnit.SECONDS)
                    }
                }
            },
        ) { stream ->
            assertTrue("Expected upstream to connect on attempt 5", connectedAttempt.await(5, TimeUnit.SECONDS))
            assertTrue("Expected upstreamConnected=true", waitUntil(2_000L) { stream.telemetry().upstreamConnected })
            assertEquals(4, stream.telemetry().reconnectCount)
        }
    }

    @Test
    fun screenOffKeepsHealthyUpstreamOpenAndRelaxesLoopbackHeartbeatInterval() {
        val policy = NativeAgentHubScreenBackoffPolicy(
            initialBackoffMs = 100L,
            interactiveMaxBackoffMs = 400L,
            screenOffMaxBackoffMs = 3_200L,
            interactiveHeartbeatIntervalMs = 120L,
            screenOffHeartbeatIntervalMs = 900L,
        )
        val upstreamConnections = AtomicInteger(0)
        val upstreamOutRef = AtomicReference<OutputStream?>(null)
        val upstreamReady = CountDownLatch(1)

        withStreamHarness(
            prefix = "osmat-screen-off-heartbeat-",
            policy = policy,
            initialScreenInteractive = true,
            handler = { s, _, stopServer ->
                readHttpRequestHeaders(s)
                upstreamConnections.incrementAndGet()
                val out = s.getOutputStream()
                out.write(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nX-AgentHub-Replay-Epoch: ep-hb\r\n\r\n"
                        .toByteArray(StandardCharsets.UTF_8),
                )
                out.flush()
                upstreamOutRef.set(out)
                upstreamReady.countDown()
                stopServer.await(10, TimeUnit.SECONDS)
            },
        ) { stream ->
            assertTrue("Upstream should connect", upstreamReady.await(3, TimeUnit.SECONDS))
            assertTrue("Stream telemetry should report connected", waitUntil { stream.telemetry().upstreamConnected })

            val clientOut = ByteArrayOutputStream()
            val clientExited = CountDownLatch(1)
            val clientThread = Thread {
                stream.serveClientStream(null, clientOut, "127.0.0.1", 4391, "ep-hb")
                clientExited.countDown()
            }.apply { isDaemon = true; start() }

            try {
                // Interactive window (~550ms at 120ms heartbeat -> expect >= 2 heartbeats)
                Thread.sleep(550)
                val interactiveWire = clientOut.toString(StandardCharsets.UTF_8.name())
                val interactiveHeartbeats = interactiveWire.split(": keepalive\n\n").size - 1
                assertTrue(
                    "Expected >= 2 interactive heartbeats in 550ms, got $interactiveHeartbeats",
                    interactiveHeartbeats >= 2,
                )

                // Transition to screen-off: healthy upstream must remain open, heartbeat relaxes to 900ms
                stream.setScreenInteractive(false)
                Thread.sleep(150) // Let any in-flight 120ms interactive poll finish
                val baselineHeartbeats = clientOut.toString(StandardCharsets.UTF_8.name()).split(": keepalive\n\n").size - 1

                Thread.sleep(550) // Strictly shorter than 900ms screen-off heartbeat interval
                val screenOffHeartbeats =
                    (clientOut.toString(StandardCharsets.UTF_8.name()).split(": keepalive\n\n").size - 1) - baselineHeartbeats
                assertEquals(
                    "Healthy upstream must NOT disconnect on screen-off",
                    1,
                    upstreamConnections.get(),
                )
                assertTrue("Stream must remain connected while screen-off", stream.telemetry().upstreamConnected)
                assertEquals(
                    "Expected 0 heartbeats within 550ms under 900ms screen-off heartbeat interval",
                    0,
                    screenOffHeartbeats,
                )

                // Live event delivery still works immediately while screen is off
                upstreamOutRef.get()?.apply {
                    write("id: 7\nevent: approval\ndata: {\"ok\":true}\n\n".toByteArray(StandardCharsets.UTF_8))
                    flush()
                }
                assertTrue(
                    "Expected live event to reach client while screen-off",
                    waitUntil(1_500L) { clientOut.toString(StandardCharsets.UTF_8.name()).contains("id: 7") },
                )
            } finally {
                stream.close()
                clientExited.await(2, TimeUnit.SECONDS)
                clientThread.join(1_000)
            }
        }
    }
}
