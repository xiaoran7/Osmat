package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.MobileNodeRelayPowerPolicy
import dev.tanner.osmat.agenthub.MobileNodeRelayWorker
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.spec.SecretKeySpec

class MobileNodeRelayScreenOffPowerPolicyTest {

    private val json = Json { ignoreUnknownKeys = true }

    private data class ParsedRequest(
        val method: String,
        val target: String,
        val authorization: String,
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
        val authorization = lines.drop(1)
            .firstOrNull { it.startsWith("Authorization:", ignoreCase = true) }
            ?.substringAfter(':')?.trim().orEmpty()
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
        return ParsedRequest(method, target, authorization, String(bodyBytes, StandardCharsets.UTF_8))
    }

    private fun writeJsonResponse(sock: Socket, status: Int, body: String) {
        val bytes = body.toByteArray(StandardCharsets.UTF_8)
        val hdr = "HTTP/1.1 $status OK\r\nContent-Type: application/json; charset=utf-8\r\n" +
            "Content-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
        val out = sock.getOutputStream()
        out.write(hdr.toByteArray(StandardCharsets.UTF_8))
        out.write(bytes)
        out.flush()
    }

    private fun startMockServer(
        handler: (Socket, ParsedRequest, CountDownLatch) -> Unit,
    ): Triple<ServerSocket, CountDownLatch, () -> Unit> {
        val stopServer = CountDownLatch(1)
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val thread = Thread {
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
            thread.join(1_000)
        }
        return Triple(server, stopServer, cleanup)
    }

    private fun newConfigStore(prefix: String, port: Int): Pair<java.io.File, SecureConfigStore> {
        val tempDir = Files.createTempDirectory(prefix).toFile()
        val secretKey = SecretKeySpec(ByteArray(32) { 0x51 }, "AES")
        val store = SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
        store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:$port", token = "tok-relay-power")
        return tempDir to store
    }

    @Test
    fun policyConstantsPauseDecisionAndBackoffProgression() {
        val policy = MobileNodeRelayPowerPolicy()

        assertEquals(4_000L, MobileNodeRelayPowerPolicy.INITIAL_ERROR_BACKOFF_MS)
        assertEquals(30_000L, MobileNodeRelayPowerPolicy.INTERACTIVE_MAX_ERROR_BACKOFF_MS)
        assertEquals(120_000L, MobileNodeRelayPowerPolicy.SCREEN_OFF_MAX_ERROR_BACKOFF_MS)

        assertFalse(policy.shouldPauseRelay(screenInteractive = true))
        assertTrue(policy.shouldPauseRelay(screenInteractive = false))
        assertEquals(30_000L, policy.maxErrorBackoffMs(screenInteractive = true))
        assertEquals(120_000L, policy.maxErrorBackoffMs(screenInteractive = false))

        var interactiveBackoff = policy.initialErrorBackoffMs
        val interactiveSteps = mutableListOf(interactiveBackoff)
        repeat(4) {
            interactiveBackoff = policy.nextErrorBackoffMs(interactiveBackoff, screenInteractive = true)
            interactiveSteps.add(interactiveBackoff)
        }
        assertEquals(listOf(4_000L, 8_000L, 16_000L, 30_000L, 30_000L), interactiveSteps)

        var screenOffBackoff = policy.initialErrorBackoffMs
        val screenOffSteps = mutableListOf(screenOffBackoff)
        repeat(6) {
            screenOffBackoff = policy.nextErrorBackoffMs(screenOffBackoff, screenInteractive = false)
            screenOffSteps.add(screenOffBackoff)
        }
        assertEquals(listOf(4_000L, 8_000L, 16_000L, 32_000L, 64_000L, 120_000L, 120_000L), screenOffSteps)

        assertEquals(
            4_000L,
            policy.advanceErrorBackoffMs(currentBackoffMs = 64_000L, screenInteractive = true, resetRequested = true),
        )
    }

    @Test
    fun screenOffAbortsInFlightLongPollProducesZeroIdleRequestsAndWakesImmediatelyWithFreshHeartbeat() {
        val firstHeartbeatSeen = CountDownLatch(1)
        val secondHeartbeatSeen = CountDownLatch(1)
        val firstPollEntered = CountDownLatch(1)
        val firstPollAbortedByClient = CountDownLatch(1)
        val secondPollEntered = CountDownLatch(1)
        val heartbeatCount = AtomicInteger(0)
        val pollCount = AtomicInteger(0)
        val secondHeartbeatNanos = AtomicReference(0L)

        val (server, _, stopServer) = startMockServer { sock, req, stopLatch ->
            when {
                req.target.startsWith("/v3/remote/mobile-nodes/heartbeat") -> {
                    val n = heartbeatCount.incrementAndGet()
                    writeJsonResponse(sock, 200, """{"ok":true}""")
                    if (n == 1) {
                        firstHeartbeatSeen.countDown()
                    } else if (n == 2) {
                        secondHeartbeatNanos.set(System.nanoTime())
                        secondHeartbeatSeen.countDown()
                    }
                }
                req.target.startsWith("/v3/remote/mobile-nodes/") && req.target.contains("/poll") -> {
                    val n = pollCount.incrementAndGet()
                    if (n == 1) {
                        firstPollEntered.countDown()
                        // Block reading until client aborts the idle long-poll socket on screen-off.
                        sock.soTimeout = 5_000
                        runCatching { sock.getInputStream().read() }
                        firstPollAbortedByClient.countDown()
                    } else {
                        secondPollEntered.countDown()
                        writeJsonResponse(sock, 200, """{"ok":true,"command":null}""")
                        stopLatch.await(5, TimeUnit.SECONDS)
                    }
                }
                else -> {
                    // Reject SSE keepalive stream cleanly so this test isolates relay traffic.
                    writeJsonResponse(sock, 401, """{"ok":false}""")
                }
            }
        }

        val (tempDir, configStore) = newConfigStore("osmat-relay-screen-off-", server.localPort)
        val loopback = LoopbackControlServer(
            context = null,
            requestedPort = 0,
            configStore = configStore,
            posixShell = EmbeddedPosixShell(workspaceRoot = tempDir),
        )
        try {
            loopback.crossDeviceBridge.updateConfig(buildJsonObject { put("allowRemoteDeviceControl", true) })
            loopback.startNativeKeepAliveStream()

            assertTrue("Initial heartbeat should reach server", firstHeartbeatSeen.await(3, TimeUnit.SECONDS))
            assertTrue("First idle long-poll should reach server", firstPollEntered.await(3, TimeUnit.SECONDS))

            val offStartNanos = System.nanoTime()
            loopback.notifyScreenInteractive(false)

            assertTrue(
                "Screen-off must abort in-flight idle long-poll promptly",
                firstPollAbortedByClient.await(1_000, TimeUnit.MILLISECONDS),
            )
            val abortLatencyMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - offStartNanos)
            assertTrue("Expected screen-off abort < 1000ms, got ${abortLatencyMs}ms", abortLatencyMs < 1_000L)

            val hbAtOff = heartbeatCount.get()
            val pollAtOff = pollCount.get()
            // Even explicit wakeRelay() while screen-off must keep the relay parked with 0 idle HTTP requests.
            loopback.crossDeviceBridge.wakeRelay()
            Thread.sleep(450)
            assertEquals("Expected 0 additional heartbeats while screen-off", hbAtOff, heartbeatCount.get())
            assertEquals("Expected 0 additional polls while screen-off", pollAtOff, pollCount.get())

            val wakeStartNanos = System.nanoTime()
            loopback.notifyScreenInteractive(true)

            assertTrue(
                "Screen-on must trigger an immediate fresh heartbeat",
                secondHeartbeatSeen.await(1_000, TimeUnit.MILLISECONDS),
            )
            val wakeLatencyMs = TimeUnit.NANOSECONDS.toMillis(secondHeartbeatNanos.get() - wakeStartNanos)
            assertTrue("Expected screen-on wakeup < 1000ms, got ${wakeLatencyMs}ms", wakeLatencyMs < 1_000L)
            assertTrue("Screen-on must resume long-poll after fresh heartbeat", secondPollEntered.await(1_500, TimeUnit.MILLISECONDS))
        } finally {
            loopback.close()
            stopServer()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun initialScreenOffStartupRemainsPausedUntilScreenTurnsOn() {
        val relayRequests = CopyOnWriteArrayList<String>()
        val firstHeartbeatSeen = CountDownLatch(1)

        val (server, _, stopServer) = startMockServer { sock, req, _ ->
            when {
                req.target.startsWith("/v3/remote/mobile-nodes/heartbeat") -> {
                    relayRequests.add(req.target)
                    writeJsonResponse(sock, 200, """{"ok":true}""")
                    firstHeartbeatSeen.countDown()
                }
                req.target.startsWith("/v3/remote/mobile-nodes/") && req.target.contains("/poll") -> {
                    relayRequests.add(req.target)
                    writeJsonResponse(sock, 200, """{"ok":true,"command":null}""")
                }
                else -> writeJsonResponse(sock, 401, """{"ok":false}""")
            }
        }

        val (tempDir, configStore) = newConfigStore("osmat-relay-init-off-", server.localPort)
        val loopback = LoopbackControlServer(
            context = null,
            requestedPort = 0,
            configStore = configStore,
            posixShell = EmbeddedPosixShell(workspaceRoot = tempDir),
        )
        try {
            loopback.crossDeviceBridge.updateConfig(buildJsonObject { put("allowRemoteDeviceControl", true) })
            loopback.notifyScreenInteractive(false)
            loopback.startNativeKeepAliveStream()

            Thread.sleep(450)
            assertTrue(
                "Expected 0 relay HTTP requests during initial screen-off startup, got $relayRequests",
                relayRequests.isEmpty(),
            )

            loopback.notifyScreenInteractive(true)
            assertTrue("Expected immediate heartbeat after screen turns on", firstHeartbeatSeen.await(1_000, TimeUnit.MILLISECONDS))
        } finally {
            loopback.close()
            stopServer()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun inFlightClaimedCommandCompletesAndPostsResultAfterScreenTurnsOff() {
        val commandStarted = CountDownLatch(1)
        val allowCommandFinish = CountDownLatch(1)
        val secondPollEntered = CountDownLatch(1)
        val secondPollAborted = CountDownLatch(1)
        val resultPosted = CountDownLatch(1)
        val postedResultBody = AtomicReference("")
        val pollCount = AtomicInteger(0)
        val heartbeatCount = AtomicInteger(0)

        val (server, _, stopServer) = startMockServer { sock, req, _ ->
            when {
                req.target.startsWith("/v3/remote/mobile-nodes/heartbeat") -> {
                    heartbeatCount.incrementAndGet()
                    writeJsonResponse(sock, 200, """{"ok":true}""")
                }
                req.target.startsWith("/v3/remote/mobile-nodes/") && req.target.contains("/poll") -> {
                    val n = pollCount.incrementAndGet()
                    if (n == 1) {
                        writeJsonResponse(
                            sock,
                            200,
                            """{"ok":true,"command":{"command_id":"cmd-off-1","action":"media","params":{"action":"status"}}}""",
                        )
                    } else {
                        if (n == 2) secondPollEntered.countDown()
                        // Hold any subsequent poll until aborted by screen-off
                        sock.soTimeout = 5_000
                        runCatching { sock.getInputStream().read() }
                        if (n == 2) secondPollAborted.countDown()
                    }
                }
                req.target.startsWith("/v3/remote/mobile-nodes/") && req.target.endsWith("/result") -> {
                    postedResultBody.set(req.body)
                    writeJsonResponse(sock, 200, """{"ok":true}""")
                    resultPosted.countDown()
                }
                else -> writeJsonResponse(sock, 404, """{"ok":false}""")
            }
        }

        val (tempDir, configStore) = newConfigStore("osmat-relay-inflight-cmd-", server.localPort)
        val worker = MobileNodeRelayWorker(
            nodeId = "phone-test-node",
            configStore = configStore,
            agentHubClient = AgentHubGatewayClient(configStore),
            json = json,
            isRemoteControlAllowed = { true },
            executeCommand = { action, _ ->
                commandStarted.countDown()
                allowCommandFinish.await(3, TimeUnit.SECONDS)
                buildJsonObject {
                    put("ok", true)
                    put("action", action)
                }
            },
        )
        try {
            worker.start()
            assertTrue("Claimed command should start on commandExecutor", commandStarted.await(3, TimeUnit.SECONDS))
            assertTrue("Next idle poll should reach server while command executes", secondPollEntered.await(3, TimeUnit.SECONDS))

            // Turn screen off while the claimed command is still executing.
            worker.setScreenInteractive(false)
            assertTrue("Idle poll must abort promptly on screen-off", secondPollAborted.await(1, TimeUnit.SECONDS))
            allowCommandFinish.countDown()

            assertTrue(
                "Already-claimed command must still finish and POST its result after screen-off",
                resultPosted.await(2, TimeUnit.SECONDS),
            )
            assertTrue("Expected command_id in posted result", postedResultBody.get().contains("cmd-off-1"))
            assertTrue("Expected ok:true in posted result", postedResultBody.get().contains("\"ok\":true"))

            val hbAfterOff = heartbeatCount.get()
            val pollAfterOff = pollCount.get()
            Thread.sleep(400)
            assertEquals("Expected 0 new heartbeats while screen remains off", hbAfterOff, heartbeatCount.get())
            assertEquals("Expected 0 new polls while screen remains off", pollAfterOff, pollCount.get())
        } finally {
            allowCommandFinish.countDown()
            worker.close()
            stopServer()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun rapidScreenTogglesDoNotLoseWakeupAndRefreshHeartbeat() {
        val firstPollEntered = CountDownLatch(1)
        val recoveredHeartbeat = CountDownLatch(1)
        val heartbeatCount = AtomicInteger(0)
        val togglesDone = AtomicBoolean(false)

        val (server, _, stopServer) = startMockServer { sock, req, stopLatch ->
            when {
                req.target.startsWith("/v3/remote/mobile-nodes/heartbeat") -> {
                    heartbeatCount.incrementAndGet()
                    writeJsonResponse(sock, 200, """{"ok":true}""")
                    if (togglesDone.get()) {
                        recoveredHeartbeat.countDown()
                    }
                }
                req.target.startsWith("/v3/remote/mobile-nodes/") && req.target.contains("/poll") -> {
                    firstPollEntered.countDown()
                    sock.soTimeout = 5_000
                    runCatching { sock.getInputStream().read() }
                    stopLatch.await(100, TimeUnit.MILLISECONDS)
                }
                else -> writeJsonResponse(sock, 401, """{"ok":false}""")
            }
        }

        val (tempDir, configStore) = newConfigStore("osmat-relay-toggles-", server.localPort)
        val loopback = LoopbackControlServer(
            context = null,
            requestedPort = 0,
            configStore = configStore,
            posixShell = EmbeddedPosixShell(workspaceRoot = tempDir),
        )
        try {
            loopback.crossDeviceBridge.updateConfig(buildJsonObject { put("allowRemoteDeviceControl", true) })
            loopback.startNativeKeepAliveStream()
            assertTrue("Initial poll should start", firstPollEntered.await(3, TimeUnit.SECONDS))

            loopback.notifyScreenInteractive(false)
            loopback.notifyScreenInteractive(true)
            loopback.notifyScreenInteractive(false)
            togglesDone.set(true)
            loopback.notifyScreenInteractive(true)

            assertTrue(
                "Rapid off/on toggles must not lose wakeup and must send a fresh heartbeat",
                recoveredHeartbeat.await(2, TimeUnit.SECONDS),
            )
            assertTrue("Expected at least 2 heartbeats across toggle recovery", heartbeatCount.get() >= 2)
        } finally {
            loopback.close()
            stopServer()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun screenOffThenOnNeverResumesOldAccountLongPollDuringOrAfterAccountSwitch() {
        val oldAccountPollEntered = CountDownLatch(1)
        val newAccountHeartbeatSeen = CountDownLatch(1)
        val newAccountPollSeen = CountDownLatch(1)
        val requestsAfterSuspend = CopyOnWriteArrayList<String>()
        val suspendActive = AtomicBoolean(false)

        val (server, _, stopServer) = startMockServer { sock, req, stopLatch ->
            val tag = "${req.authorization} ${req.target}"
            if (suspendActive.get()) {
                requestsAfterSuspend.add(tag)
            }
            when {
                req.target.startsWith("/v3/remote/mobile-nodes/heartbeat") -> {
                    writeJsonResponse(sock, 200, """{"ok":true}""")
                    if (req.authorization == "Bearer tok-new-account") {
                        newAccountHeartbeatSeen.countDown()
                    }
                }
                req.target.startsWith("/v3/remote/mobile-nodes/") && req.target.contains("/poll") -> {
                    if (req.authorization == "Bearer tok-old-account") {
                        oldAccountPollEntered.countDown()
                        sock.soTimeout = 5_000
                        runCatching { sock.getInputStream().read() }
                    } else {
                        if (req.authorization == "Bearer tok-new-account") {
                            newAccountPollSeen.countDown()
                        }
                        writeJsonResponse(sock, 200, """{"ok":true,"command":null}""")
                        stopLatch.await(2, TimeUnit.SECONDS)
                    }
                }
                else -> writeJsonResponse(sock, 401, """{"ok":false}""")
            }
        }

        val tempDir = Files.createTempDirectory("osmat-relay-acct-screen-").toFile()
        val secretKey = SecretKeySpec(ByteArray(32) { 0x52 }, "AES")
        val configStore = SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
        configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-old-account")
        val loopback = LoopbackControlServer(
            context = null,
            requestedPort = 0,
            configStore = configStore,
            posixShell = EmbeddedPosixShell(workspaceRoot = tempDir),
        )
        try {
            loopback.crossDeviceBridge.updateConfig(buildJsonObject { put("allowRemoteDeviceControl", true) })
            loopback.startNativeKeepAliveStream()
            assertTrue("Old account initial poll should start", oldAccountPollEntered.await(3, TimeUnit.SECONDS))

            // 1. Suspend for account switch, then toggle screen off -> on while still suspended:
            //    old account must stay completely silent (zero requests).
            loopback.crossDeviceBridge.suspendRelayForAccountChange()
            suspendActive.set(true)
            loopback.notifyScreenInteractive(false)
            loopback.notifyScreenInteractive(true)
            Thread.sleep(450)
            assertTrue(
                "Screen off/on while account-switch suspended must not send any old-account relay traffic, got $requestsAfterSuspend",
                requestsAfterSuspend.isEmpty(),
            )

            // 2. Turn screen off, swap credentials to new account and resume while still screen-off:
            //    must remain silent until screen turns on, then poll ONLY with the new account token.
            loopback.notifyScreenInteractive(false)
            configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-new-account")
            loopback.crossDeviceBridge.resumeRelayAfterAccountChange()
            Thread.sleep(450)
            assertTrue(
                "Resuming account switch while screen-off must stay paused, got $requestsAfterSuspend",
                requestsAfterSuspend.isEmpty(),
            )

            loopback.notifyScreenInteractive(true)
            assertTrue("Screen-on must send heartbeat for new account", newAccountHeartbeatSeen.await(2, TimeUnit.SECONDS))
            assertTrue("Screen-on must resume long-poll for new account", newAccountPollSeen.await(2, TimeUnit.SECONDS))
            assertTrue(
                "No post-suspend relay request may carry the old account token, got $requestsAfterSuspend",
                requestsAfterSuspend.none { it.startsWith("Bearer tok-old-account ") },
            )
        } finally {
            loopback.close()
            stopServer()
            tempDir.deleteRecursively()
        }
    }
}
