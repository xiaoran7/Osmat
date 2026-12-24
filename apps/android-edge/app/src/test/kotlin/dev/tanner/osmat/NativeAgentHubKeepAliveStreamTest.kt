package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.NativeAgentHubKeepAliveStream
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.security.SecureConfigStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.spec.SecretKeySpec

class NativeAgentHubKeepAliveStreamTest {

    private fun newTestStore(prefix: String): Pair<java.io.File, SecureConfigStore> {
        val tempDir = Files.createTempDirectory(prefix).toFile()
        val secretKey = SecretKeySpec(ByteArray(32) { 0x42 }, "AES")
        return tempDir to SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
    }

    private fun waitUntil(timeoutMs: Long = 3_000L, condition: () -> Boolean): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (condition()) return true
            Thread.sleep(20)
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
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val thread = Thread {
            while (!server.isClosed && stopServer.count > 0) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                val idx = attempt.incrementAndGet()
                Thread { sock.use { handler(it, idx) } }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }
        return server to thread
    }

    private fun withKeepAliveHarness(
        prefix: String,
        handler: (Socket, Int, CountDownLatch) -> Unit,
        block: (NativeAgentHubKeepAliveStream) -> Unit,
    ) {
        val stopServer = CountDownLatch(1)
        val (server, serverThread) = startMockServer(stopServer) { s, idx -> handler(s, idx, stopServer) }
        val (tempDir, configStore) = newTestStore(prefix)
        configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-test")
        val keepAlive = NativeAgentHubKeepAliveStream(configStore, AgentHubGatewayClient(configStore))
        try {
            keepAlive.start()
            block(keepAlive)
        } finally {
            keepAlive.close()
            stopServer.countDown()
            runCatching { server.close() }
            serverThread.join(1_000)
            tempDir.deleteRecursively()
        }
    }

    private fun attachClientAsync(
        keepAlive: NativeAgentHubKeepAliveStream,
        afterCursor: String?,
        epoch: String,
    ): Triple<ByteArrayOutputStream, CountDownLatch, Thread> {
        val out = ByteArrayOutputStream()
        val exited = CountDownLatch(1)
        val thread = Thread {
            keepAlive.serveClientStream(afterCursor, out, "127.0.0.1", 4391, epoch)
            exited.countDown()
        }.apply { isDaemon = true; start() }
        return Triple(out, exited, thread)
    }

    private fun writeSse200(out: OutputStream, epoch: String, frame: String = "") {
        out.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nX-AgentHub-Replay-Epoch: $epoch\r\n\r\n$frame".toByteArray(StandardCharsets.UTF_8))
        out.flush()
    }

    @Test
    fun keepsUpstreamAliveAcrossClientDisconnectAndReplaysAfterEpochQueryViaLoopback() {
        val upstreamConnections = AtomicInteger(0)
        val upstreamOutputs = CopyOnWriteArrayList<OutputStream>()
        val firstConnected = CountDownLatch(1)
        val stopServer = CountDownLatch(1)

        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val serverThread = Thread {
            while (!server.isClosed && stopServer.count > 0) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                Thread {
                    sock.use { s ->
                        val reader = s.getInputStream().bufferedReader(StandardCharsets.UTF_8)
                        val reqLine = reader.readLine().orEmpty()
                        while (true) {
                            val line = reader.readLine() ?: break
                            if (line.isEmpty()) break
                        }
                        val out = s.getOutputStream()
                        val connIdx = upstreamConnections.incrementAndGet()
                        if (reqLine.contains("epoch=ep-STALE")) {
                            val err = """{"ok":false,"error":"EXPIRED_EPOCH"}"""
                            val resp = "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: ${err.length}\r\nConnection: close\r\n\r\n$err"
                            out.write(resp.toByteArray(StandardCharsets.UTF_8))
                            out.flush()
                            return@use
                        }
                        val hdr = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nX-AgentHub-Replay-Epoch: ep-1\r\n\r\n"
                        out.write(hdr.toByteArray(StandardCharsets.UTF_8))
                        out.write("id: 1\nevent: delta\ndata: {\"seq\":1}\n\n".toByteArray(StandardCharsets.UTF_8))
                        out.flush()
                        upstreamOutputs.add(out)
                        if (connIdx == 1) firstConnected.countDown()
                        stopServer.await(10, TimeUnit.SECONDS)
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        val (tempDir, configStore) = newTestStore("osmat-native-sse-")
        configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "test-tok")
        val loopback = LoopbackControlServer(requestedPort = 0, configStore = configStore, authToken = "tok-1")
        val keepAlive = loopback.nativeAgentHubStream

        try {
            val port = loopback.start()
            keepAlive.start()
            assertTrue("upstream should connect", firstConnected.await(5, TimeUnit.SECONDS))

            val deadline1 = System.currentTimeMillis() + 3_000L
            while (keepAlive.telemetry().bufferedCount < 1 && System.currentTimeMillis() < deadline1) {
                Thread.sleep(25)
            }
            assertEquals(1, keepAlive.telemetry().bufferedCount)
            assertEquals("1", keepAlive.telemetry().lastEventId)

            // Push event 2 while zero WebView clients are attached
            upstreamOutputs.first().write("id: 2\nevent: delta\ndata: {\"seq\":2}\n\n".toByteArray(StandardCharsets.UTF_8))
            upstreamOutputs.first().flush()

            val deadline2 = System.currentTimeMillis() + 3_000L
            while (keepAlive.telemetry().bufferedCount < 2 && System.currentTimeMillis() < deadline2) {
                Thread.sleep(25)
            }
            assertEquals(2, keepAlive.telemetry().bufferedCount)
            assertEquals(1, upstreamConnections.get())

            // Verify query parsing allows empty or after/epoch only
            val okQuery = NativeAgentHubKeepAliveStream.parseRelayQuery("after=1&epoch=ep-1")
            assertTrue(okQuery.relayAllowed)
            assertEquals("1", okQuery.afterCursor)
            assertEquals("ep-1", okQuery.requestedEpoch)
            assertFalse(NativeAgentHubKeepAliveStream.parseRelayQuery("after=1&runner=r1").relayAllowed)

            // Matching epoch replays id=2 directly from ring
            val missed = keepAlive.replayEventsAfter("1", "ep-1")
            assertNotNull(missed)
            assertEquals(1, missed!!.size)
            assertEquals("2", missed.first().upstreamId)
            assertTrue(missed.first().wireText().contains("\"seq\":2"))

            // Mismatched epoch returns null -> forces upstream fallback
            assertNull(keepAlive.replayEventsAfter("1", "ep-STALE"))

            // End-to-end loopback GET /v3/remote/stream?after=1&epoch=ep-1 hits native relay (still 1 upstream!)
            Socket("127.0.0.1", port).use { clientSock ->
                clientSock.soTimeout = 3_000
                val req = "GET /v3/remote/stream?after=1&epoch=ep-1&osmat_token=tok-1 HTTP/1.1\r\n" +
                    "Host: 127.0.0.1:$port\r\nConnection: close\r\n\r\n"
                clientSock.getOutputStream().write(req.toByteArray(StandardCharsets.UTF_8))
                clientSock.getOutputStream().flush()
                val buf = ByteArray(2048)
                val sb = StringBuilder()
                val ins = clientSock.getInputStream()
                val readEnd = System.currentTimeMillis() + 2_000L
                while (System.currentTimeMillis() < readEnd && !sb.contains("\"seq\":2")) {
                    val n = ins.read(buf)
                    if (n <= 0) break
                    sb.append(String(buf, 0, n, StandardCharsets.UTF_8))
                }
                val wire = sb.toString()
                assertTrue("Expected 200 OK, got: $wire", wire.contains("HTTP/1.1 200 OK"))
                assertTrue(wire.contains("X-AgentHub-Replay-Epoch: ep-1"))
                assertTrue(wire.contains("id: 2"))
                assertEquals("Native relay must serve ?after=&epoch= without opening new upstream", 1, upstreamConnections.get())
            }

            // Stale epoch falls back to direct proxy -> client receives real HTTP 400 from upstream!
            Socket("127.0.0.1", port).use { clientSock ->
                clientSock.soTimeout = 3_000
                val req = "GET /v3/remote/stream?after=1&epoch=ep-STALE&osmat_token=tok-1 HTTP/1.1\r\n" +
                    "Host: 127.0.0.1:$port\r\nConnection: close\r\n\r\n"
                clientSock.getOutputStream().write(req.toByteArray(StandardCharsets.UTF_8))
                clientSock.getOutputStream().flush()
                val resp = clientSock.getInputStream().readBytes().toString(StandardCharsets.UTF_8)
                assertTrue("Expected real upstream 400 fallback, got: $resp", resp.contains("HTTP/1.1 400"))
                assertTrue(resp.contains("EXPIRED_EPOCH"))
            }
        } finally {
            loopback.close()
            stopServer.countDown()
            runCatching { server.close() }
            serverThread.join(1_000)
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun parsesCursorCommentsForwardsAfterEpochAndResetsOnHttp400() {
        val observedRequestLines = CopyOnWriteArrayList<String>()
        val observedLastEventIds = CopyOnWriteArrayList<String>()
        val recoveredLatch = CountDownLatch(1)
        val stopServer = CountDownLatch(1)
        val attemptCounter = AtomicInteger(0)

        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val serverThread = Thread {
            while (!server.isClosed && stopServer.count > 0) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                Thread {
                    sock.use { s ->
                        val reader = s.getInputStream().bufferedReader(StandardCharsets.UTF_8)
                        val reqLine = reader.readLine().orEmpty()
                        var lastEventId = ""
                        while (true) {
                            val line = reader.readLine() ?: break
                            if (line.isEmpty()) break
                            if (line.startsWith("Last-Event-ID:", ignoreCase = true)) {
                                lastEventId = line.substringAfter(':').trim()
                            }
                        }
                        observedRequestLines.add(reqLine)
                        observedLastEventIds.add(lastEventId)
                        val out = s.getOutputStream()
                        when (attemptCounter.incrementAndGet()) {
                            1 -> {
                                // Initial connect: send : cursor 42 comment then close to trigger reconnect
                                val hdr = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nX-AgentHub-Replay-Epoch: ep-A\r\n\r\n"
                                out.write(hdr.toByteArray(StandardCharsets.UTF_8))
                                out.write(": cursor 42\n\n".toByteArray(StandardCharsets.UTF_8))
                                out.flush()
                                Thread.sleep(80)
                            }
                            2 -> {
                                // Second connect MUST carry ?after=42&epoch=ep-A; reply 400 (expired epoch)
                                val err = """{"error":"cursor_expired"}"""
                                val resp = "HTTP/1.1 400 Bad Request\r\nContent-Length: ${err.length}\r\nConnection: close\r\n\r\n$err"
                                out.write(resp.toByteArray(StandardCharsets.UTF_8))
                                out.flush()
                            }
                            else -> {
                                // Third connect MUST be clean bare /v3/remote/stream (cursor & epoch cleared!)
                                val hdr = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nX-AgentHub-Replay-Epoch: ep-B\r\n\r\n"
                                out.write(hdr.toByteArray(StandardCharsets.UTF_8))
                                out.write(": cursor 1\n\nid: 2\nevent: delta\ndata: {\"fresh\":true}\n\n".toByteArray(StandardCharsets.UTF_8))
                                out.flush()
                                recoveredLatch.countDown()
                                stopServer.await(5, TimeUnit.SECONDS)
                            }
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        val (tempDir, configStore) = newTestStore("osmat-native-400-")
        configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-1")
        val client = AgentHubGatewayClient(configStore = configStore)
        val keepAlive = NativeAgentHubKeepAliveStream(configStore = configStore, agentHubClient = client)

        try {
            keepAlive.start()
            assertTrue("Should recover after HTTP 400 cursor reset", recoveredLatch.await(8, TimeUnit.SECONDS))
            val deadline = System.currentTimeMillis() + 3_000L
            while (keepAlive.telemetry().replayEpoch != "ep-B" || keepAlive.telemetry().lastEventId != "2") {
                if (System.currentTimeMillis() >= deadline) break
                Thread.sleep(25)
            }
            assertTrue("Expected at least 3 attempts, got ${observedRequestLines.size}", observedRequestLines.size >= 3)
            assertTrue("2nd attempt must forward after=42&epoch=ep-A, got: ${observedRequestLines[1]}",
                observedRequestLines[1].contains("/v3/remote/stream?after=42&epoch=ep-A"))
            assertEquals("42", observedLastEventIds[1])
            assertTrue("3rd attempt after HTTP 400 must drop stale after/epoch, got: ${observedRequestLines[2]}",
                observedRequestLines[2].startsWith("GET /v3/remote/stream HTTP/"))
            assertEquals("ep-B", keepAlive.telemetry().replayEpoch)
            assertEquals("2", keepAlive.telemetry().lastEventId)

            // Verify `: cursor 1` was buffered and replayed to clients
            val replayed = keepAlive.replayEventsAfter("1", "ep-B")
            assertNotNull(replayed)
            assertEquals(1, replayed!!.size)
            assertEquals("2", replayed.first().upstreamId)
        } finally {
            keepAlive.close()
            stopServer.countDown()
            runCatching { server.close() }
            serverThread.join(1_000)
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun epochRolloverClearsRingAndDisconnectsAttachedClientAnd401PausesWithNoFake200() {
        val stopServer = CountDownLatch(1)
        val firstConnOutput = AtomicReference<OutputStream?>(null)
        val dropFirstConn = CountDownLatch(1)
        val secondConnReady = CountDownLatch(1)
        val attempt = AtomicInteger(0)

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
                        when (attempt.incrementAndGet()) {
                            1 -> {
                                out.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nX-AgentHub-Replay-Epoch: ep-1\r\n\r\n".toByteArray(StandardCharsets.UTF_8))
                                out.write("id: 10\nevent: delta\ndata: {\"v\":10}\n\n".toByteArray(StandardCharsets.UTF_8))
                                out.flush()
                                firstConnOutput.set(out)
                                dropFirstConn.await(5, TimeUnit.SECONDS)
                            }
                            2 -> {
                                // Epoch rolled over to ep-2!
                                out.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nX-AgentHub-Replay-Epoch: ep-2\r\n\r\n".toByteArray(StandardCharsets.UTF_8))
                                out.write("id: 1\nevent: delta\ndata: {\"v\":1}\n\n".toByteArray(StandardCharsets.UTF_8))
                                out.flush()
                                secondConnReady.countDown()
                                stopServer.await(5, TimeUnit.SECONDS)
                            }
                            else -> {
                                out.write("HTTP/1.1 401 Unauthorized\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}".toByteArray(StandardCharsets.UTF_8))
                                out.flush()
                            }
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        val (tempDir, configStore) = newTestStore("osmat-native-epoch-")
        configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-1")
        val client = AgentHubGatewayClient(configStore = configStore)
        val keepAlive = NativeAgentHubKeepAliveStream(configStore = configStore, agentHubClient = client)

        try {
            keepAlive.start()
            val deadline1 = System.currentTimeMillis() + 3_000L
            while (keepAlive.telemetry().bufferedCount < 1 && System.currentTimeMillis() < deadline1) {
                Thread.sleep(20)
            }
            val genBefore = keepAlive.telemetry().sessionGeneration

            // Attach client on ep-1; when upstream rolls over to ep-2, client loop MUST exit cleanly!
            val capture = ByteArrayOutputStream()
            val clientExited = CountDownLatch(1)
            val clientThread = Thread {
                keepAlive.serveClientStream(null, capture, "127.0.0.1", 4391, "ep-1")
                clientExited.countDown()
            }.apply { isDaemon = true; start() }
            Thread.sleep(100)

            // Trigger upstream disconnect -> reconnect with ep-2
            dropFirstConn.countDown()
            assertTrue("2nd upstream connection with ep-2 should connect", secondConnReady.await(5, TimeUnit.SECONDS))
            assertTrue("Attached client must disconnect immediately on epoch rollover", clientExited.await(3, TimeUnit.SECONDS))
            clientThread.join(1_000)
            assertTrue(keepAlive.telemetry().sessionGeneration > genBefore)
            assertEquals("ep-2", keepAlive.telemetry().replayEpoch)
            // Old event id=10 from ep-1 must have been cleared
            assertNull(keepAlive.replayEventsAfter("10", "ep-2"))

            // Force refresh into 3rd attempt which returns 401 -> must pause and refuse fake-200!
            keepAlive.refreshConnection(clearBuffer = true)
            val deadline401 = System.currentTimeMillis() + 3_000L
            while (!keepAlive.telemetry().authPaused && System.currentTimeMillis() < deadline401) {
                Thread.sleep(25)
            }
            assertTrue("401 should pause reconnect loop", keepAlive.telemetry().authPaused)
            val attemptsAfterPause = attempt.get()
            Thread.sleep(300)
            assertEquals("Paused 401 loop must not hammer upstream", attemptsAfterPause, attempt.get())

            val noFakeOut = ByteArrayOutputStream()
            val served = keepAlive.serveClientStream(null, noFakeOut, "127.0.0.1", 4391)
            assertFalse("serveClientStream must return false when 401/disconnected", served)
            assertEquals("Zero bytes may be written before returning false (no fake 200)", 0, noFakeOut.size())

            // Verify networkAvailable(false) pauses and updates telemetry cleanly
            keepAlive.setNetworkAvailable(false)
            assertFalse(keepAlive.telemetry().networkAvailable)
            keepAlive.setNetworkAvailable(true)
            assertTrue(keepAlive.telemetry().networkAvailable)
        } finally {
            keepAlive.close()
            stopServer.countDown()
            dropFirstConn.countDown()
            runCatching { server.close() }
            serverThread.join(1_000)
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun enforcesRingByteCapEvictionGapAndSkipsOversizedSingleFrame() {
        assertEquals(6 * 1024 * 1024, NativeAgentHubKeepAliveStream.DEFAULT_MAX_RING_BYTES)
        assertEquals(512 * 1024, NativeAgentHubKeepAliveStream.DEFAULT_MAX_SINGLE_FRAME_BYTES)

        val stopServer = CountDownLatch(1)
        val connected = CountDownLatch(1)
        val outRef = AtomicReference<OutputStream?>(null)

        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val serverThread = Thread {
            val sock = runCatching { server.accept() }.getOrNull() ?: return@Thread
            sock.use { s ->
                val reader = s.getInputStream().bufferedReader(StandardCharsets.UTF_8)
                while (true) {
                    val line = reader.readLine() ?: break
                    if (line.isEmpty()) break
                }
                val out = s.getOutputStream()
                out.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nX-AgentHub-Replay-Epoch: ep-cap\r\n\r\n".toByteArray(StandardCharsets.UTF_8))
                out.flush()
                outRef.set(out)
                connected.countDown()
                stopServer.await(10, TimeUnit.SECONDS)
            }
        }.apply { isDaemon = true; start() }

        val (tempDir, configStore) = newTestStore("osmat-native-cap-")
        configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-cap")
        val client = AgentHubGatewayClient(configStore = configStore)
        // Small byte caps for fast deterministic OOM-guard verification
        val keepAlive = NativeAgentHubKeepAliveStream(
            configStore = configStore,
            agentHubClient = client,
            maxRingCapacity = 100,
            maxRingBytes = 240,
            maxSingleFrameBytes = 140,
        )

        try {
            keepAlive.start()
            assertTrue(connected.await(5, TimeUnit.SECONDS))
            val out = outRef.get()!!

            // Write 5 events (~65 bytes each = ~325 bytes > 240 byte cap) -> oldest evicted!
            val pad = "x".repeat(30)
            for (i in 1..5) {
                out.write("id: $i\nevent: delta\ndata: {\"p\":\"$pad\"}\n\n".toByteArray(StandardCharsets.UTF_8))
            }
            out.flush()

            val d1 = System.currentTimeMillis() + 3_000L
            while (keepAlive.telemetry().lastEventId != "5" && System.currentTimeMillis() < d1) {
                Thread.sleep(20)
            }
            val tel = keepAlive.telemetry()
            assertEquals("5", tel.lastEventId)
            assertTrue("Buffered bytes (${tel.bufferedBytes}) must stay <= 240", tel.bufferedBytes <= 240)
            assertTrue("Old events must be evicted", tel.bufferedCount < 5)

            // Evicted cursor id=1 MUST return null (gap -> fallback to upstream!)
            assertNull("Evicted cursor must return null", keepAlive.replayEventsAfter("1", "ep-cap"))
            // Retained cursor id=4 MUST replay id=5 cleanly
            val retainedReplay = keepAlive.replayEventsAfter("4", "ep-cap")
            assertNotNull(retainedReplay)
            assertEquals(listOf("5"), retainedReplay!!.map { it.upstreamId })

            // Attach live client, send oversized frame (> 140 bytes) -> delivered live, NOT cached in ring!
            val liveCapture = ByteArrayOutputStream()
            val liveThread = Thread {
                keepAlive.serveClientStream("5", liveCapture, "127.0.0.1", 4391, "ep-cap")
            }.apply { isDaemon = true; start() }
            Thread.sleep(100)

            val hugePayload = "Z".repeat(180)
            out.write("id: 6\nevent: delta\ndata: {\"huge\":\"$hugePayload\"}\n\n".toByteArray(StandardCharsets.UTF_8))
            out.flush()

            val d2 = System.currentTimeMillis() + 3_000L
            while (keepAlive.telemetry().lastEventId != "6" && System.currentTimeMillis() < d2) {
                Thread.sleep(20)
            }
            Thread.sleep(80)
            keepAlive.stop()
            liveThread.join(2_000)

            assertEquals("Oversized frame must not be retained in ring", 0, keepAlive.telemetry().bufferedCount)
            assertEquals(0, keepAlive.telemetry().bufferedBytes)
            assertTrue("Oversized frame must still be broadcast live to attached clients",
                liveCapture.toString(StandardCharsets.UTF_8.name()).contains(hugePayload))
            assertNull("Cursor before uncached oversized frame must return null",
                keepAlive.replayEventsAfter("5", "ep-cap"))
        } finally {
            keepAlive.close()
            stopServer.countDown()
            runCatching { server.close() }
            serverThread.join(1_000)
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun networkLossImmediatelyDisconnectsAttachedLoopbackClient() {
        withKeepAliveHarness("osmat-native-offline-", { s, _, stopServer ->
            readHttpRequestHeaders(s)
            writeSse200(s.getOutputStream(), "ep-net", "id: 1\nevent: delta\ndata: {\"ok\":true}\n\n")
            stopServer.await(10, TimeUnit.SECONDS)
        }) { keepAlive ->
            assertTrue(waitUntil { keepAlive.telemetry().bufferedCount >= 1 })
            val (clientOut, clientExited, clientThread) = attachClientAsync(keepAlive, null, "ep-net")
            assertTrue(waitUntil { clientOut.size() > 0 })

            val startNs = System.nanoTime()
            keepAlive.setNetworkAvailable(false)
            assertTrue("Client must disconnect within 1s on offline", clientExited.await(1, TimeUnit.SECONDS))
            val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNs)
            assertTrue("Expected disconnect < 1000ms, was ${elapsedMs}ms", elapsedMs < 1_000L)
            clientThread.join(1_000)

            val noFakeOut = ByteArrayOutputStream()
            assertFalse(keepAlive.serveClientStream(null, noFakeOut, "127.0.0.1", 4391))
            assertEquals(0, noFakeOut.size())
        }
    }

    @Test
    fun retryAfterOn429And503DisconnectsClientAndDelaysReconnect() {
        val dropFirst = CountDownLatch(1)
        val attemptTimesMs = CopyOnWriteArrayList<Long>()
        val fourthAttempt = CountDownLatch(1)
        try {
            withKeepAliveHarness("osmat-native-429-", { s, idx, stopServer ->
                readHttpRequestHeaders(s)
                attemptTimesMs.add(System.currentTimeMillis())
                val out = s.getOutputStream()
                when (idx) {
                    1 -> {
                        writeSse200(out, "ep-ra", "id: 1\nevent: delta\ndata: {}\n\n")
                        dropFirst.await(5, TimeUnit.SECONDS)
                    }
                    2 -> {
                        out.write("HTTP/1.1 429 Too Many Requests\r\nRetry-After: 1\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}".toByteArray(StandardCharsets.UTF_8))
                        out.flush()
                    }
                    3 -> {
                        // RFC-1123 has 1-second resolution (truncates sub-second ms); +2200ms guarantees >= 1201ms delay.
                        val rfcDate = DateTimeFormatter.RFC_1123_DATE_TIME.format(
                            Instant.ofEpochMilli(System.currentTimeMillis() + 2_200L).atZone(ZoneOffset.UTC),
                        )
                        out.write("HTTP/1.1 503 Service Unavailable\r\nRetry-After: $rfcDate\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}".toByteArray(StandardCharsets.UTF_8))
                        out.flush()
                    }
                    else -> {
                        writeSse200(out, "ep-ra")
                        fourthAttempt.countDown()
                        stopServer.await(5, TimeUnit.SECONDS)
                    }
                }
            }) { keepAlive ->
                assertTrue(waitUntil { keepAlive.telemetry().bufferedCount >= 1 })
                val (clientOut, clientExited, clientThread) = attachClientAsync(keepAlive, null, "ep-ra")
                assertTrue(waitUntil { clientOut.size() > 0 })

                dropFirst.countDown()
                assertTrue("Client must disconnect on HTTP 429", clientExited.await(3, TimeUnit.SECONDS))
                clientThread.join(1_000)
                assertTrue("Should complete 429 + 503 Retry-After delays and reconnect", fourthAttempt.await(8, TimeUnit.SECONDS))
                assertTrue("Expected at least 4 attempts", attemptTimesMs.size >= 4)
                val gapAfter429 = attemptTimesMs[2] - attemptTimesMs[1]
                val gapAfter503 = attemptTimesMs[3] - attemptTimesMs[2]
                assertTrue("Expected 429 Retry-After >= 850ms, got ${gapAfter429}ms", gapAfter429 >= 850L)
                assertTrue("Expected 503 RFC-1123 Retry-After >= 800ms, got ${gapAfter503}ms", gapAfter503 >= 800L)
            }
        } finally {
            dropFirst.countDown()
        }
    }

    @Test
    fun redirects302And307PauseLoopDisconnectClientAndResumeOnRefresh() {
        val dropFirst = CountDownLatch(1)
        val attempts = AtomicInteger(0)
        try {
            withKeepAliveHarness("osmat-native-3xx-", { s, idx, stopServer ->
                readHttpRequestHeaders(s)
                attempts.set(idx)
                val out = s.getOutputStream()
                when (idx) {
                    1 -> {
                        writeSse200(out, "ep-3xx", "id: 1\nevent: delta\ndata: {}\n\n")
                        dropFirst.await(5, TimeUnit.SECONDS)
                    }
                    2 -> {
                        out.write("HTTP/1.1 302 Found\r\nLocation: https://sso.example/login\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray(StandardCharsets.UTF_8))
                        out.flush()
                    }
                    3 -> {
                        out.write("HTTP/1.1 307 Temporary Redirect\r\nLocation: https://sso.example/login\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray(StandardCharsets.UTF_8))
                        out.flush()
                    }
                    else -> {
                        writeSse200(out, "ep-3xx", "id: 2\nevent: delta\ndata: {\"resumed\":true}\n\n")
                        stopServer.await(5, TimeUnit.SECONDS)
                    }
                }
            }) { keepAlive ->
                assertTrue(waitUntil { keepAlive.telemetry().bufferedCount >= 1 })
                val (clientOut, clientExited, clientThread) = attachClientAsync(keepAlive, null, "ep-3xx")
                assertTrue(waitUntil { clientOut.size() > 0 })

                dropFirst.countDown()
                assertTrue("Client must disconnect on 302 redirect", clientExited.await(3, TimeUnit.SECONDS))
                clientThread.join(1_000)
                assertTrue(waitUntil { keepAlive.telemetry().authPaused })
                Thread.sleep(300)
                assertEquals("Paused 302 loop must not retry", 2, attempts.get())
                val noFake = ByteArrayOutputStream()
                assertFalse(keepAlive.serveClientStream(null, noFake, "127.0.0.1", 4391))
                assertEquals(0, noFake.size())

                keepAlive.refreshConnection()
                assertTrue(waitUntil { attempts.get() >= 3 && keepAlive.telemetry().authPaused })
                Thread.sleep(300)
                assertEquals("Paused 307 loop must not retry", 3, attempts.get())

                keepAlive.refreshConnection()
                assertTrue(waitUntil { keepAlive.telemetry().upstreamConnected && keepAlive.telemetry().lastEventId == "2" })
            }
        } finally {
            dropFirst.countDown()
        }
    }

    @Test
    fun http500And502DisconnectAttachedClientWhileBackingOff() {
        val dropFirst = CountDownLatch(1)
        val retryAfter502 = CountDownLatch(1)
        try {
            withKeepAliveHarness("osmat-native-5xx-", { s, idx, _ ->
                readHttpRequestHeaders(s)
                val out = s.getOutputStream()
                when (idx) {
                    1 -> {
                        writeSse200(out, "ep-5xx", "id: 1\nevent: delta\ndata: {}\n\n")
                        dropFirst.await(5, TimeUnit.SECONDS)
                    }
                    2 -> {
                        out.write("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}".toByteArray(StandardCharsets.UTF_8))
                        out.flush()
                    }
                    else -> {
                        out.write("HTTP/1.1 500 Internal Server Error\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}".toByteArray(StandardCharsets.UTF_8))
                        out.flush()
                        retryAfter502.countDown()
                    }
                }
            }) { keepAlive ->
                assertTrue(waitUntil { keepAlive.telemetry().bufferedCount >= 1 })
                val (clientOut, clientExited, clientThread) = attachClientAsync(keepAlive, null, "ep-5xx")
                assertTrue(waitUntil { clientOut.size() > 0 })

                dropFirst.countDown()
                assertTrue("Client must disconnect immediately on HTTP 502", clientExited.await(3, TimeUnit.SECONDS))
                clientThread.join(1_000)
                assertFalse(keepAlive.telemetry().authPaused)
                assertTrue("Loop must keep backing off and retrying after 502", retryAfter502.await(4, TimeUnit.SECONDS))
            }
        } finally {
            dropFirst.countDown()
        }
    }

    @Test
    fun transientEofKeepsClientOpenOnFastRecoveryAndDisconnectsOnFailedRetryOrGraceTimeout() {
        val dropConn1 = CountDownLatch(1)
        val dropConn2 = CountDownLatch(1)
        val dropConn4 = CountDownLatch(1)
        val conn2Ready = CountDownLatch(1)
        val phase = AtomicInteger(1)
        try {
            withKeepAliveHarness("osmat-native-eof-", { s, _, stopServer ->
                when (phase.get()) {
                    1 -> {
                        phase.compareAndSet(1, 2)
                        readHttpRequestHeaders(s)
                        writeSse200(s.getOutputStream(), "ep-tr", "id: 1\nevent: delta\ndata: {\"step\":1}\n\n")
                        dropConn1.await(5, TimeUnit.SECONDS)
                    }
                    2 -> {
                        phase.compareAndSet(2, 3)
                        readHttpRequestHeaders(s)
                        writeSse200(s.getOutputStream(), "ep-tr", "id: 2\nevent: delta\ndata: {\"step\":2}\n\n")
                        conn2Ready.countDown()
                        dropConn2.await(5, TimeUnit.SECONDS)
                    }
                    3 -> {
                        // Fail reconnect attempt(s) until client disconnect is observed
                        readHttpRequestHeaders(s)
                    }
                    4 -> {
                        phase.compareAndSet(4, 5)
                        readHttpRequestHeaders(s)
                        writeSse200(s.getOutputStream(), "ep-tr", "id: 3\nevent: delta\ndata: {\"step\":3}\n\n")
                        dropConn4.await(5, TimeUnit.SECONDS)
                    }
                    else -> {
                        // Stall without responding so the ~4s transient grace window expires
                        stopServer.await(10, TimeUnit.SECONDS)
                    }
                }
            }) { keepAlive ->
                assertTrue(waitUntil { keepAlive.telemetry().lastEventId == "1" })
                val (c1Out, c1Exited, c1Thread) = attachClientAsync(keepAlive, null, "ep-tr")
                assertTrue(waitUntil { c1Out.toString(StandardCharsets.UTF_8.name()).contains("\"step\":1") })

                dropConn1.countDown()
                assertTrue(conn2Ready.await(4, TimeUnit.SECONDS))
                assertTrue(waitUntil { c1Out.toString(StandardCharsets.UTF_8.name()).contains("\"step\":2") })
                assertEquals("Client must remain open after fast transient recovery", 1L, c1Exited.count)

                dropConn2.countDown()
                assertTrue("Client must disconnect when first reconnect retry fails", c1Exited.await(3, TimeUnit.SECONDS))
                c1Thread.join(1_000)

                phase.set(4)
                keepAlive.refreshConnection()
                assertTrue(waitUntil(6_000L) { keepAlive.telemetry().lastEventId == "3" && keepAlive.telemetry().upstreamConnected })
                val (c2Out, c2Exited, c2Thread) = attachClientAsync(keepAlive, "2", "ep-tr")
                assertTrue(waitUntil { c2Out.toString(StandardCharsets.UTF_8.name()).contains("\"step\":3") })

                val drop4AtNs = System.nanoTime()
                dropConn4.countDown()
                assertTrue("Client must disconnect once ~4s grace window elapses", c2Exited.await(6, TimeUnit.SECONDS))
                val graceElapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - drop4AtNs)
                assertTrue("Expected grace disconnect around 4s (3.5s..6s), got ${graceElapsedMs}ms", graceElapsedMs in 3_500L..6_000L)
                c2Thread.join(1_000)
            }
        } finally {
            dropConn1.countDown()
            dropConn2.countDown()
            dropConn4.countDown()
        }
    }
}
