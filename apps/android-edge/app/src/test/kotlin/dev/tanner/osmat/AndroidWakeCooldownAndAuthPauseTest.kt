package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.MobileNodeRelayWorker
import dev.tanner.osmat.agenthub.NativeAgentHubKeepAliveStream
import dev.tanner.osmat.agenthub.NativeAgentHubScreenBackoffPolicy
import dev.tanner.osmat.agenthub.NativeAgentHubStreamPolicy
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
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import javax.crypto.spec.SecretKeySpec

/**
 * Regression tests for per-component wake cooldown guards (HTTP 429/503 Retry-After)
 * and RemoteWorkMonitor HTTP 401/403 auth-pause latching.
 * Author: Tanner
 */
@OptIn(ExperimentalCoroutinesApi::class)
class AndroidWakeCooldownAndAuthPauseTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun newStore(prefix: String): Pair<File, SecureConfigStore> {
        val dir = Files.createTempDirectory(prefix).toFile()
        val key = SecretKeySpec(ByteArray(32) { 0x63 }, "AES")
        return dir to SecureConfigStore(secretKey = key, storageDir = dir)
    }

    private fun waitUntil(timeoutMs: Long = 4_000L, predicate: () -> Boolean): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (predicate()) return true
            Thread.sleep(15)
        }
        return predicate()
    }

    private fun readRequestTarget(sock: Socket): String {
        val reader = sock.getInputStream().bufferedReader(StandardCharsets.UTF_8)
        val firstLine = reader.readLine().orEmpty()
        while (true) {
            val line = reader.readLine() ?: break
            if (line.isEmpty()) break
        }
        return firstLine.split(' ').getOrNull(1).orEmpty()
    }

    private fun writeHttpResponse(
        sock: Socket,
        status: Int,
        body: String,
        headers: Map<String, String> = emptyMap(),
    ) {
        val bytes = body.toByteArray(StandardCharsets.UTF_8)
        val raw = buildString {
            append("HTTP/1.1 ").append(status).append(" Status\r\n")
            if (headers.keys.none { it.equals("Content-Type", ignoreCase = true) }) {
                append("Content-Type: application/json; charset=utf-8\r\n")
            }
            for ((k, v) in headers) {
                append(k).append(": ").append(v).append("\r\n")
            }
            append("Content-Length: ").append(bytes.size).append("\r\n")
            append("Connection: close\r\n\r\n")
        }.toByteArray(StandardCharsets.UTF_8)
        sock.getOutputStream().write(raw)
        sock.getOutputStream().write(bytes)
        sock.getOutputStream().flush()
    }

    private fun startMockServer(
        handler: (Socket, String, Int) -> Unit,
    ): Triple<ServerSocket, CountDownLatch, () -> Unit> {
        val stop = CountDownLatch(1)
        val count = AtomicInteger(0)
        val server = ServerSocket(0, 32, InetAddress.getByName("127.0.0.1"))
        val thread = Thread {
            while (!server.isClosed && stop.count > 0) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                val idx = count.incrementAndGet()
                Thread {
                    sock.use { s ->
                        val target = runCatching { readRequestTarget(s) }.getOrNull().orEmpty()
                        if (target.isNotEmpty()) runCatching { handler(s, target, idx) }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }
        val cleanup = {
            stop.countDown()
            runCatching { server.close() }
            thread.join(1_000)
        }
        return Triple(server, stop, cleanup)
    }

    @Test
    fun streamPolicyCooldownHelpersTrackMonotonicDeadlineAndWakeGuard() {
        val now = 1_000_000_000L
        assertEquals(0L, NativeAgentHubStreamPolicy.computeCooldownDeadlineNanos(0L, now))
        val deadline = NativeAgentHubStreamPolicy.computeCooldownDeadlineNanos(2_500L, now)
        assertEquals(3_500_000_000L, deadline)
        assertEquals(2_500L, NativeAgentHubStreamPolicy.remainingCooldownMs(deadline, now))
        assertTrue(NativeAgentHubStreamPolicy.isCooldownActive(deadline, now))
        assertFalse(NativeAgentHubStreamPolicy.shouldWakeOnScreenInteractive(true, false, deadline, now))
        assertFalse(NativeAgentHubStreamPolicy.shouldWakeOnScreenInteractive(true, true, 0L, now))
        assertTrue(NativeAgentHubStreamPolicy.shouldWakeOnScreenInteractive(true, false, 0L, now))
        assertTrue(NativeAgentHubStreamPolicy.shouldWakeOnScreenInteractive(true, false, deadline, deadline))
        assertEquals(0L, NativeAgentHubStreamPolicy.remainingCooldownMs(deadline, deadline))

        var fakeNow = now
        val sleeps = mutableListOf<Long>()
        NativeAgentHubStreamPolicy.waitForCooldown(
            deadlineNanos = deadline,
            nowNanos = { fakeNow },
            shouldContinue = { true },
            awaitMs = { ms ->
                sleeps.add(ms)
                // First wake is spurious after 500ms; second completes the deadline.
                fakeNow += if (sleeps.size == 1) TimeUnit.MILLISECONDS.toNanos(500L) else TimeUnit.MILLISECONDS.toNanos(ms)
            },
        )
        assertEquals(listOf(2_500L, 2_000L), sleeps)
    }

    @Test
    fun remoteWorkMonitorLatches401AcrossLifecyclePreservesAuthOfflineAndResumesOnRefreshOrRebind() = runTest {
        val (dir, store) = newStore("osmat-monitor-401-latch")
        try {
            val gateway1 = AgentHubGatewayClient(store)
            val gateway2 = AgentHubGatewayClient(store)
            val dispatcher = StandardTestDispatcher(testScheduler)
            val scope = RemoteWorkMonitor.defaultScope(dispatcher)
            val pollCalls = AtomicInteger(0)
            val nextStatus = AtomicInteger(401)

            val work = RemoteWork("pc-1", "hub-1", "t-1", 1_000L, state = "running", start = true)
            val monitor = RemoteWorkMonitor(
                onChange = {},
                onFinish = {},
                scope = scope,
                ioDispatcher = dispatcher,
                nowNanos = { TimeUnit.MILLISECONDS.toNanos(testScheduler.currentTime + 1L) },
                pollGateway = { _, requested ->
                    pollCalls.incrementAndGet()
                    val status = nextStatus.get()
                    val updates = if (status == 200) {
                        requested.values.map { it.copy(state = "running", start = false) }
                    } else {
                        emptyList()
                    }
                    RemoteWorkMonitor.GatewayPollResult(status, updates)
                },
            )

            monitor.bind(gateway1)
            monitor.setBackground(true)
            monitor.update(work)
            runCurrent()

            assertEquals(1, pollCalls.get())
            assertEquals("auth", monitor.visibleWork().single().state)

            // Offline -> online -> foreground/background -> update -> same-client bind -> screen-on must NOT re-poll
            monitor.setNetworkAvailable(false)
            runCurrent()
            assertEquals("auth", monitor.visibleWork().single().state)

            monitor.setNetworkAvailable(true)
            runCurrent()
            assertEquals("auth", monitor.visibleWork().single().state)

            monitor.setBackground(false)
            monitor.setBackground(true)
            runCurrent()

            monitor.update(work.copy(start = false, step = "still running"))
            runCurrent()

            monitor.bind(gateway1)
            runCurrent()

            monitor.onScreenInteractiveChanged(false)
            monitor.onScreenInteractiveChanged(true)
            advanceTimeBy(RemoteWorkMonitor.MAX_RETRY_MS * 2)
            runCurrent()

            assertEquals("Expected exactly 1 poll across all lifecycle transitions while authPaused", 1, pollCalls.get())
            assertEquals("auth", monitor.visibleWork().single().state)

            // Explicit auth refresh clears latch and resumes polling immediately
            nextStatus.set(200)
            monitor.onAuthRefreshed()
            runCurrent()
            assertEquals(2, pollCalls.get())

            // Latch again on 403, then verify bind(newGateway) clears latch
            nextStatus.set(403)
            advanceTimeBy(RemoteWorkMonitor.STATUS_CHECK_MS + 100L)
            runCurrent()
            assertEquals(3, pollCalls.get())
            assertEquals("auth", monitor.visibleWork().single().state)

            nextStatus.set(200)
            monitor.bind(gateway2)
            runCurrent()
            assertEquals(4, pollCalls.get())

            // Latch again on 401, then verify resetForAccountSwitch clears latch
            nextStatus.set(401)
            advanceTimeBy(RemoteWorkMonitor.STATUS_CHECK_MS + 100L)
            runCurrent()
            assertEquals(5, pollCalls.get())

            nextStatus.set(200)
            monitor.resetForAccountSwitch()
            monitor.update(work.copy(turnId = "t-2", startedAtMs = 2_000L))
            runCurrent()
            assertEquals(6, pollCalls.get())

            monitor.bind(null)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun remoteWorkMonitorHolds429And503CooldownAcrossScreenOnAndEarlyRestartWhileNonCooldownWakes() = runTest {
        val (dir, store) = newStore("osmat-monitor-cooldown")
        try {
            val gateway = AgentHubGatewayClient(store)
            val dispatcher = StandardTestDispatcher(testScheduler)
            val scope = RemoteWorkMonitor.defaultScope(dispatcher)
            val pollCalls = AtomicInteger(0)
            var screenInteractive = false
            val responses = ArrayDeque(
                listOf(
                    RemoteWorkMonitor.GatewayPollResult(429, emptyList(), retryAfter = "45"),
                    RemoteWorkMonitor.GatewayPollResult(503, emptyList(), retryAfter = "30"),
                    RemoteWorkMonitor.GatewayPollResult(200, emptyList()),
                    RemoteWorkMonitor.GatewayPollResult(200, emptyList()),
                ),
            )

            val monitor = RemoteWorkMonitor(
                onChange = {},
                onFinish = {},
                isScreenInteractive = { screenInteractive },
                scope = scope,
                ioDispatcher = dispatcher,
                nowNanos = { TimeUnit.MILLISECONDS.toNanos(testScheduler.currentTime + 1L) },
                pollGateway = { _, _ ->
                    pollCalls.incrementAndGet()
                    if (responses.isNotEmpty()) responses.removeFirst() else RemoteWorkMonitor.GatewayPollResult(200, emptyList())
                },
            )

            val work = RemoteWork("pc-1", "hub-cd", "t-cd", 1_000L, state = "running", start = true)
            monitor.bind(gateway)
            monitor.setBackground(true)
            monitor.update(work)
            runCurrent()
            assertEquals(1, pollCalls.get())

            // 1. 429 Retry-After=45s must survive screen-on at 1s and early sync() restart at 2s
            advanceTimeBy(1_000L)
            screenInteractive = true
            monitor.onScreenInteractiveChanged(true)
            runCurrent()
            assertEquals(1, pollCalls.get())

            advanceTimeBy(1_000L)
            monitor.setBackground(false)
            monitor.setBackground(true)
            runCurrent()
            assertEquals(1, pollCalls.get())

            advanceTimeBy(42_000L)
            runCurrent()
            assertEquals("45s cooldown must hold through 44s", 1, pollCalls.get())

            advanceTimeBy(1_500L)
            runCurrent()
            assertEquals("Poll 2 should fire once 45s cooldown expires", 2, pollCalls.get())

            // 2. 503 Retry-After=30s must also survive screen-off -> screen-on
            advanceTimeBy(1_000L)
            screenInteractive = false
            monitor.onScreenInteractiveChanged(false)
            screenInteractive = true
            monitor.onScreenInteractiveChanged(true)
            runCurrent()
            assertEquals(2, pollCalls.get())

            advanceTimeBy(28_000L)
            runCurrent()
            assertEquals("30s 503 cooldown must hold through 29s", 2, pollCalls.get())

            advanceTimeBy(1_500L)
            runCurrent()
            assertEquals("Poll 3 should fire once 30s cooldown expires", 3, pollCalls.get())

            // 3. Normal non-cooldown HTTP 200 screen-off backoff wakes immediately on screen-on
            screenInteractive = false
            monitor.onScreenInteractiveChanged(false)
            advanceTimeBy(1_000L)
            screenInteractive = true
            monitor.onScreenInteractiveChanged(true)
            runCurrent()
            assertEquals("Non-cooldown screen-on must wake immediately", 4, pollCalls.get())

            monitor.bind(null)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun nativeKeepAliveStreamHolds429And503CooldownAcrossScreenOnAndClearsOnRefreshOrOffline() {
        for (statusCode in listOf(429, 503)) {
            val firstRespSentAtNanos = AtomicLong(0L)
            val secondReqAtNanos = AtomicLong(0L)
            val firstDone = CountDownLatch(1)
            val secondSeen = CountDownLatch(1)
            val (server, _, stopServer) = startMockServer { sock, _, idx ->
                if (idx == 1) {
                    firstRespSentAtNanos.set(System.nanoTime())
                    writeHttpResponse(sock, statusCode, """{"ok":false}""", mapOf("Retry-After" to "2"))
                    firstDone.countDown()
                } else {
                    if (idx == 2) {
                        secondReqAtNanos.set(System.nanoTime())
                        secondSeen.countDown()
                    }
                    writeHttpResponse(sock, statusCode, """{"ok":false}""", mapOf("Retry-After" to "30"))
                }
            }
            val (dir, store) = newStore("osmat-stream-cd-$statusCode-")
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-$statusCode")
            val stream = NativeAgentHubKeepAliveStream(
                configStore = store,
                agentHubClient = AgentHubGatewayClient(store),
                backoffPolicy = NativeAgentHubScreenBackoffPolicy(initialBackoffMs = 100L),
            )
            try {
                stream.setScreenInteractive(false)
                stream.start()
                assertTrue("First $statusCode attempt should complete", firstDone.await(3, TimeUnit.SECONDS))
                assertTrue("Stream should enter active cooldown", waitUntil { stream.activeCooldownRetryAfterSeconds() != null })

                Thread.sleep(150)
                stream.setScreenInteractive(true)

                assertTrue("Second attempt should arrive after 2s cooldown", secondSeen.await(5, TimeUnit.SECONDS))
                val elapsedMs = TimeUnit.NANOSECONDS.toMillis(secondReqAtNanos.get() - firstRespSentAtNanos.get())
                assertTrue(
                    "Screen-on must not break HTTP $statusCode Retry-After=2s cooldown (elapsed=${elapsedMs}ms)",
                    elapsedMs >= 1_600L,
                )

                // Now in 30s cooldown: setNetworkAvailable(false) clears active cooldown immediately
                assertTrue("Stream should enter 30s cooldown", waitUntil { (stream.activeCooldownRetryAfterSeconds() ?: 0L) >= 10L })
                stream.setNetworkAvailable(false)
                assertNull("Offline must clear active cooldown", stream.activeCooldownRetryAfterSeconds())
            } finally {
                stream.close()
                stopServer()
                dir.deleteRecursively()
            }
        }

        // Verify explicit refreshConnection() clears a 30s cooldown immediately
        val secondAfterRefresh = CountDownLatch(1)
        val firstSent = CountDownLatch(1)
        val (server, _, stopServer) = startMockServer { sock, _, idx ->
            if (idx == 1) {
                writeHttpResponse(sock, 429, """{"ok":false}""", mapOf("Retry-After" to "30"))
                firstSent.countDown()
            } else {
                secondAfterRefresh.countDown()
                writeHttpResponse(sock, 401, """{"ok":false}""")
            }
        }
        val (dir, store) = newStore("osmat-stream-refresh-cd-")
        store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-ref")
        val stream = NativeAgentHubKeepAliveStream(
            configStore = store,
            agentHubClient = AgentHubGatewayClient(store),
            backoffPolicy = NativeAgentHubScreenBackoffPolicy(initialBackoffMs = 100L),
        )
        try {
            stream.start()
            assertTrue(firstSent.await(3, TimeUnit.SECONDS))
            assertTrue(waitUntil { (stream.activeCooldownRetryAfterSeconds() ?: 0L) >= 10L })
            stream.refreshConnection()
            assertTrue("refreshConnection() must clear cooldown and reconnect promptly", secondAfterRefresh.await(1_500, TimeUnit.MILLISECONDS))
        } finally {
            stream.close()
            stopServer()
            dir.deleteRecursively()
        }
    }

    @Test
    fun mobileNodeRelayWorkerHolds429HeartbeatAnd503PollCooldownAcrossScreenOnAndClearsOnWake() {
        // 1. Heartbeat 429 Retry-After=2s survives screen-off -> screen-on
        val firstHbNanos = AtomicLong(0L)
        val secondHbNanos = AtomicLong(0L)
        val firstHbDone = CountDownLatch(1)
        val secondHbSeen = CountDownLatch(1)
        val thirdHbSeen = CountDownLatch(1)
        val hbHits = AtomicInteger(0)
        val (hbServer, _, stopHbServer) = startMockServer { sock, target, _ ->
            if (target.startsWith("/v3/remote/mobile-nodes/heartbeat")) {
                when (hbHits.incrementAndGet()) {
                    1 -> {
                        firstHbNanos.set(System.nanoTime())
                        writeHttpResponse(sock, 429, """{"ok":false}""", mapOf("Retry-After" to "2"))
                        firstHbDone.countDown()
                    }
                    2 -> {
                        secondHbNanos.set(System.nanoTime())
                        secondHbSeen.countDown()
                        writeHttpResponse(sock, 429, """{"ok":false}""", mapOf("Retry-After" to "30"))
                    }
                    else -> {
                        thirdHbSeen.countDown()
                        writeHttpResponse(sock, 401, """{"ok":false}""")
                    }
                }
            } else {
                writeHttpResponse(sock, 200, """{"ok":true}""")
            }
        }
        val (hbDir, hbStore) = newStore("osmat-relay-hb-cd-")
        hbStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${hbServer.localPort}", token = "tok-hb")
        val hbWorker = MobileNodeRelayWorker(
            nodeId = "node-hb",
            configStore = hbStore,
            agentHubClient = AgentHubGatewayClient(hbStore),
            json = json,
            isRemoteControlAllowed = { true },
            executeCommand = { _, _ -> buildJsonObject { put("ok", true) } },
        )
        try {
            hbWorker.start()
            assertTrue(firstHbDone.await(3, TimeUnit.SECONDS))
            Thread.sleep(150)
            hbWorker.setScreenInteractive(false)
            hbWorker.setScreenInteractive(true)

            assertTrue("Second heartbeat should arrive after 2s cooldown", secondHbSeen.await(5, TimeUnit.SECONDS))
            val elapsedMs = TimeUnit.NANOSECONDS.toMillis(secondHbNanos.get() - firstHbNanos.get())
            assertTrue("Screen-on must not break relay heartbeat 429 cooldown (elapsed=${elapsedMs}ms)", elapsedMs >= 1_600L)

            // Now in 30s cooldown: explicit wake() must clear cooldown and retry immediately
            Thread.sleep(150)
            hbWorker.wake()
            assertTrue("Explicit wake() must clear 30s cooldown promptly", thirdHbSeen.await(1_500, TimeUnit.MILLISECONDS))
        } finally {
            hbWorker.close()
            stopHbServer()
            hbDir.deleteRecursively()
        }

        // 2. Poll 503 Retry-After=2s survives screen-off -> screen-on
        val firstPollNanos = AtomicLong(0L)
        val secondPollNanos = AtomicLong(0L)
        val firstPollDone = CountDownLatch(1)
        val secondPollSeen = CountDownLatch(1)
        val pollHits = AtomicInteger(0)
        val (pollServer, _, stopPollServer) = startMockServer { sock, target, _ ->
            when {
                target.startsWith("/v3/remote/mobile-nodes/heartbeat") -> {
                    writeHttpResponse(sock, 200, """{"ok":true}""")
                }
                target.contains("/poll") -> {
                    when (pollHits.incrementAndGet()) {
                        1 -> {
                            firstPollNanos.set(System.nanoTime())
                            writeHttpResponse(sock, 503, """{"ok":false}""", mapOf("Retry-After" to "2"))
                            firstPollDone.countDown()
                        }
                        else -> {
                            if (secondPollSeen.count > 0) {
                                secondPollNanos.set(System.nanoTime())
                                secondPollSeen.countDown()
                            }
                            writeHttpResponse(sock, 401, """{"ok":false}""")
                        }
                    }
                }
                else -> writeHttpResponse(sock, 404, """{"ok":false}""")
            }
        }
        val (pollDir, pollStore) = newStore("osmat-relay-poll-cd-")
        pollStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${pollServer.localPort}", token = "tok-poll")
        val pollWorker = MobileNodeRelayWorker(
            nodeId = "node-poll",
            configStore = pollStore,
            agentHubClient = AgentHubGatewayClient(pollStore),
            json = json,
            isRemoteControlAllowed = { true },
            executeCommand = { _, _ -> buildJsonObject { put("ok", true) } },
        )
        try {
            pollWorker.start()
            assertTrue(firstPollDone.await(3, TimeUnit.SECONDS))
            Thread.sleep(150)
            pollWorker.setScreenInteractive(false)
            pollWorker.setScreenInteractive(true)

            assertTrue("Second poll should arrive after 2s 503 cooldown", secondPollSeen.await(5, TimeUnit.SECONDS))
            val elapsedMs = TimeUnit.NANOSECONDS.toMillis(secondPollNanos.get() - firstPollNanos.get())
            assertTrue("Screen-on must not break relay poll 503 cooldown (elapsed=${elapsedMs}ms)", elapsedMs >= 1_600L)
        } finally {
            pollWorker.close()
            stopPollServer()
            pollDir.deleteRecursively()
        }
    }
}
