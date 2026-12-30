package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.FailFastSseQueue
import dev.tanner.osmat.agenthub.NativeAgentHubKeepAliveStream
import dev.tanner.osmat.agenthub.NativeAgentHubStreamPolicy
import dev.tanner.osmat.keepalive.AndroidRunRegistry
import dev.tanner.osmat.keepalive.LoopbackHttpCodec
import dev.tanner.osmat.keepalive.LoopbackSessionAndRunRoutes
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.spec.SecretKeySpec

/**
 * Focused regression tests for fail-fast Android SSE queue overflow and sequence gap guards
 * across [NativeAgentHubKeepAliveStream] and [LoopbackSessionAndRunRoutes].
 *
 * Author: Tanner
 */
class AndroidSseOverflowGuardTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun newTestStore(prefix: String): Pair<java.io.File, SecureConfigStore> {
        val tempDir = Files.createTempDirectory(prefix).toFile()
        val secretKey = SecretKeySpec(ByteArray(32) { 0x42 }, "AES")
        return tempDir to SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
    }

    private fun extractSseIds(rawHttpAndSse: String): List<Long> =
        Regex("^id:\\s*(\\d+)\\s*$", RegexOption.MULTILINE)
            .findAll(rawHttpAndSse)
            .map { it.groupValues[1].toLong() }
            .toList()

    private class FlushBlockingOutputStream(
        private val blockOnFlushNumber: Int,
        private val reachedBlock: CountDownLatch,
        private val releaseBlock: CountDownLatch,
    ) : OutputStream() {
        private val delegate = ByteArrayOutputStream()
        private val flushCount = AtomicInteger(0)

        @Synchronized
        override fun write(b: Int) {
            delegate.write(b)
        }

        @Synchronized
        override fun write(b: ByteArray, off: Int, len: Int) {
            delegate.write(b, off, len)
        }

        override fun flush() {
            val n = flushCount.incrementAndGet()
            if (n == blockOnFlushNumber) {
                reachedBlock.countDown()
                releaseBlock.await(5, TimeUnit.SECONDS)
            }
        }

        @Synchronized
        fun asUtf8(): String = delegate.toString(StandardCharsets.UTF_8.name())
    }

    @Test
    fun failFastSseQueueTripsLatchClearsPendingAndRejectsSubsequentInserts() {
        val queue = FailFastSseQueue<String>(LinkedBlockingQueue(2), "CLOSE")
        assertTrue(queue.offerEvent("e1"))
        assertTrue(queue.offerEvent("e2"))
        assertFalse(queue.isOverflowed)

        // Third insert overflows: sets latch, clears e1/e2, enqueues single CLOSE sentinel.
        assertFalse(queue.offerEvent("e3"))
        assertTrue(queue.isOverflowed)
        assertTrue(queue.isClosed)
        assertFalse(queue.offerEvent("e4"))
        assertFalse(queue.offerControl("HB"))
        assertEquals("CLOSE", queue.poll())
        assertEquals(null, queue.poll())

        // Invalidate also closes and rejects further inserts.
        val invQueue = FailFastSseQueue<String>(LinkedBlockingQueue(2), "CLOSE")
        assertTrue(invQueue.offerEvent("e1"))
        invQueue.invalidate()
        assertFalse(invQueue.isOverflowed)
        assertTrue(invQueue.isClosed)
        assertFalse(invQueue.offerEvent("e2"))
        assertEquals("CLOSE", invQueue.poll())

        // Sequence gap policy checks.
        assertFalse(NativeAgentHubStreamPolicy.hasSequenceGap(0L, 5L, requireFromZero = false))
        assertTrue(NativeAgentHubStreamPolicy.hasSequenceGap(0L, 2L, requireFromZero = true))
        assertFalse(NativeAgentHubStreamPolicy.hasSequenceGap(0L, 1L, requireFromZero = true))
        assertFalse(NativeAgentHubStreamPolicy.hasSequenceGap(3L, 3L, requireFromZero = true))
        assertFalse(NativeAgentHubStreamPolicy.hasSequenceGap(3L, 4L, requireFromZero = false))
        assertTrue(NativeAgentHubStreamPolicy.hasSequenceGap(3L, 5L, requireFromZero = false))
        assertTrue(NativeAgentHubStreamPolicy.hasSequenceGap(3L, 5L, requireFromZero = true))
    }

    @Test
    fun nativeKeepAliveOverflowDisconnectsWithoutPostGapFramesAndReplaysFromRing() {
        val stopServer = CountDownLatch(1)
        val upstreamConnected = CountDownLatch(1)
        val upstreamOutRef = AtomicReference<OutputStream?>()
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val serverThread = Thread {
            while (!server.isClosed && stopServer.count > 0) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                Thread {
                    sock.use { s ->
                        val reader = s.getInputStream().bufferedReader(StandardCharsets.UTF_8)
                        while (true) {
                            val line = reader.readLine() ?: break
                            if (line.isEmpty()) break
                        }
                        val out = s.getOutputStream()
                        out.write(
                            (
                                "HTTP/1.1 200 OK\r\n" +
                                    "Content-Type: text/event-stream\r\n" +
                                    "X-AgentHub-Replay-Epoch: ep-1\r\n\r\n" +
                                    "id: 1\nevent: delta\ndata: {\"seq\":1}\n\n"
                                ).toByteArray(StandardCharsets.UTF_8),
                        )
                        out.flush()
                        upstreamOutRef.set(out)
                        upstreamConnected.countDown()
                        stopServer.await(10, TimeUnit.SECONDS)
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        val (tempDir, configStore) = newTestStore("osmat-sse-overflow-ring-")
        configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-test")
        val keepAlive = NativeAgentHubKeepAliveStream(
            configStore = configStore,
            agentHubClient = AgentHubGatewayClient(configStore),
            maxRingCapacity = 64,
            clientQueueCapacity = 4,
        )
        try {
            keepAlive.start()
            assertTrue("upstream connected", upstreamConnected.await(5, TimeUnit.SECONDS))
            val deadline = System.currentTimeMillis() + 3_000L
            while (keepAlive.telemetry().bufferedCount < 1 && System.currentTimeMillis() < deadline) {
                Thread.sleep(20)
            }
            assertEquals("1", keepAlive.telemetry().lastEventId)

            val stalledAtFlush = CountDownLatch(1)
            val releaseFlush = CountDownLatch(1)
            val stalledOut = FlushBlockingOutputStream(
                blockOnFlushNumber = 1,
                reachedBlock = stalledAtFlush,
                releaseBlock = releaseFlush,
            )
            val clientDone = CountDownLatch(1)
            val clientThread = Thread {
                keepAlive.serveClientStream(null, stalledOut, "127.0.0.1", 4391, "ep-1")
                clientDone.countDown()
            }.apply { isDaemon = true; start() }

            assertTrue("client reached flush after id=1", stalledAtFlush.await(5, TimeUnit.SECONDS))

            // Burst 10 events (> clientQueueCapacity=4) while client is stalled.
            val upstreamOut = upstreamOutRef.get()!!
            for (i in 2..11) {
                upstreamOut.write("id: $i\nevent: delta\ndata: {\"seq\":$i}\n\n".toByteArray(StandardCharsets.UTF_8))
            }
            upstreamOut.flush()

            val ringDeadline = System.currentTimeMillis() + 3_000L
            while (keepAlive.telemetry().lastEventId != "11" && System.currentTimeMillis() < ringDeadline) {
                Thread.sleep(20)
            }
            assertEquals("11", keepAlive.telemetry().lastEventId)

            releaseFlush.countDown()
            assertTrue("stalled client should disconnect on overflow", clientDone.await(5, TimeUnit.SECONDS))
            clientThread.join(1_000)

            // Cursor preservation: only id=1 was delivered; zero post-gap frames left the relay.
            assertEquals(listOf(1L), extractSseIds(stalledOut.asUtf8()))

            // Replay recovery from native ring buffer with afterCursor="1".
            val replayed = keepAlive.replayEventsAfter("1", "ep-1")
            assertEquals((2..11).map { it.toString() }, replayed?.map { it.upstreamId })
        } finally {
            keepAlive.close()
            stopServer.countDown()
            runCatching { server.close() }
            serverThread.join(1_000)
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun nativeKeepAliveOverflowWithRingEvictionReturnsFalseForUpstreamFallback() {
        val stopServer = CountDownLatch(1)
        val upstreamConnected = CountDownLatch(1)
        val upstreamOutRef = AtomicReference<OutputStream?>()
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val serverThread = Thread {
            while (!server.isClosed && stopServer.count > 0) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                Thread {
                    sock.use { s ->
                        val reader = s.getInputStream().bufferedReader(StandardCharsets.UTF_8)
                        while (true) {
                            val line = reader.readLine() ?: break
                            if (line.isEmpty()) break
                        }
                        val out = s.getOutputStream()
                        out.write(
                            (
                                "HTTP/1.1 200 OK\r\n" +
                                    "Content-Type: text/event-stream\r\n" +
                                    "X-AgentHub-Replay-Epoch: ep-2\r\n\r\n" +
                                    "id: 1\nevent: delta\ndata: {\"seq\":1}\n\n"
                                ).toByteArray(StandardCharsets.UTF_8),
                        )
                        out.flush()
                        upstreamOutRef.set(out)
                        upstreamConnected.countDown()
                        stopServer.await(10, TimeUnit.SECONDS)
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        val (tempDir, configStore) = newTestStore("osmat-sse-overflow-fallback-")
        configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-test")
        // maxRingCapacity=16 -> default clientQueueCapacity=24
        val keepAlive = NativeAgentHubKeepAliveStream(
            configStore = configStore,
            agentHubClient = AgentHubGatewayClient(configStore),
            maxRingCapacity = 16,
        )
        try {
            keepAlive.start()
            assertTrue("upstream connected", upstreamConnected.await(5, TimeUnit.SECONDS))
            val deadline = System.currentTimeMillis() + 3_000L
            while (keepAlive.telemetry().bufferedCount < 1 && System.currentTimeMillis() < deadline) {
                Thread.sleep(20)
            }

            val stalledAtFlush = CountDownLatch(1)
            val releaseFlush = CountDownLatch(1)
            val stalledOut = FlushBlockingOutputStream(1, stalledAtFlush, releaseFlush)
            val clientDone = CountDownLatch(1)
            Thread {
                keepAlive.serveClientStream(null, stalledOut, "127.0.0.1", 4391, "ep-2")
                clientDone.countDown()
            }.apply { isDaemon = true; start() }

            assertTrue(stalledAtFlush.await(5, TimeUnit.SECONDS))

            // Burst 30 events (>24 pending capacity AND >16 ring capacity).
            val upstreamOut = upstreamOutRef.get()!!
            for (i in 2..31) {
                upstreamOut.write("id: $i\nevent: delta\ndata: {\"seq\":$i}\n\n".toByteArray(StandardCharsets.UTF_8))
            }
            upstreamOut.flush()
            val ringDeadline = System.currentTimeMillis() + 3_000L
            while (keepAlive.telemetry().lastEventId != "31" && System.currentTimeMillis() < ringDeadline) {
                Thread.sleep(20)
            }

            releaseFlush.countDown()
            assertTrue(clientDone.await(5, TimeUnit.SECONDS))
            assertEquals(listOf(1L), extractSseIds(stalledOut.asUtf8()))

            // Reconnecting with after="1" returns false BEFORE writing any bytes so caller proxies upstream.
            val reconnectOut = ByteArrayOutputStream()
            val served = keepAlive.serveClientStream("1", reconnectOut, "127.0.0.1", 4391, "ep-2")
            assertFalse("evicted cursor must fall back to upstream proxy", served)
            assertEquals(0, reconnectOut.size())
        } finally {
            keepAlive.close()
            stopServer.countDown()
            runCatching { server.close() }
            serverThread.join(1_000)
            tempDir.deleteRecursively()
        }
    }

    private fun newRunRoutes(
        tempDir: java.io.File,
        configStore: SecureConfigStore,
        runRegistry: AndroidRunRegistry,
    ): LoopbackSessionAndRunRoutes = LoopbackSessionAndRunRoutes(
        json = json,
        configStore = configStore,
        agentRunner = OnDeviceAgentRunner(
            context = null,
            wireClient = PhoneDirectWireClient(),
            configStore = configStore,
            posixShell = EmbeddedPosixShell(workspaceRoot = tempDir),
            shizukuExecutor = null,
            nowPlayingController = null,
        ),
        runRegistry = runRegistry,
        onRunWakeAcquire = null,
        onRunWakeRelease = null,
    )

    @Test
    fun runEventsRouteOverflowClosesWithoutPostGapSeqAndReplaysFromRegistry() {
        val (tempDir, configStore) = newTestStore("osmat-run-overflow-")
        val runRegistry = AndroidRunRegistry()
        val routes = newRunRoutes(tempDir, configStore, runRegistry)
        try {
            val firstPublished = CountDownLatch(1)
            val allowBurst = CountDownLatch(1)
            val burstDone = CountDownLatch(1)
            val runId = runRegistry.startDetachedRun(runId = "run-overflow-1", sessionId = "sess-1") { handle ->
                handle.publishEvent("run_start", """{"type":"run_start","seq":1}""")
                firstPublished.countDown()
                allowBurst.await(5, TimeUnit.SECONDS)
                for (seq in 2..270) {
                    handle.publishEvent("delta", """{"type":"delta","seq":$seq}""")
                }
                handle.publishEvent("run_done", """{"type":"run_done","ok":true}""")
                burstDone.countDown()
            }
            assertTrue(firstPublished.await(5, TimeUnit.SECONDS))

            val stalledAtFlush = CountDownLatch(1)
            val releaseFlush = CountDownLatch(1)
            // Flush #1 is SSE headers, Flush #2 is replay of seq=1.
            val stalledOut = FlushBlockingOutputStream(
                blockOnFlushNumber = 2,
                reachedBlock = stalledAtFlush,
                releaseBlock = releaseFlush,
            )
            val req = LoopbackHttpCodec.ParsedHttpRequest(
                method = "GET",
                path = "/v1/runs/$runId/events",
                query = emptyMap(),
                rawHeaders = emptyMap(),
                body = "",
                rawQuery = "",
            )
            val routeDone = CountDownLatch(1)
            val dummySocket = Socket()
            Thread {
                routes.tryHandle(dummySocket, req, emptyMap(), stalledOut, "127.0.0.1", 4391)
                routeDone.countDown()
            }.apply { isDaemon = true; start() }

            assertTrue("stalled after replay seq=1", stalledAtFlush.await(5, TimeUnit.SECONDS))
            allowBurst.countDown()
            assertTrue("detached run finished all events", burstDone.await(5, TimeUnit.SECONDS))

            releaseFlush.countDown()
            assertTrue("stalled run events stream should close on overflow", routeDone.await(5, TimeUnit.SECONDS))

            // Only seq=1 was emitted before overflow closed the stream.
            assertEquals(listOf(1L), extractSseIds(stalledOut.asUtf8()))

            // Reconnect with ?after=1 replays all missed frames 2..271 cleanly.
            val replayOut = ByteArrayOutputStream()
            val replayReq = LoopbackHttpCodec.ParsedHttpRequest(
                method = "GET",
                path = "/v1/runs/$runId/events",
                query = mapOf("after" to "1"),
                rawHeaders = emptyMap(),
                body = "",
                rawQuery = "after=1",
            )
            assertTrue(routes.tryHandle(dummySocket, replayReq, emptyMap(), replayOut, "127.0.0.1", 4391))
            val replayedIds = extractSseIds(replayOut.toString(StandardCharsets.UTF_8.name()))
            assertEquals((2L..271L).toList(), replayedIds)
            assertTrue(replayOut.toString(StandardCharsets.UTF_8.name()).contains("event: run_done"))
        } finally {
            runRegistry.close()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun streamSubscribedRunBreaksBeforeWritingOnLiveSequenceGap() {
        val (tempDir, configStore) = newTestStore("osmat-run-gap-")
        val runRegistry = AndroidRunRegistry()
        val routes = newRunRoutes(tempDir, configStore, runRegistry)
        try {
            val pending = FailFastSseQueue<LoopbackSessionAndRunRoutes.RunStreamSignal>(
                ArrayBlockingQueue(8),
                LoopbackSessionAndRunRoutes.RunStreamSignal.Close,
            )
            pending.offerEvent(
                LoopbackSessionAndRunRoutes.RunStreamSignal.Frame(
                    AndroidRunRegistry.BufferedRunEvent(seq = 1L, event = "delta", dataJson = """{"n":1}"""),
                ),
            )
            pending.offerEvent(
                LoopbackSessionAndRunRoutes.RunStreamSignal.Frame(
                    AndroidRunRegistry.BufferedRunEvent(seq = 2L, event = "delta", dataJson = """{"n":2}"""),
                ),
            )
            // Intentional gap: seq=3 skipped, seq=4 arrives.
            pending.offerEvent(
                LoopbackSessionAndRunRoutes.RunStreamSignal.Frame(
                    AndroidRunRegistry.BufferedRunEvent(seq = 4L, event = "run_done", dataJson = """{"n":4}"""),
                ),
            )

            val sub = AndroidRunRegistry.SubscriptionResult(
                found = true,
                finished = false,
                replay = emptyList(),
                unsubscribe = {},
            )
            val out = ByteArrayOutputStream()
            routes.streamSubscribedRun(sub, pending, afterSeq = 0L, output = out)

            val written = out.toString(StandardCharsets.UTF_8.name())
            assertEquals(listOf(1L, 2L), extractSseIds(written))
            assertFalse("post-gap frame must not be written", written.contains("run_done"))
        } finally {
            runRegistry.close()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun runEventsRouteOver1024FramesReturns410ReplayGapAndContiguousBoundaryReplays() {
        val (tempDir, configStore) = newTestStore("osmat-run-evicted-gap-")
        val runFinished = CountDownLatch(1)
        val runRegistry = AndroidRunRegistry(onRunFinished = { runFinished.countDown() })
        val routes = newRunRoutes(tempDir, configStore, runRegistry)
        try {
            val firstPublished = CountDownLatch(1)
            val allowBurst = CountDownLatch(1)
            val burstDone = CountDownLatch(1)
            val runId = runRegistry.startDetachedRun(runId = "run-evict-1300", sessionId = "sess-evict") { handle ->
                handle.publishEvent("run_start", """{"type":"run_start","seq":1}""")
                firstPublished.countDown()
                allowBurst.await(5, TimeUnit.SECONDS)
                for (seq in 2..1299) {
                    handle.publishEvent("delta", """{"type":"delta","seq":$seq}""")
                }
                handle.publishEvent("run_done", """{"type":"run_done","ok":true}""")
                burstDone.countDown()
            }
            assertTrue(firstPublished.await(5, TimeUnit.SECONDS))

            val stalledAtFlush = CountDownLatch(1)
            val releaseFlush = CountDownLatch(1)
            val stalledOut = FlushBlockingOutputStream(
                blockOnFlushNumber = 2,
                reachedBlock = stalledAtFlush,
                releaseBlock = releaseFlush,
            )
            val initialReq = LoopbackHttpCodec.ParsedHttpRequest(
                method = "GET",
                path = "/v1/runs/$runId/events",
                query = emptyMap(),
                rawHeaders = emptyMap(),
                body = "",
                rawQuery = "",
            )
            val routeDone = CountDownLatch(1)
            val dummySocket = Socket()
            Thread {
                routes.tryHandle(dummySocket, initialReq, emptyMap(), stalledOut, "127.0.0.1", 4391)
                routeDone.countDown()
            }.apply { isDaemon = true; start() }

            assertTrue("stalled after seq=1", stalledAtFlush.await(5, TimeUnit.SECONDS))
            allowBurst.countDown()
            assertTrue("run finished 1300 frames", burstDone.await(5, TimeUnit.SECONDS))

            releaseFlush.countDown()
            assertTrue("stalled stream closed on overflow", routeDone.await(5, TimeUnit.SECONDS))
            assertTrue("run finished in registry", runFinished.await(5, TimeUnit.SECONDS))
            assertEquals(listOf(1L), extractSseIds(stalledOut.asUtf8()))

            // Reconnecting with ?after=1 must NOT emit seq=277..1300; it must return HTTP 410 replay_gap.
            val gapOut = ByteArrayOutputStream()
            val gapReq = LoopbackHttpCodec.ParsedHttpRequest(
                method = "GET",
                path = "/v1/runs/$runId/events",
                query = mapOf("after" to "1"),
                rawHeaders = emptyMap(),
                body = "",
                rawQuery = "after=1",
            )
            assertTrue(routes.tryHandle(dummySocket, gapReq, emptyMap(), gapOut, "127.0.0.1", 4391))
            val gapResp = gapOut.toString(StandardCharsets.UTF_8.name())
            assertTrue("expected HTTP 410 Gone, got: $gapResp", gapResp.startsWith("HTTP/1.1 410 Gone\r\n"))
            assertTrue("expected replay_gap error code", gapResp.contains("\"error\":\"replay_gap\""))
            assertTrue("expected resyncRequired flag", gapResp.contains("\"resyncRequired\":true"))
            assertTrue("expected oldestRetainedSeq=277", gapResp.contains("\"oldestRetainedSeq\":277"))
            assertTrue("expected latestSeq=1300", gapResp.contains("\"latestSeq\":1300"))
            assertTrue("expected finished=true", gapResp.contains("\"finished\":true"))
            assertEquals("must not emit any SSE ids on replay gap", emptyList<Long>(), extractSseIds(gapResp))

            // ?after=0 is also evicted (oldestRetainedSeq=277 > 1) and must return HTTP 410 replay_gap.
            val zeroOut = ByteArrayOutputStream()
            val zeroReq = LoopbackHttpCodec.ParsedHttpRequest(
                method = "GET",
                path = "/v1/runs/$runId/events",
                query = mapOf("after" to "0"),
                rawHeaders = emptyMap(),
                body = "",
                rawQuery = "after=0",
            )
            assertTrue(routes.tryHandle(dummySocket, zeroReq, emptyMap(), zeroOut, "127.0.0.1", 4391))
            assertTrue(zeroOut.toString(StandardCharsets.UTF_8.name()).startsWith("HTTP/1.1 410 Gone\r\n"))

            // Boundary cursor ?after=276 has next expected frame 277 == oldestRetainedSeq -> contiguous replay succeeds.
            val boundaryOut = ByteArrayOutputStream()
            val boundaryReq = LoopbackHttpCodec.ParsedHttpRequest(
                method = "GET",
                path = "/v1/runs/$runId/events",
                query = mapOf("after" to "276"),
                rawHeaders = emptyMap(),
                body = "",
                rawQuery = "after=276",
            )
            assertTrue(routes.tryHandle(dummySocket, boundaryReq, emptyMap(), boundaryOut, "127.0.0.1", 4391))
            val boundaryResp = boundaryOut.toString(StandardCharsets.UTF_8.name())
            assertTrue(boundaryResp.startsWith("HTTP/1.1 200 OK\r\n"))
            assertEquals((277L..1300L).toList(), extractSseIds(boundaryResp))
            assertTrue(boundaryResp.contains("event: run_done"))
        } finally {
            runRegistry.close()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun streamSubscribedRunBreaksBeforeWritingOnReplaySequenceGap() {
        val (tempDir, configStore) = newTestStore("osmat-run-replay-gap-")
        val runRegistry = AndroidRunRegistry()
        val routes = newRunRoutes(tempDir, configStore, runRegistry)
        try {
            val pending = FailFastSseQueue<LoopbackSessionAndRunRoutes.RunStreamSignal>(
                ArrayBlockingQueue(8),
                LoopbackSessionAndRunRoutes.RunStreamSignal.Close,
            )
            // First replay frame skips 2..276 after cursor=1 -> must write nothing.
            val leadingGapSub = AndroidRunRegistry.SubscriptionResult(
                found = true,
                finished = true,
                replay = listOf(
                    AndroidRunRegistry.BufferedRunEvent(seq = 277L, event = "delta", dataJson = """{"n":277}"""),
                    AndroidRunRegistry.BufferedRunEvent(seq = 278L, event = "run_done", dataJson = """{"n":278}"""),
                ),
                unsubscribe = {},
            )
            val leadingGapOut = ByteArrayOutputStream()
            routes.streamSubscribedRun(leadingGapSub, pending, afterSeq = 1L, output = leadingGapOut)
            assertEquals(0, leadingGapOut.size())

            // Mid-replay gap: seq=1 is contiguous, seq=3 skips seq=2 -> must emit only seq=1.
            val midGapSub = AndroidRunRegistry.SubscriptionResult(
                found = true,
                finished = true,
                replay = listOf(
                    AndroidRunRegistry.BufferedRunEvent(seq = 1L, event = "delta", dataJson = """{"n":1}"""),
                    AndroidRunRegistry.BufferedRunEvent(seq = 3L, event = "run_done", dataJson = """{"n":3}"""),
                ),
                unsubscribe = {},
            )
            val midGapOut = ByteArrayOutputStream()
            routes.streamSubscribedRun(midGapSub, pending, afterSeq = 0L, output = midGapOut)
            val midWritten = midGapOut.toString(StandardCharsets.UTF_8.name())
            assertEquals(listOf(1L), extractSseIds(midWritten))
            assertFalse(midWritten.contains("run_done"))
        } finally {
            runRegistry.close()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun failFastSseQueueClosePreservesUnreadFramesOnNonFullAndFullQueues() {
        val nonFull = FailFastSseQueue<String>(ArrayBlockingQueue(3), "CLOSE")
        assertTrue(nonFull.offerEvent("e1"))
        assertTrue(nonFull.offerEvent("e2"))
        nonFull.close()
        nonFull.close() // idempotent
        assertFalse(nonFull.isOverflowed)
        assertTrue(nonFull.isClosed)
        assertFalse(nonFull.offerEvent("e3"))
        assertFalse(nonFull.offerControl("HB"))
        assertEquals("e1", nonFull.poll())
        assertEquals("e2", nonFull.poll())
        assertEquals("CLOSE", nonFull.poll())
        assertEquals(null, nonFull.poll())

        val full = FailFastSseQueue<String>(ArrayBlockingQueue(2), "CLOSE")
        assertTrue(full.offerEvent("e1"))
        assertTrue(full.offerEvent("e2"))
        full.close()
        assertFalse(full.isOverflowed)
        assertTrue(full.isClosed)
        assertFalse(full.offerEvent("e3"))
        assertFalse(full.offerControl("HB"))
        assertEquals("e1", full.poll())
        assertEquals("e2", full.poll())
        assertEquals(null, full.poll())
    }

    @Test
    fun runEventsRouteExitsCleanlyWhenRunFinishesWithoutTerminalEvent() {
        val (tempDir, configStore) = newTestStore("osmat-run-no-terminal-")
        val runRegistry = AndroidRunRegistry()
        val routes = newRunRoutes(tempDir, configStore, runRegistry)
        try {
            val firstPublished = CountDownLatch(1)
            val allowFinish = CountDownLatch(1)
            val runId = runRegistry.startDetachedRun(runId = "run-no-term-1", sessionId = "sess-no-term") { handle ->
                handle.publishEvent("run_start", """{"type":"run_start","seq":1}""")
                firstPublished.countDown()
                allowFinish.await(5, TimeUnit.SECONDS)
                handle.publishEvent("delta", """{"type":"delta","seq":2}""")
                handle.publishEvent("delta", """{"type":"delta","seq":3}""")
                // Intentionally return without publishing run_done or run_error.
            }
            assertTrue(firstPublished.await(5, TimeUnit.SECONDS))

            val flushedReplay = CountDownLatch(1)
            val releaseFlush = CountDownLatch(1)
            val out = FlushBlockingOutputStream(
                blockOnFlushNumber = 2,
                reachedBlock = flushedReplay,
                releaseBlock = releaseFlush,
            )
            val req = LoopbackHttpCodec.ParsedHttpRequest(
                method = "GET",
                path = "/v1/runs/$runId/events",
                query = emptyMap(),
                rawHeaders = emptyMap(),
                body = "",
                rawQuery = "",
            )
            val routeDone = CountDownLatch(1)
            val dummySocket = Socket()
            Thread {
                routes.tryHandle(dummySocket, req, emptyMap(), out, "127.0.0.1", 4391)
                routeDone.countDown()
            }.apply { isDaemon = true; start() }

            assertTrue("subscriber flushed replay seq=1", flushedReplay.await(5, TimeUnit.SECONDS))
            allowFinish.countDown()
            releaseFlush.countDown()
            assertTrue("SSE stream should exit promptly on run finish without terminal event", routeDone.await(2, TimeUnit.SECONDS))
            assertEquals(listOf(1L, 2L, 3L), extractSseIds(out.asUtf8()))
            assertEquals(0, runRegistry.listActiveRuns().size)
        } finally {
            runRegistry.close()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun runEventsRouteExitsCleanlyWhenRunRegistryClosesDuringActiveStream() {
        val (tempDir, configStore) = newTestStore("osmat-run-registry-close-")
        val runRegistry = AndroidRunRegistry()
        val routes = newRunRoutes(tempDir, configStore, runRegistry)
        val keepRunAlive = CountDownLatch(1)
        try {
            val firstPublished = CountDownLatch(1)
            val runId = runRegistry.startDetachedRun(runId = "run-reg-close-1", sessionId = "sess-reg-close") { handle ->
                handle.publishEvent("run_start", """{"type":"run_start","seq":1}""")
                firstPublished.countDown()
                keepRunAlive.await(10, TimeUnit.SECONDS)
            }
            assertTrue(firstPublished.await(5, TimeUnit.SECONDS))

            val flushedReplay = CountDownLatch(1)
            val releaseFlush = CountDownLatch(1)
            val out = FlushBlockingOutputStream(
                blockOnFlushNumber = 2,
                reachedBlock = flushedReplay,
                releaseBlock = releaseFlush,
            )
            val req = LoopbackHttpCodec.ParsedHttpRequest(
                method = "GET",
                path = "/v1/runs/$runId/events",
                query = emptyMap(),
                rawHeaders = emptyMap(),
                body = "",
                rawQuery = "",
            )
            val routeDone = CountDownLatch(1)
            val dummySocket = Socket()
            Thread {
                routes.tryHandle(dummySocket, req, emptyMap(), out, "127.0.0.1", 4391)
                routeDone.countDown()
            }.apply { isDaemon = true; start() }

            assertTrue("subscriber flushed replay seq=1", flushedReplay.await(5, TimeUnit.SECONDS))
            releaseFlush.countDown()
            runRegistry.close()
            assertTrue("SSE stream should exit promptly on registry close", routeDone.await(2, TimeUnit.SECONDS))
            assertEquals(listOf(1L), extractSseIds(out.asUtf8()))
        } finally {
            keepRunAlive.countDown()
            runRegistry.close()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun streamSubscribedRunDrainsFullQueueAfterGracefulCloseWithoutDroppingFrames() {
        val (tempDir, configStore) = newTestStore("osmat-run-full-close-")
        val runRegistry = AndroidRunRegistry()
        val routes = newRunRoutes(tempDir, configStore, runRegistry)
        try {
            val pending = FailFastSseQueue<LoopbackSessionAndRunRoutes.RunStreamSignal>(
                ArrayBlockingQueue(2),
                LoopbackSessionAndRunRoutes.RunStreamSignal.Close,
            )
            assertTrue(
                pending.offerEvent(
                    LoopbackSessionAndRunRoutes.RunStreamSignal.Frame(
                        AndroidRunRegistry.BufferedRunEvent(seq = 1L, event = "delta", dataJson = """{"n":1}"""),
                    ),
                ),
            )
            assertTrue(
                pending.offerEvent(
                    LoopbackSessionAndRunRoutes.RunStreamSignal.Frame(
                        AndroidRunRegistry.BufferedRunEvent(seq = 2L, event = "delta", dataJson = """{"n":2}"""),
                    ),
                ),
            )
            pending.close()
            assertTrue(pending.isClosed)
            assertFalse(pending.isOverflowed)

            val sub = AndroidRunRegistry.SubscriptionResult(
                found = true,
                finished = false,
                replay = emptyList(),
                unsubscribe = {},
            )
            val out = ByteArrayOutputStream()
            val done = CountDownLatch(1)
            Thread {
                routes.streamSubscribedRun(sub, pending, afterSeq = 0L, output = out)
                done.countDown()
            }.apply { isDaemon = true; start() }

            assertTrue("streamSubscribedRun should drain full closed queue without hanging", done.await(2, TimeUnit.SECONDS))
            assertEquals(listOf(1L, 2L), extractSseIds(out.toString(StandardCharsets.UTF_8.name())))
        } finally {
            runRegistry.close()
            tempDir.deleteRecursively()
        }
    }
}
