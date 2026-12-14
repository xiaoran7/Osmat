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
}
