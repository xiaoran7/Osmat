package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.NativeAgentHubKeepAliveStream
import dev.tanner.osmat.security.SecureConfigStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import javax.crypto.spec.SecretKeySpec

class NativeAgentHubKeepAliveRecoveryTest {

    private fun newTestStore(prefix: String): Pair<java.io.File, SecureConfigStore> {
        val tempDir = Files.createTempDirectory(prefix).toFile()
        val secretKey = SecretKeySpec(ByteArray(32) { 0x43 }, "AES")
        return tempDir to SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
    }

    private fun waitUntil(timeoutMs: Long = 4_000L, condition: () -> Boolean): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (condition()) return true
            Thread.sleep(20)
        }
        return condition()
    }

    private fun readHttpRequestHeaders(sock: Socket): List<String> {
        val reader = sock.getInputStream().bufferedReader(StandardCharsets.UTF_8)
        val lines = mutableListOf<String>()
        while (true) {
            val line = reader.readLine() ?: break
            if (line.isEmpty()) break
            lines.add(line)
        }
        return lines
    }

    private fun writeSse200(out: OutputStream, epoch: String, body: String) {
        val hdr = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\n" +
            "X-AgentHub-Replay-Epoch: $epoch\r\nCache-Control: no-cache\r\n\r\n"
        out.write(hdr.toByteArray(StandardCharsets.UTF_8))
        out.write(body.toByteArray(StandardCharsets.UTF_8))
        out.flush()
    }

    private fun withKeepAliveHarness(
        prefix: String,
        handler: (Socket, Int, CountDownLatch) -> Unit,
        block: (NativeAgentHubKeepAliveStream, SecureConfigStore, ServerSocket) -> Unit,
    ) {
        val stopServer = CountDownLatch(1)
        val attempt = AtomicInteger(0)
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val serverThread = Thread {
            while (!server.isClosed && stopServer.count > 0) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                val idx = attempt.incrementAndGet()
                Thread { sock.use { handler(it, idx, stopServer) } }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }
        val (tempDir, configStore) = newTestStore(prefix)
        configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-a")
        val keepAlive = NativeAgentHubKeepAliveStream(configStore, AgentHubGatewayClient(configStore))
        try {
            keepAlive.start()
            block(keepAlive, configStore, server)
        } finally {
            keepAlive.close()
            stopServer.countDown()
            runCatching { server.close() }
            serverThread.join(1_000)
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun rejectsCaptivePortal2xxHtmlWithoutSettingUpstreamConnectedAndRecoversOnSse() {
        val htmlServed = CountDownLatch(1)
        val sawConnectedDuringHtml = AtomicBoolean(false)
        val attempts = AtomicInteger(0)
        withKeepAliveHarness("osmat-native-html-", { s, idx, stopServer ->
            readHttpRequestHeaders(s)
            attempts.set(idx)
            val out = s.getOutputStream()
            if (idx == 1) {
                val html = "<html><body>Hotel Wi-Fi Captive Portal Login</body></html>"
                val bytes = html.toByteArray(StandardCharsets.UTF_8)
                val hdr = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\n" +
                    "Content-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
                out.write(hdr.toByteArray(StandardCharsets.UTF_8))
                out.write(bytes)
                out.flush()
                htmlServed.countDown()
            } else {
                writeSse200(out, "ep-sse", "id: 10\nevent: delta\ndata: {\"ok\":true}\n\n")
                stopServer.await(5, TimeUnit.SECONDS)
            }
        }) { keepAlive, _, _ ->
            assertTrue("Expected captive-portal HTML attempt", htmlServed.await(3, TimeUnit.SECONDS))
            Thread.sleep(150)
            if (keepAlive.telemetry().upstreamConnected && attempts.get() == 1) {
                sawConnectedDuringHtml.set(true)
            }
            assertFalse("2xx text/html must never set upstreamConnected=true", sawConnectedDuringHtml.get())
            assertEquals("HTML response must not populate ring buffer", 0, keepAlive.telemetry().bufferedCount)
            val probeOut = ByteArrayOutputStream()
            if (attempts.get() == 1) {
                assertFalse(keepAlive.serveClientStream(null, probeOut, "127.0.0.1", 4391))
                assertEquals(0, probeOut.size())
            }
            assertTrue(
                "Stream should recover once upstream returns text/event-stream",
                waitUntil(5_000L) { keepAlive.telemetry().upstreamConnected && keepAlive.telemetry().lastEventId == "10" },
            )
        }
    }

    @Test
    fun refreshConnectionClearBufferResetsUpstreamConnectedAndFencesLateAccountAFrames() {
        val accountAConnected = CountDownLatch(1)
        val releaseLateAccountAFrame = CountDownLatch(1)
        val lateFrameWritten = CountDownLatch(1)
        val allowAccountB = CountDownLatch(1)
        try {
            withKeepAliveHarness("osmat-native-fence-", { s, idx, stopServer ->
                val headers = readHttpRequestHeaders(s)
                val authHeader = headers.firstOrNull { it.startsWith("Authorization:", ignoreCase = true) }.orEmpty()
                val out = s.getOutputStream()
                if (idx == 1) {
                    writeSse200(out, "ep-acct-a", "id: 1\nevent: delta\ndata: {\"account\":\"A\",\"seq\":1}\n\n")
                    accountAConnected.countDown()
                    releaseLateAccountAFrame.await(5, TimeUnit.SECONDS)
                    runCatching {
                        out.write("id: 2\nevent: delta\ndata: {\"account\":\"A\",\"leaked\":true}\n\n".toByteArray(StandardCharsets.UTF_8))
                        out.flush()
                    }
                    lateFrameWritten.countDown()
                    stopServer.await(5, TimeUnit.SECONDS)
                } else {
                    allowAccountB.await(5, TimeUnit.SECONDS)
                    assertTrue("Expected Account B token on reconnect, got: $authHeader", authHeader.contains("tok-b"))
                    writeSse200(out, "ep-acct-b", "id: 100\nevent: delta\ndata: {\"account\":\"B\",\"seq\":1}\n\n")
                    stopServer.await(5, TimeUnit.SECONDS)
                }
            }) { keepAlive, configStore, server ->
                assertTrue(accountAConnected.await(3, TimeUnit.SECONDS))
                assertTrue(waitUntil { keepAlive.telemetry().upstreamConnected && keepAlive.telemetry().lastEventId == "1" })
                val genBefore = keepAlive.telemetry().sessionGeneration

                // Switch to Account B and clear buffer
                configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-b")
                keepAlive.refreshConnection(clearBuffer = true)

                val snapAfterClear = keepAlive.telemetry()
                assertFalse("refreshConnection(clearBuffer=true) must immediately reset upstreamConnected", snapAfterClear.upstreamConnected)
                assertTrue("sessionGeneration must advance on clearBuffer", snapAfterClear.sessionGeneration > genBefore)
                assertEquals(0, snapAfterClear.bufferedCount)
                assertNull(snapAfterClear.lastEventId)
                assertNull(snapAfterClear.replayEpoch)

                // Attempt to inject a late frame on Account A's closing socket
                releaseLateAccountAFrame.countDown()
                lateFrameWritten.await(2, TimeUnit.SECONDS)
                Thread.sleep(100)
                assertEquals("Late Account A frame must be fenced off", 0, keepAlive.telemetry().bufferedCount)
                assertNull("Late Account A cursor must not leak", keepAlive.telemetry().lastEventId)

                // Release Account B stream and verify clean state
                allowAccountB.countDown()
                assertTrue(
                    "Account B stream should connect cleanly",
                    waitUntil { keepAlive.telemetry().upstreamConnected && keepAlive.telemetry().lastEventId == "100" },
                )
                val replayed = keepAlive.replayEventsAfter(null, "ep-acct-b").orEmpty()
                assertTrue(replayed.isNotEmpty())
                assertTrue("Zero Account A frames allowed in Account B buffer", replayed.none { it.wireText().contains("\"account\":\"A\"") })
                assertTrue(replayed.any { it.wireText().contains("\"account\":\"B\"") })
            }
        } finally {
            releaseLateAccountAFrame.countDown()
            allowAccountB.countDown()
        }
    }

    @Test
    fun redirect3xxClearsOnNetworkHandoverWhile401And403StayPausedAcrossHandovers() {
        val attempts = AtomicInteger(0)
        withKeepAliveHarness("osmat-native-handover-", { s, idx, stopServer ->
            readHttpRequestHeaders(s)
            attempts.set(idx)
            val out = s.getOutputStream()
            when (idx) {
                1 -> {
                    out.write("HTTP/1.1 302 Found\r\nLocation: http://captive.portal/login\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray(StandardCharsets.UTF_8))
                    out.flush()
                }
                2 -> {
                    writeSse200(out, "ep-5g", "id: 5\nevent: delta\ndata: {\"net\":\"5g\"}\n\n")
                    stopServer.await(5, TimeUnit.SECONDS)
                }
                else -> {
                    out.write("HTTP/1.1 401 Unauthorized\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}".toByteArray(StandardCharsets.UTF_8))
                    out.flush()
                }
            }
        }) { keepAlive, _, _ ->
            // 1. Captive portal 302 pauses stream (exposed via telemetry.authPaused for backward compatibility)
            assertTrue(waitUntil { attempts.get() == 1 && keepAlive.telemetry().authPaused })
            Thread.sleep(250)
            assertEquals("Paused 302 loop must remain idle before handover", 1, attempts.get())

            // 2. Wi-Fi -> 5G handover clears redirectPaused and reconnects automatically
            keepAlive.setNetworkAvailable(available = true, forceRefresh = true)
            assertTrue(
                "3xx redirect pause must clear on network handover",
                waitUntil { keepAlive.telemetry().upstreamConnected && keepAlive.telemetry().lastEventId == "5" },
            )
            assertFalse(keepAlive.telemetry().authPaused)
        }

        // 3. Verify 401 and 403 stay paused across both handover and offline->online transitions
        for (authCode in listOf(401, 403)) {
            val authAttempts = AtomicInteger(0)
            withKeepAliveHarness("osmat-native-auth-$authCode-", { s, idx, stopServer ->
                readHttpRequestHeaders(s)
                authAttempts.set(idx)
                val out = s.getOutputStream()
                if (idx == 1) {
                    out.write("HTTP/1.1 $authCode Auth Error\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}".toByteArray(StandardCharsets.UTF_8))
                    out.flush()
                } else {
                    writeSse200(out, "ep-reauth", "id: 9\nevent: delta\ndata: {\"reauth\":true}\n\n")
                    stopServer.await(5, TimeUnit.SECONDS)
                }
            }) { keepAlive, _, _ ->
                assertTrue(waitUntil { authAttempts.get() == 1 && keepAlive.telemetry().authPaused })

                // Handover must NOT clear 401/403 pause
                keepAlive.setNetworkAvailable(available = true, forceRefresh = true)
                Thread.sleep(250)
                assertEquals("HTTP $authCode must stay paused across handover", 1, authAttempts.get())
                assertTrue(keepAlive.telemetry().authPaused)

                // Offline -> Online must NOT clear 401/403 pause
                keepAlive.setNetworkAvailable(available = false)
                Thread.sleep(100)
                keepAlive.setNetworkAvailable(available = true)
                Thread.sleep(250)
                assertEquals("HTTP $authCode must stay paused across offline->online", 1, authAttempts.get())
                assertTrue(keepAlive.telemetry().authPaused)

                // Only explicit refreshConnection() clears 401/403 pause
                keepAlive.refreshConnection()
                assertTrue(
                    "Explicit refreshConnection() should resume after HTTP $authCode",
                    waitUntil { keepAlive.telemetry().upstreamConnected && keepAlive.telemetry().lastEventId == "9" },
                )
            }
        }
    }
}
