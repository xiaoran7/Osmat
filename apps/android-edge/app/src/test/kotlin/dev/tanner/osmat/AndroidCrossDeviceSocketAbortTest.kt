package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.spec.SecretKeySpec

class AndroidCrossDeviceSocketAbortTest {

    @Test
    fun abortableConnectionDisconnectsBlockedPcToolPromptlyAndNeverAbortsSharedCoalescedGet() {
        val hungReadHit = CountDownLatch(1)
        val firstSessionsHit = CountDownLatch(1)
        val secondSessionsHit = CountDownLatch(1)
        val releaseSharedGet = CountDownLatch(1)
        val sessionsRequestCount = AtomicInteger(0)
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val alive = AtomicBoolean(true)
        val serverThread = Thread {
            while (alive.get() && !server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                Thread {
                    sock.use { s ->
                        val ins = s.getInputStream()
                        val headerBuf = StringBuilder()
                        while (true) {
                            val b = ins.read()
                            if (b < 0) break
                            headerBuf.append(b.toChar())
                            if (headerBuf.length >= 4 && headerBuf.endsWith("\r\n\r\n")) break
                        }
                        val target = headerBuf.toString().lineSequence().firstOrNull().orEmpty().split(' ').getOrNull(1).orEmpty()
                        if (target.startsWith("/v3/remote/sessions/pc-1/hub-hung/replies")) {
                            hungReadHit.countDown()
                            // Hold socket open until caller disconnects
                            Thread.sleep(10_000)
                            return@use
                        }
                        if (target == "/v3/remote/sessions") {
                            val idx = sessionsRequestCount.incrementAndGet()
                            if (idx == 1) {
                                firstSessionsHit.countDown()
                                releaseSharedGet.await(5, TimeUnit.SECONDS)
                                val body = """{"runners":[{"runner_id":"pc-1","online":true}],"sessions":[]}"""
                                val bytes = body.toByteArray(StandardCharsets.UTF_8)
                                val hdr = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
                                s.getOutputStream().write(hdr.toByteArray(StandardCharsets.UTF_8))
                                s.getOutputStream().write(bytes)
                                s.getOutputStream().flush()
                            } else {
                                secondSessionsHit.countDown()
                                // Second request (from abortable pc_list_devices) hangs until disconnected
                                Thread.sleep(10_000)
                            }
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        val tempDir = Files.createTempDirectory("osmat-android-socket-abort-").toFile()
        val pool = Executors.newFixedThreadPool(3)
        try {
            val secretKey = SecretKeySpec(ByteArray(32) { 0x41 }, "AES")
            val configStore = SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
            configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-abort")
            val gatewayClient = AgentHubGatewayClient(configStore = configStore)
            val bridge = AndroidCrossDeviceBridge(
                context = null,
                configStore = configStore,
                agentHubClient = gatewayClient,
                posixShell = EmbeddedPosixShell(workspaceRoot = tempDir),
                shizukuExecutor = null,
                nowPlayingController = null,
            )

            // 1. Blocked pc_control(read_session) disconnects promptly via onAbortableConnection and clears hook in finally
            val cancelled = AtomicBoolean(false)
            val hookRegistered = CountDownLatch(1)
            val hookCleared = CountDownLatch(1)
            val activeHook = AtomicReference<(() -> Unit)?>(null)
            val startMs = System.currentTimeMillis()
            val readFuture = pool.submit<Pair<Boolean, String>?> {
                bridge.executePcTool(
                    name = "pc_control",
                    args = buildJsonObject {
                        put("runnerId", "pc-1")
                        put("action", "read_session")
                        put("hubSessionId", "hub-hung")
                        put("after", 0)
                    },
                    isCancelled = { cancelled.get() },
                    onAbortableConnection = { hook ->
                        activeHook.set(hook)
                        if (hook != null) hookRegistered.countDown() else hookCleared.countDown()
                    },
                )
            }
            assertTrue("Expected abort hook to be registered", hookRegistered.await(3, TimeUnit.SECONDS))
            assertTrue("Expected hung read_session request to reach server", hungReadHit.await(3, TimeUnit.SECONDS))
            cancelled.set(true)
            activeHook.get()?.invoke()

            val (readOk, readBody) = readFuture.get(3, TimeUnit.SECONDS)!!
            val elapsedMs = System.currentTimeMillis() - startMs
            assertFalse(readOk)
            assertTrue("Expected CLIENT_ABORTED, got: $readBody", readBody.contains("CLIENT_ABORTED"))
            assertTrue("Expected prompt abort (< 2500ms), took ${elapsedMs}ms", elapsedMs < 2_500)
            assertTrue("Expected abort hook cleared with null in finally", hookCleared.await(2, TimeUnit.SECONDS))
            assertNull(activeHook.get())

            // 2. Concurrent coalesced GET is isolated from abortable pc_list_devices (coalescing disabled when onAbortableConnection != null)
            val sharedFuture = pool.submit<AgentHubGatewayClient.GatewayCallResult> {
                gatewayClient.proxyJson("GET", "/v3/remote/sessions", null)
            }
            assertTrue("Expected shared GET to reach server", firstSessionsHit.await(3, TimeUnit.SECONDS))

            val listCancelled = AtomicBoolean(false)
            val listHookRegistered = CountDownLatch(1)
            val listHook = AtomicReference<(() -> Unit)?>(null)
            val listFuture = pool.submit<Pair<Boolean, String>?> {
                bridge.executePcTool(
                    name = "pc_list_devices",
                    args = buildJsonObject {},
                    isCancelled = { listCancelled.get() },
                    onAbortableConnection = { hook ->
                        listHook.set(hook)
                        if (hook != null) listHookRegistered.countDown()
                    },
                )
            }
            assertTrue("Expected pc_list_devices abort hook", listHookRegistered.await(3, TimeUnit.SECONDS))
            assertTrue("Expected abortable pc_list_devices request to reach server", secondSessionsHit.await(3, TimeUnit.SECONDS))
            listCancelled.set(true)
            listHook.get()?.invoke()

            val (listOk, listBody) = listFuture.get(3, TimeUnit.SECONDS)!!
            assertFalse(listOk)
            assertTrue("Expected CLIENT_ABORTED for pc_list_devices, got: $listBody", listBody.contains("CLIENT_ABORTED"))

            // Release the shared coalesced GET — it must NOT have been disconnected by the aborted pc_list_devices call
            releaseSharedGet.countDown()
            val sharedRes = sharedFuture.get(3, TimeUnit.SECONDS)
            assertTrue("Shared coalesced GET must succeed undisturbed", sharedRes.ok)
            assertEquals(200, sharedRes.status)
            assertEquals("Expected 2 separate upstream requests (no coalescing with abortable caller)", 2, sessionsRequestCount.get())
        } finally {
            alive.set(false)
            releaseSharedGet.countDown()
            runCatching { server.close() }
            serverThread.join(1_000)
            pool.shutdownNow()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun notifyNetworkChangedPropagatesToRelayWorkerAndAbortsWedgedLongPollUnderOneSecond() {
        val firstPollEntered = CountDownLatch(1)
        val secondPollEntered = CountDownLatch(1)
        val pollCount = AtomicInteger(0)
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val alive = AtomicBoolean(true)
        val serverThread = Thread {
            while (alive.get() && !server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                Thread {
                    sock.use { s ->
                        val ins = s.getInputStream()
                        val headerBuf = StringBuilder()
                        while (true) {
                            val b = ins.read()
                            if (b < 0) break
                            headerBuf.append(b.toChar())
                            if (headerBuf.length >= 4 && headerBuf.endsWith("\r\n\r\n")) break
                        }
                        val firstLine = headerBuf.toString().lineSequence().firstOrNull().orEmpty()
                        val target = firstLine.split(' ').getOrNull(1).orEmpty()
                        val out = s.getOutputStream()
                        if (target.startsWith("/v3/remote/mobile-nodes/heartbeat")) {
                            val body = """{"ok":true}""".toByteArray(StandardCharsets.UTF_8)
                            out.write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n".toByteArray(StandardCharsets.UTF_8))
                            out.write(body)
                            out.flush()
                            return@use
                        }
                        if (target.startsWith("/v3/remote/mobile-nodes/") && target.contains("/poll")) {
                            val n = pollCount.incrementAndGet()
                            if (n == 1) {
                                firstPollEntered.countDown()
                                // Simulate wedged 35-second long-poll on stale Wi-Fi socket
                                Thread.sleep(15_000)
                            } else {
                                secondPollEntered.countDown()
                                val body = """{"ok":true,"command":null}""".toByteArray(StandardCharsets.UTF_8)
                                out.write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n".toByteArray(StandardCharsets.UTF_8))
                                out.write(body)
                                out.flush()
                            }
                            return@use
                        }
                        // Reject keepalive stream cleanly so test focuses on relay worker
                        out.write("HTTP/1.1 401 Unauthorized\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}".toByteArray(StandardCharsets.UTF_8))
                        out.flush()
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        val tempDir = Files.createTempDirectory("osmat-relay-handover-").toFile()
        val secretKey = SecretKeySpec(ByteArray(32) { 0x45 }, "AES")
        val configStore = SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
        configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-handover")
        val loopback = LoopbackControlServer(
            context = null,
            requestedPort = 0,
            configStore = configStore,
            posixShell = EmbeddedPosixShell(workspaceRoot = tempDir),
        )
        try {
            loopback.crossDeviceBridge.updateConfig(buildJsonObject { put("allowRemoteDeviceControl", true) })
            loopback.startNativeKeepAliveStream()

            assertTrue("Expected first wedged long-poll to reach server", firstPollEntered.await(3, TimeUnit.SECONDS))
            val handoverStartMs = System.currentTimeMillis()
            loopback.notifyNetworkChanged()

            assertTrue("Expected relay to abort wedged poll and reconnect promptly", secondPollEntered.await(1, TimeUnit.SECONDS))
            val handoverElapsedMs = System.currentTimeMillis() - handoverStartMs
            assertTrue("Handover abort + reconnect must complete in < 1000ms, took ${handoverElapsedMs}ms", handoverElapsedMs < 1_000L)
        } finally {
            loopback.close()
            alive.set(false)
            runCatching { server.close() }
            serverThread.join(1_000)
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun relayWorkerHonorsRetryAfterOn429Responses() {
        val secondPollEntered = CountDownLatch(1)
        val pollTimesMs = java.util.Collections.synchronizedList(mutableListOf<Long>())
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val alive = AtomicBoolean(true)
        val serverThread = Thread {
            while (alive.get() && !server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                Thread {
                    sock.use { s ->
                        val ins = s.getInputStream()
                        val headerBuf = StringBuilder()
                        while (true) {
                            val b = ins.read()
                            if (b < 0) break
                            headerBuf.append(b.toChar())
                            if (headerBuf.length >= 4 && headerBuf.endsWith("\r\n\r\n")) break
                        }
                        val target = headerBuf.toString().lineSequence().firstOrNull().orEmpty().split(' ').getOrNull(1).orEmpty()
                        val out = s.getOutputStream()
                        if (target.startsWith("/v3/remote/mobile-nodes/heartbeat")) {
                            val body = """{"ok":true}""".toByteArray(StandardCharsets.UTF_8)
                            out.write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n".toByteArray(StandardCharsets.UTF_8))
                            out.write(body)
                            out.flush()
                            return@use
                        }
                        if (target.startsWith("/v3/remote/mobile-nodes/") && target.contains("/poll")) {
                            pollTimesMs.add(System.currentTimeMillis())
                            if (pollTimesMs.size == 1) {
                                val body = """{"ok":false,"error":"rate_limited"}""".toByteArray(StandardCharsets.UTF_8)
                                out.write("HTTP/1.1 429 Too Many Requests\r\nRetry-After: 0.6\r\nContent-Type: application/json\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n".toByteArray(StandardCharsets.UTF_8))
                                out.write(body)
                                out.flush()
                            } else {
                                secondPollEntered.countDown()
                                val body = """{"ok":true,"command":null}""".toByteArray(StandardCharsets.UTF_8)
                                out.write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n".toByteArray(StandardCharsets.UTF_8))
                                out.write(body)
                                out.flush()
                            }
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        val tempDir = Files.createTempDirectory("osmat-relay-429-").toFile()
        val secretKey = SecretKeySpec(ByteArray(32) { 0x46 }, "AES")
        val configStore = SecureConfigStore(secretKey = secretKey, storageDir = tempDir)
        configStore.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-429")
        val gatewayClient = AgentHubGatewayClient(configStore = configStore)
        val bridge = AndroidCrossDeviceBridge(
            context = null,
            configStore = configStore,
            agentHubClient = gatewayClient,
            posixShell = EmbeddedPosixShell(workspaceRoot = tempDir),
            shizukuExecutor = null,
            nowPlayingController = null,
        )
        try {
            bridge.updateConfig(buildJsonObject { put("allowRemoteDeviceControl", true) })
            bridge.startMobileNodeRelay()
            assertTrue("Expected second poll after 0.6s Retry-After (faster than 4s default backoff)", secondPollEntered.await(2_500, TimeUnit.MILLISECONDS))
            val gapMs = pollTimesMs[1] - pollTimesMs[0]
            assertTrue("Expected Retry-After delay ~600ms (450..2000ms), got ${gapMs}ms", gapMs in 450L..2_000L)
        } finally {
            bridge.close()
            alive.set(false)
            runCatching { server.close() }
            serverThread.join(1_000)
            tempDir.deleteRecursively()
        }
    }
}
