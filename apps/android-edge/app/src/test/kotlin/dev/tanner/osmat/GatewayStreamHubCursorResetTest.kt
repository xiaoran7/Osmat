package dev.tanner.osmat

import dev.tanner.osmat.keepalive.GatewayStreamHub
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Verifies that stale SSE cursors (ahead of a restarted [GatewayStreamHub] sequence head)
 * reset to `0L` during replay and live streaming on `/v1/events`, while preserving normal
 * catch-up and negative-cursor handling.
 *
 * Author: Tanner
 */
class GatewayStreamHubCursorResetTest {

    @Test
    fun replayAfter_resetsStaleCursorOnEmptyRestartedHub() {
        val hub = GatewayStreamHub()

        val snapshot = hub.replayAfter(50L)

        assertTrue(snapshot.cursorReset)
        assertEquals(0L, snapshot.effectiveAfterSeq)
        assertTrue(snapshot.frames.isEmpty())
        assertTrue(hub.eventsAfter(50L).isEmpty())
    }

    @Test
    fun replayAfter_resetsStaleCursorAndReplaysBufferedFramesOnRestartedHub() {
        val hub = GatewayStreamHub()
        hub.publish("approval.blocked", """{"id":"a1"}""")
        hub.publish("approval.resolved", """{"id":"a2"}""")
        hub.publish("shizuku.emergency_stopped", """{"id":"a3"}""")

        val snapshot = hub.replayAfter(50L)

        assertTrue(snapshot.cursorReset)
        assertEquals(0L, snapshot.effectiveAfterSeq)
        assertEquals(listOf(1L, 2L, 3L), snapshot.frames.map { it.seq })
        assertEquals(
            listOf("approval.blocked", "approval.resolved", "shizuku.emergency_stopped"),
            snapshot.frames.map { it.type },
        )
        // Existing eventsAfter() callers keep their empty-on-ahead contract.
        assertTrue(hub.eventsAfter(50L).isEmpty())
    }

    @Test
    fun replayAfter_preservesNormalCatchUpWhenCursorWithinHead() {
        val hub = GatewayStreamHub()
        hub.publish("event.one", """{"n":1}""")
        hub.publish("event.two", """{"n":2}""")
        hub.publish("event.three", """{"n":3}""")

        val midCatchUp = hub.replayAfter(1L)
        assertFalse(midCatchUp.cursorReset)
        assertEquals(1L, midCatchUp.effectiveAfterSeq)
        assertEquals(listOf(2L, 3L), midCatchUp.frames.map { it.seq })

        val headCatchUp = hub.replayAfter(3L)
        assertFalse(headCatchUp.cursorReset)
        assertEquals(3L, headCatchUp.effectiveAfterSeq)
        assertTrue(headCatchUp.frames.isEmpty())
    }

    @Test
    fun replayAfter_clampsNegativeCursorWithoutFlaggingReset() {
        val hub = GatewayStreamHub()
        hub.publish("event.one", """{"n":1}""")
        hub.publish("event.two", """{"n":2}""")

        val snapshot = hub.replayAfter(-10L)

        assertFalse(snapshot.cursorReset)
        assertEquals(0L, snapshot.effectiveAfterSeq)
        assertEquals(listOf(1L, 2L), snapshot.frames.map { it.seq })
    }

    @Test
    fun sseStream_deliversLiveEventsAfterStaleCursorOnEmptyRestartedHub() {
        withLoopbackServer { server, port ->
            // Verify both ?after= and Last-Event-ID stale cursors recover on an empty restarted hub.
            for ((path, extraHeaders) in listOf(
                "/v1/events?after=50" to emptyMap(),
                "/v1/events" to mapOf("Last-Event-ID" to "75"),
            )) {
                val baseSeq = server.streamHub.latestSeq()
                val expectedSeq1 = baseSeq + 1L
                val expectedSeq2 = baseSeq + 2L
                val connectedLatch = CountDownLatch(1)
                val deliveredLatch = CountDownLatch(2)
                val receivedIds = CopyOnWriteArrayList<Long>()
                val receivedEvents = CopyOnWriteArrayList<String>()
                val executor = Executors.newSingleThreadExecutor()
                val socket = Socket(InetAddress.getByName("127.0.0.1"), port)
                try {
                    socket.soTimeout = 5_000
                    executor.execute {
                        runCatching {
                            writeGetRequest(socket, port, path, extraHeaders)
                            val reader = BufferedReader(InputStreamReader(socket.getInputStream(), StandardCharsets.UTF_8))
                            while (true) {
                                val line = reader.readLine() ?: break
                                if (line.startsWith(": connected")) {
                                    connectedLatch.countDown()
                                } else if (line.startsWith("id: ")) {
                                    val id = line.removePrefix("id: ").trim().toLongOrNull()
                                    if (id != null && id > baseSeq) {
                                        receivedIds.add(id)
                                        deliveredLatch.countDown()
                                    }
                                } else if (line.startsWith("event: ")) {
                                    receivedEvents.add(line.removePrefix("event: ").trim())
                                }
                            }
                        }
                    }

                    assertTrue("SSE client should connect for $path", connectedLatch.await(3, TimeUnit.SECONDS))
                    assertEquals(expectedSeq1, server.streamHub.publish("shizuku.emergency_stopped", """{"ok":true}"""))
                    assertEquals(expectedSeq2, server.streamHub.publish("approval.resolved", """{"decision":"approve"}"""))
                    assertTrue(
                        "Live frames must be delivered after stale cursor reset for $path; got ids=$receivedIds",
                        deliveredLatch.await(3, TimeUnit.SECONDS),
                    )
                    assertEquals(listOf(expectedSeq1, expectedSeq2), receivedIds.toList())
                    assertTrue(receivedEvents.contains("shizuku.emergency_stopped"))
                    assertTrue(receivedEvents.contains("approval.resolved"))
                } finally {
                    runCatching { socket.close() }
                    executor.shutdownNow()
                }
            }
        }
    }

    @Test
    fun sseStream_replaysBufferedFramesAndStreamsLiveWhenStaleCursorAheadOfBufferedHead() {
        withLoopbackServer { server, port ->
            server.streamHub.publish("approval.blocked", """{"seq":1}""")
            server.streamHub.publish("approval.resolved", """{"seq":2}""")
            server.streamHub.publish("approval.hardware_signed", """{"seq":3}""")

            val replayDoneLatch = CountDownLatch(3)
            val liveLatch = CountDownLatch(1)
            val receivedIds = CopyOnWriteArrayList<Long>()
            val executor = Executors.newSingleThreadExecutor()
            val socket = Socket(InetAddress.getByName("127.0.0.1"), port)
            try {
                socket.soTimeout = 5_000
                executor.execute {
                    runCatching {
                        writeGetRequest(socket, port, "/v1/events?after=50")
                        val reader = BufferedReader(InputStreamReader(socket.getInputStream(), StandardCharsets.UTF_8))
                        while (true) {
                            val line = reader.readLine() ?: break
                            if (line.startsWith("id: ")) {
                                val id = line.removePrefix("id: ").trim().toLongOrNull() ?: continue
                                receivedIds.add(id)
                                if (id <= 3L) replayDoneLatch.countDown()
                                if (id == 4L) liveLatch.countDown()
                            }
                        }
                    }
                }

                assertTrue("Buffered frames 1..3 should replay on stale cursor", replayDoneLatch.await(3, TimeUnit.SECONDS))
                assertEquals(4L, server.streamHub.publish("shizuku.emergency_stopped", """{"seq":4}"""))
                assertTrue("Live frame 4 should arrive after stale replay", liveLatch.await(3, TimeUnit.SECONDS))
                assertEquals(listOf(1L, 2L, 3L, 4L), receivedIds.toList())
            } finally {
                runCatching { socket.close() }
                executor.shutdownNow()
            }
        }
    }

    @Test
    fun sseStream_replayOnlyReplaysBufferedFramesOnStaleCursorNormalCatchUpAndNegativeCursor() {
        withLoopbackServer { server, port ->
            server.streamHub.publish("event.one", """{"n":1}""")
            server.streamHub.publish("event.two", """{"n":2}""")
            server.streamHub.publish("event.three", """{"n":3}""")

            // 1. Stale cursor with replayOnly=1 resets to 0L and replays 1..3
            val (staleCode, staleBody) = readFullHttpResponse(port, "/v1/events?after=50&replayOnly=1")
            assertEquals(200, staleCode)
            assertEquals(listOf(1L, 2L, 3L), parseSseIds(staleBody))

            // 2. Normal catch-up with after=1 replays only 2..3
            val (normalCode, normalBody) = readFullHttpResponse(port, "/v1/events?after=1&replayOnly=1")
            assertEquals(200, normalCode)
            assertEquals(listOf(2L, 3L), parseSseIds(normalBody))

            // 3. Negative cursor replays all buffered frames 1..3
            val (negCode, negBody) = readFullHttpResponse(port, "/v1/events?after=-5&replayOnly=1")
            assertEquals(200, negCode)
            assertEquals(listOf(1L, 2L, 3L), parseSseIds(negBody))
        }
    }

    private fun withLoopbackServer(block: (LoopbackControlServer, Int) -> Unit) {
        val tempRoot = Files.createTempDirectory("osmat-sse-cursor-reset-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        try {
            LoopbackControlServer(
                requestedPort = 0,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
            ).use { server ->
                val port = server.start()
                block(server, port)
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    private fun writeGetRequest(
        socket: Socket,
        port: Int,
        pathWithQuery: String,
        headers: Map<String, String> = emptyMap(),
    ) {
        val req = buildString {
            append("GET ").append(pathWithQuery).append(" HTTP/1.1\r\n")
            append("Host: 127.0.0.1:").append(port).append("\r\n")
            for ((k, v) in headers) {
                append(k).append(": ").append(v).append("\r\n")
            }
            append("Connection: close\r\n\r\n")
        }
        val out = socket.getOutputStream()
        out.write(req.toByteArray(StandardCharsets.UTF_8))
        out.flush()
    }

    private fun readFullHttpResponse(
        port: Int,
        pathWithQuery: String,
        headers: Map<String, String> = emptyMap(),
    ): Pair<Int, String> {
        Socket(InetAddress.getByName("127.0.0.1"), port).use { sock ->
            sock.soTimeout = 5_000
            writeGetRequest(sock, port, pathWithQuery, headers)
            val raw = sock.getInputStream().readBytes().toString(StandardCharsets.UTF_8)
            val code = raw.lineSequence().firstOrNull()?.split(' ')?.getOrNull(1)?.toIntOrNull() ?: 0
            return code to raw.substringAfter("\r\n\r\n", "")
        }
    }

    private fun parseSseIds(body: String): List<Long> =
        body.lineSequence()
            .filter { it.startsWith("id: ") }
            .mapNotNull { it.removePrefix("id: ").trim().toLongOrNull() }
            .toList()
}
