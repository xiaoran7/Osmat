package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.NativeAgentHubKeepAliveStream
import dev.tanner.osmat.agenthub.NativeAgentHubScreenBackoffPolicy
import dev.tanner.osmat.agenthub.NativeAgentHubStreamPolicy
import dev.tanner.osmat.agenthub.NetworkCapabilitySnapshot
import dev.tanner.osmat.agenthub.Non2xxLoopAction
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URI
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import javax.crypto.spec.SecretKeySpec

/**
 * Dual local mock endpoint JVM regression suite verifying:
 * 1. Slow first byte, mid-stream drop, socket timeout, and connection refused recovery.
 * 2. Strict HTTP 401/403 non-bypass semantics on SSE and JSON endpoints.
 * 3. Captive-portal 3xx pause + `NET_CAPABILITY_VALIDATED` / `CAPTIVE_PORTAL` recovery.
 * 4. HTTP 429 bounded `Retry-After` without poisoning a newer generation.
 * 5. Account switch generation fencing for SSE (401/403/3xx/400/HTML) and late FCM register.
 * 6. Handover & `POST /v1/config` switch GET socket abort + coalesced waiter unblock with
 *    untouched in-flight `POST` writes (`duplicateWriteCount = 0`).
 *
 * Author: Tanner
 */
class AgentHubTransportFencingAndRecoveryTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun newStore(prefix: String): Pair<File, SecureConfigStore> {
        val dir = Files.createTempDirectory(prefix).toFile()
        val key = SecretKeySpec(ByteArray(32) { 0x51 }, "AES")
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

    private fun readHttpRequest(sock: Socket): Pair<String, Map<String, String>> {
        val reader = sock.getInputStream().bufferedReader(StandardCharsets.UTF_8)
        val reqLine = reader.readLine().orEmpty()
        val headers = LinkedHashMap<String, String>()
        var contentLen = 0
        while (true) {
            val line = reader.readLine() ?: break
            if (line.isEmpty()) break
            val idx = line.indexOf(':')
            if (idx > 0) {
                val k = line.substring(0, idx).trim().lowercase()
                val v = line.substring(idx + 1).trim()
                headers[k] = v
                if (k == "content-length") contentLen = v.toIntOrNull() ?: 0
            }
        }
        if (contentLen > 0) {
            val buf = CharArray(contentLen)
            var read = 0
            while (read < contentLen) {
                val n = reader.read(buf, read, contentLen - read)
                if (n <= 0) break
                read += n
            }
        }
        return reqLine to headers
    }

    private fun writeSse200(out: OutputStream, epoch: String, body: String) {
        val hdr = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\n" +
            "X-AgentHub-Replay-Epoch: $epoch\r\nCache-Control: no-cache\r\n\r\n"
        out.write(hdr.toByteArray(StandardCharsets.UTF_8))
        out.write(body.toByteArray(StandardCharsets.UTF_8))
        out.flush()
    }

    private fun writeJsonResponse(out: OutputStream, status: String, body: String, extraHeaders: String = "") {
        val bytes = body.toByteArray(StandardCharsets.UTF_8)
        val hdr = "HTTP/1.1 $status\r\nContent-Type: application/json; charset=utf-8\r\n" +
            extraHeaders + "Content-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
        out.write(hdr.toByteArray(StandardCharsets.UTF_8))
        out.write(bytes)
        out.flush()
    }

    private fun startMockServer(handler: (Socket, Int, CountDownLatch) -> Unit): Triple<ServerSocket, CountDownLatch, Thread> {
        val stop = CountDownLatch(1)
        val counter = AtomicInteger(0)
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val t = Thread {
            while (!server.isClosed && stop.count > 0) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                val idx = counter.incrementAndGet()
                Thread { sock.use { handler(it, idx, stop) } }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }
        return Triple(server, stop, t)
    }

    @Test
    fun handlesSlowFirstByteMidStreamDropSocketTimeoutAndConnectionRefused() {
        val (dir, store) = newStore("osmat-sse-net-matrix-")
        val sseAttempts = AtomicInteger(0)
        val (server, stop, acceptThread) = startMockServer { sock, _, stopLatch ->
            val (reqLine, _) = readHttpRequest(sock)
            val out = sock.getOutputStream()
            when {
                reqLine.startsWith("GET /v3/remote/stream") -> {
                    val n = sseAttempts.incrementAndGet()
                    if (n == 1) {
                        // Slow first byte, then mid-stream drop after first frame
                        Thread.sleep(220)
                        writeSse200(out, "ep-1", "id: 1\nevent: delta\ndata: {\"step\":1}\n\n")
                        Thread.sleep(60)
                    } else {
                        writeSse200(out, "ep-1", "id: 2\nevent: delta\ndata: {\"step\":2}\n\n")
                        stopLatch.await(5, TimeUnit.SECONDS)
                    }
                }
                reqLine.startsWith("GET /v3/remote/slow-timeout") -> {
                    stopLatch.await(5, TimeUnit.SECONDS)
                }
                else -> writeJsonResponse(out, "200 OK", """{"ok":true}""")
            }
        }
        val fastPolicy = NativeAgentHubScreenBackoffPolicy(initialBackoffMs = 60L, interactiveMaxBackoffMs = 200L)
        val client = AgentHubGatewayClient(store, json)
        val keepAlive = NativeAgentHubKeepAliveStream(store, client, backoffPolicy = fastPolicy)
        try {
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-net")
            keepAlive.start()

            // Slow first byte + mid-stream drop -> recovers to frame id=2
            assertTrue(
                "SSE should recover after slow first byte and mid-stream drop",
                waitUntil(5_000L) { keepAlive.telemetry().upstreamConnected && keepAlive.telemetry().lastEventId == "2" },
            )
            assertTrue("Expected at least 2 SSE attempts, got ${sseAttempts.get()}", sseAttempts.get() >= 2)

            // Socket timeout on proxyJson
            val timeoutRes = client.proxyJson("GET", "/v3/remote/slow-timeout", null, readTimeoutMs = 1_000)
            assertFalse(timeoutRes.ok)
            assertEquals(502, timeoutRes.status)
            assertTrue("Expected UPSTREAM_TIMEOUT, got ${timeoutRes.bodyJson}", timeoutRes.bodyJson.contains("UPSTREAM_TIMEOUT"))

            // Connection refused on closed ephemeral port
            val closedPort = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { it.localPort }
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:$closedPort", token = "tok-net")
            val refusedRes = client.proxyJson("GET", "/v3/remote/sessions", null, readTimeoutMs = 1_000)
            assertFalse(refusedRes.ok)
            assertEquals(502, refusedRes.status)
            assertTrue("Expected AGENTHUB_UNREACHABLE, got ${refusedRes.bodyJson}", refusedRes.bodyJson.contains("AGENTHUB_UNREACHABLE"))
        } finally {
            keepAlive.close()
            stop.countDown()
            runCatching { server.close() }
            acceptThread.join(1_000)
            dir.deleteRecursively()
        }
    }

    @Test
    fun enforcesStrict401And403AuthFailureSemanticsWithoutBypassOrReroute() {
        val (dir, store) = newStore("osmat-auth-strict-")
        val seenAuthHeaders = CopyOnWriteArrayList<String>()
        val statusToServe = AtomicInteger(401)
        val (server, stop, acceptThread) = startMockServer { sock, _, _ ->
            val (_, headers) = readHttpRequest(sock)
            seenAuthHeaders.add(headers["authorization"].orEmpty())
            val code = statusToServe.get()
            writeJsonResponse(sock.getOutputStream(), "$code Auth Denied", """{"ok":false,"error":"unauthorized"}""")
        }
        val client = AgentHubGatewayClient(store, json)
        val keepAlive = NativeAgentHubKeepAliveStream(store, client)
        try {
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-strict")
            for (code in listOf(401, 403)) {
                statusToServe.set(code)
                seenAuthHeaders.clear()
                val jsonRes = client.proxyJson("GET", "/v3/remote/sessions", null)
                assertFalse(jsonRes.ok)
                assertEquals("HTTP $code must never be rewritten or bypassed", code, jsonRes.status)
                assertEquals("HTTP $code must never retry with fallback credentials", 1, seenAuthHeaders.size)
                assertEquals("Bearer tok-strict", seenAuthHeaders.first())
            }

            // SSE 403 pauses auth and never auto-resumes on network handover
            statusToServe.set(403)
            seenAuthHeaders.clear()
            keepAlive.start()
            assertTrue(waitUntil { keepAlive.telemetry().authPaused && seenAuthHeaders.size == 1 })
            keepAlive.setNetworkAvailable(available = true, forceRefresh = true)
            Thread.sleep(200)
            assertTrue("403 authPaused must remain true across handover", keepAlive.telemetry().authPaused)
            assertEquals("403 SSE must not retry without explicit credential refresh", 1, seenAuthHeaders.size)
        } finally {
            keepAlive.close()
            stop.countDown()
            runCatching { server.close() }
            acceptThread.join(1_000)
            dir.deleteRecursively()
        }
    }

    @Test
    fun capabilityTransitionHelperAndCaptivePortal3xxRecoveryViaValidatedFlip() {
        // Pure transition matrix
        val initPortal = NativeAgentHubStreamPolicy.evaluateNetworkCapabilityTransition(null, validated = false, captivePortal = true)
        assertFalse("Initial baseline must not trigger spurious recovery", initPortal.shouldTriggerRecovery)

        val stillPortal = NativeAgentHubStreamPolicy.evaluateNetworkCapabilityTransition(initPortal.nextState, validated = false, captivePortal = true)
        assertFalse("Noisy unchanged captive-portal update must be ignored", stillPortal.shouldTriggerRecovery)

        val portalCleared = NativeAgentHubStreamPolicy.evaluateNetworkCapabilityTransition(stillPortal.nextState, validated = false, captivePortal = false)
        assertTrue("CAPTIVE_PORTAL true->false must trigger recovery", portalCleared.shouldTriggerRecovery)

        val validatedTrue = NativeAgentHubStreamPolicy.evaluateNetworkCapabilityTransition(portalCleared.nextState, validated = true, captivePortal = false)
        assertTrue("VALIDATED false->true must trigger recovery", validatedTrue.shouldTriggerRecovery)

        val noisySignal = NativeAgentHubStreamPolicy.evaluateNetworkCapabilityTransition(validatedTrue.nextState, validated = true, captivePortal = false)
        assertFalse("Noisy signal-strength update while validated must be ignored", noisySignal.shouldTriggerRecovery)

        val vpnDip = NativeAgentHubStreamPolicy.evaluateNetworkCapabilityTransition(noisySignal.nextState, validated = false, captivePortal = false)
        assertFalse("VALIDATED true->false dip must not trigger recovery", vpnDip.shouldTriggerRecovery)

        val vpnRestored = NativeAgentHubStreamPolicy.evaluateNetworkCapabilityTransition(vpnDip.nextState, validated = true, captivePortal = false)
        assertTrue("VALIDATED false->true after VPN toggle must trigger recovery", vpnRestored.shouldTriggerRecovery)

        // End-to-end 302 captive portal -> capability validated flip -> SSE resumes < 2s
        val (dir, store) = newStore("osmat-cap-recovery-")
        val attempts = AtomicInteger(0)
        val (server, stop, acceptThread) = startMockServer { sock, _, stopLatch ->
            readHttpRequest(sock)
            val idx = attempts.incrementAndGet()
            val out = sock.getOutputStream()
            if (idx == 1) {
                out.write("HTTP/1.1 302 Found\r\nLocation: http://portal.local/login\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray(StandardCharsets.UTF_8))
                out.flush()
            } else {
                writeSse200(out, "ep-portal-ok", "id: 42\nevent: delta\ndata: {\"recovered\":true}\n\n")
                stopLatch.await(5, TimeUnit.SECONDS)
            }
        }
        val loopback = LoopbackControlServer(requestedPort = 0, configStore = store)
        try {
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-portal")
            loopback.nativeAgentHubStream.start()
            assertTrue(waitUntil { attempts.get() == 1 && loopback.nativeAgentHubStream.telemetry().authPaused })

            // Simulate noisy capability update (still unvalidated captive portal)
            var capState: NetworkCapabilitySnapshot? = NetworkCapabilitySnapshot(validated = false, captivePortal = true)
            val noisy = NativeAgentHubStreamPolicy.evaluateNetworkCapabilityTransition(capState, validated = false, captivePortal = true)
            capState = noisy.nextState
            if (noisy.shouldTriggerRecovery) loopback.notifyNetworkAvailability(available = true, networkChanged = true)
            Thread.sleep(150)
            assertEquals("Noisy capability update must not wake redirectPaused stream", 1, attempts.get())

            // Simulate captive portal sign-in completing: NET_CAPABILITY_VALIDATED false -> true
            val startMs = System.currentTimeMillis()
            val recovered = NativeAgentHubStreamPolicy.evaluateNetworkCapabilityTransition(capState, validated = true, captivePortal = false)
            assertTrue(recovered.shouldTriggerRecovery)
            loopback.notifyNetworkAvailability(available = true, networkChanged = true)

            assertTrue(
                "SSE must resume immediately after VALIDATED false->true",
                waitUntil(2_000L) {
                    loopback.nativeAgentHubStream.telemetry().upstreamConnected &&
                        loopback.nativeAgentHubStream.telemetry().lastEventId == "42"
                },
            )
            val elapsedMs = System.currentTimeMillis() - startMs
            assertTrue("Captive-portal recovery expected < 2000ms, took ${elapsedMs}ms", elapsedMs < 2_000L)
            assertFalse(loopback.nativeAgentHubStream.telemetry().authPaused)
        } finally {
            loopback.close()
            stop.countDown()
            runCatching { server.close() }
            acceptThread.join(1_000)
            dir.deleteRecursively()
        }
    }

    @Test
    fun fencesStaleAccountNon2xxAndHtmlAnd429RetryAfterFromPoisoningAccountB() {
        // 1. Direct policy verification: stale generation discards all non-2xx & invalid-SSE directives
        val gen = AtomicLong(2L)
        val mutated = AtomicBoolean(false)
        for (code in listOf(401, 403, 302, 400, 429, 503, 404)) {
            val res = NativeAgentHubStreamPolicy.applyFencedNon2xxDirective(
                code = code,
                retryAfterHeader = "30",
                maxRetryAfterMs = 60_000L,
                hadCursorOrEpoch = true,
                isCurrentGeneration = { gen.get() == 1L },
                withStateLock = { it() },
                onPauseAuth = { mutated.set(true) },
                onPauseRedirect = { mutated.set(true) },
                onClearRingAndCursors = { mutated.set(true) },
                onBumpGenerationLocked = { mutated.set(true) },
                onDisconnectClients = { mutated.set(true) },
                onSignalConnectWaiters = { mutated.set(true) },
            )
            assertEquals("Stale HTTP $code must be discarded", Non2xxLoopAction.STALE_DISCARDED, res.action)
        }
        val htmlApplied = NativeAgentHubStreamPolicy.applyFencedInvalidSse(
            isCurrentGeneration = { gen.get() == 1L },
            withStateLock = { it() },
            onBumpGenerationLocked = { mutated.set(true) },
            onDisconnectClients = { mutated.set(true) },
            onSignalConnectWaiters = { mutated.set(true) },
        )
        assertFalse("Stale HTML response must be discarded", htmlApplied)
        assertFalse("Stale responses must never mutate pause flags, cursors, or subscribers", mutated.get())

        // 2. Live dual-endpoint race: Account A gets delayed 401/429/302/HTML while Account B switches in
        for (staleCase in listOf("401", "302", "429", "html")) {
            val (dir, store) = newStore("osmat-stale-$staleCase-")
            val acctARequestEntered = CountDownLatch(1)
            val releaseAcctAResponse = CountDownLatch(1)
            val (server, stop, acceptThread) = startMockServer { sock, _, stopLatch ->
                val (_, headers) = readHttpRequest(sock)
                val auth = headers["authorization"].orEmpty()
                val out = sock.getOutputStream()
                if (auth == "Bearer tok-a") {
                    acctARequestEntered.countDown()
                    releaseAcctAResponse.await(5, TimeUnit.SECONDS)
                    runCatching {
                        when (staleCase) {
                            "401" -> writeJsonResponse(out, "401 Unauthorized", """{"ok":false}""")
                            "302" -> {
                                out.write("HTTP/1.1 302 Found\r\nLocation: http://portal/a\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray(StandardCharsets.UTF_8))
                                out.flush()
                            }
                            "429" -> writeJsonResponse(out, "429 Too Many Requests", """{"ok":false}""", "Retry-After: 30\r\n")
                            else -> {
                                val html = "<html><body>Portal</body></html>".toByteArray(StandardCharsets.UTF_8)
                                out.write(("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: ${html.size}\r\nConnection: close\r\n\r\n").toByteArray(StandardCharsets.UTF_8))
                                out.write(html)
                                out.flush()
                            }
                        }
                    }
                } else {
                    writeSse200(out, "ep-b-$staleCase", "id: 77\nevent: delta\ndata: {\"acct\":\"B\"}\n\n")
                    stopLatch.await(5, TimeUnit.SECONDS)
                }
            }
            val fastPolicy = NativeAgentHubScreenBackoffPolicy(initialBackoffMs = 50L, interactiveMaxBackoffMs = 200L)
            val keepAlive = NativeAgentHubKeepAliveStream(store, AgentHubGatewayClient(store, json), backoffPolicy = fastPolicy)
            try {
                store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-a")
                keepAlive.start()
                assertTrue("Account A request must enter server ($staleCase)", acctARequestEntered.await(3, TimeUnit.SECONDS))

                // Switch to Account B while Account A response is about to arrive
                store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-b")
                val switchStartMs = System.currentTimeMillis()
                keepAlive.refreshConnection(clearBuffer = true)
                releaseAcctAResponse.countDown()

                assertTrue(
                    "Account B must connect cleanly despite stale Account A $staleCase",
                    waitUntil(3_000L) {
                        keepAlive.telemetry().upstreamConnected && keepAlive.telemetry().lastEventId == "77"
                    },
                )
                assertFalse("Account B must not inherit authPaused/redirectPaused ($staleCase)", keepAlive.telemetry().authPaused)
                if (staleCase == "429") {
                    assertTrue(
                        "Account B must not wait on Account A's 30s Retry-After",
                        System.currentTimeMillis() - switchStartMs < 3_000L,
                    )
                }
            } finally {
                releaseAcctAResponse.countDown()
                keepAlive.close()
                stop.countDown()
                runCatching { server.close() }
                acceptThread.join(1_000)
                dir.deleteRecursively()
            }
        }
    }

    @Test
    fun fencesLateAccountAFcmRegisterCallbackAcrossAccountSwitch() {
        val (dir, store) = newStore("osmat-fcm-fence-")
        val acctAEntered = CountDownLatch(1)
        val releaseAcctA = CountDownLatch(1)
        val fcmStates = CopyOnWriteArrayList<Boolean>()
        val (server, stop, acceptThread) = startMockServer { sock, _, _ ->
            val (reqLine, headers) = readHttpRequest(sock)
            val auth = headers["authorization"].orEmpty()
            val out = sock.getOutputStream()
            when {
                reqLine.startsWith("POST /v3/remote/push/fcm/register") && auth == "Bearer tok-a" -> {
                    acctAEntered.countDown()
                    releaseAcctA.await(5, TimeUnit.SECONDS)
                    writeJsonResponse(out, "200 OK", """{"ok":true}""")
                }
                reqLine.startsWith("POST /v3/remote/push/fcm/register") && auth == "Bearer tok-b" -> {
                    writeJsonResponse(out, "200 OK", """{"ok":true}""")
                }
                reqLine.startsWith("POST /v1/auth/login") -> {
                    writeJsonResponse(out, "200 OK", """{"ok":true,"token":"tok-b"}""")
                }
                else -> writeJsonResponse(out, "200 OK", """{"ok":true}""")
            }
        }
        val pool = Executors.newSingleThreadExecutor()
        try {
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-a")
            val client = AgentHubGatewayClient(store, json, onFcmSyncStateChanged = { fcmStates.add(it) })

            val lateFcmFuture = pool.submit<AgentHubGatewayClient.GatewayCallResult> {
                client.proxyJson("POST", "/v3/remote/push/fcm/register", """{"token":"fcm-a"}""")
            }
            assertTrue(acctAEntered.await(3, TimeUnit.SECONDS))

            // Account B logs in -> bumps accountGeneration
            val loginRes = client.login(email = "b@example.com", password = "secret")
            assertTrue(loginRes.ok)

            // Release Account A's late HTTP 200 FCM register response
            releaseAcctA.countDown()
            val lateRes = lateFcmFuture.get(3, TimeUnit.SECONDS)
            assertFalse("Stale Account A FCM register response must be fenced on account switch", lateRes.ok)
            assertEquals(499, lateRes.status)
            assertTrue(lateRes.bodyJson.contains("CLIENT_ABORTED"))
            assertTrue("Late Account A FCM register must not invoke onFcmSyncStateChanged, got $fcmStates", fcmStates.isEmpty())

            // Account B's own FCM register still invokes callback cleanly
            val acctBFcm = client.proxyJson("POST", "/v3/remote/push/fcm/register", """{"token":"fcm-b"}""")
            assertTrue(acctBFcm.ok)
            assertEquals(listOf(true), fcmStates.toList())
        } finally {
            releaseAcctA.countDown()
            pool.shutdownNow()
            stop.countDown()
            runCatching { server.close() }
            acceptThread.join(1_000)
            dir.deleteRecursively()
        }
    }

    @Test
    fun abortsWedgedGetsAndUnblocksCoalescedWaitersOnHandoverAndConfigSwitchWhilePreservingPostWrites() {
        val (dir, store) = newStore("osmat-get-abort-post-safe-")
        val getEntered = CountDownLatch(1)
        val postEntered = CountDownLatch(1)
        val releasePost = CountDownLatch(1)
        val postHits = AtomicInteger(0)
        val (server, stop, acceptThread) = startMockServer { sock, _, stopLatch ->
            val (reqLine, _) = readHttpRequest(sock)
            val out = sock.getOutputStream()
            when {
                reqLine.startsWith("GET /v3/remote/sessions") -> {
                    getEntered.countDown()
                    stopLatch.await(10, TimeUnit.SECONDS)
                }
                reqLine.startsWith("POST /v3/remote/sessions/s1/commands") -> {
                    postHits.incrementAndGet()
                    postEntered.countDown()
                    releasePost.await(5, TimeUnit.SECONDS)
                    writeJsonResponse(out, "200 OK", """{"ok":true,"commandId":"cmd-1"}""")
                }
                else -> writeJsonResponse(out, "200 OK", """{"ok":true}""")
            }
        }
        val loopback = LoopbackControlServer(requestedPort = 0, configStore = store)
        val pool = Executors.newFixedThreadPool(4)
        try {
            val loopbackPort = loopback.start()
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-handover")

            // 1. Handover: 2 coalesced GETs + 1 in-flight POST write
            val get1 = pool.submit<AgentHubGatewayClient.GatewayCallResult> {
                loopback.agentHubClient.proxyJson("GET", "/v3/remote/sessions", null)
            }
            assertTrue("Leader GET should reach server", getEntered.await(3, TimeUnit.SECONDS))
            val get2 = pool.submit<AgentHubGatewayClient.GatewayCallResult> {
                loopback.agentHubClient.proxyJson("GET", "/v3/remote/sessions", null)
            }
            val post1 = pool.submit<AgentHubGatewayClient.GatewayCallResult> {
                loopback.agentHubClient.proxyJson("POST", "/v3/remote/sessions/s1/commands", """{"text":"hi"}""")
            }
            assertTrue("POST write should reach server", postEntered.await(3, TimeUnit.SECONDS))
            Thread.sleep(60) // let get2 attach to inFlightGets

            val handoverStartMs = System.currentTimeMillis()
            loopback.notifyNetworkAvailability(available = true, networkChanged = true)

            val res1 = get1.get(1_500, TimeUnit.MILLISECONDS)
            val res2 = get2.get(1_500, TimeUnit.MILLISECONDS)
            val handoverElapsedMs = System.currentTimeMillis() - handoverStartMs

            assertEquals(499, res1.status)
            assertTrue(res1.bodyJson.contains("CLIENT_ABORTED"))
            assertEquals(499, res2.status)
            assertTrue(res2.bodyJson.contains("CLIENT_ABORTED"))
            assertTrue("Wedged GETs must unblock < 500ms, took ${handoverElapsedMs}ms", handoverElapsedMs < 500L)

            // POST must still be in-flight and finish once released with duplicateWriteCount = 0
            assertFalse("In-flight POST must not be aborted by handover", post1.isDone)
            releasePost.countDown()
            val postRes = post1.get(3, TimeUnit.SECONDS)
            assertTrue("In-flight POST must succeed cleanly", postRes.ok)
            assertEquals(200, postRes.status)
            assertEquals("duplicateWriteCount must be 0", 1, postHits.get())

            // 2. POST /v1/config switch also aborts wedged GET immediately
            val configGet = pool.submit<AgentHubGatewayClient.GatewayCallResult> {
                loopback.agentHubClient.proxyJson("GET", "/v3/remote/sessions", null)
            }
            Thread.sleep(100)
            val cfgStartMs = System.currentTimeMillis()
            val cfgConn = (URI("http://127.0.0.1:$loopbackPort/v1/config").toURL().openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                doOutput = true
                setRequestProperty("Content-Type", "application/json")
            }
            cfgConn.outputStream.use {
                it.write("""{"agentHubBaseUrl":"http://127.0.0.1:${server.localPort}","agentHubToken":"tok-next"}""".toByteArray(StandardCharsets.UTF_8))
            }
            assertEquals(200, cfgConn.responseCode)
            cfgConn.disconnect()

            val cfgGetRes = configGet.get(1_500, TimeUnit.MILLISECONDS)
            val cfgElapsedMs = System.currentTimeMillis() - cfgStartMs
            assertEquals(499, cfgGetRes.status)
            assertTrue(cfgGetRes.bodyJson.contains("CLIENT_ABORTED"))
            assertTrue("Config switch GET abort expected < 500ms, took ${cfgElapsedMs}ms", cfgElapsedMs < 500L)
        } finally {
            releasePost.countDown()
            pool.shutdownNow()
            loopback.close()
            stop.countDown()
            runCatching { server.close() }
            acceptThread.join(1_000)
            dir.deleteRecursively()
        }
    }

    @Test
    fun activeScreen429RetryAfter45sHonoredUpTo60sWhileExponentialBackoffStaysAt15s() {
        val policy = NativeAgentHubScreenBackoffPolicy()
        assertEquals(45_000L, policy.retryDelayMs(1_000L, retryAfterMs = 45_000L, screenInteractive = true))
        assertEquals(60_000L, policy.retryDelayMs(1_000L, retryAfterMs = 120_000L, screenInteractive = true))
        assertEquals(15_000L, policy.retryDelayMs(45_000L, retryAfterMs = null, screenInteractive = true, jitterFn = { it }))
        assertEquals(120_000L, policy.retryDelayMs(180_000L, retryAfterMs = null, screenInteractive = false, jitterFn = { it }))

        val (dir, store) = newStore("osmat-429-45s-")
        val upstreamHit = CountDownLatch(1)
        val (server, stop, acceptThread) = startMockServer { sock, _, _ ->
            readHttpRequest(sock)
            writeJsonResponse(
                sock.getOutputStream(),
                "429 Too Many Requests",
                """{"ok":false,"error":"rate_limited"}""",
                extraHeaders = "Retry-After: 45\r\n",
            )
            upstreamHit.countDown()
        }
        try {
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-429-45s")
            val client = AgentHubGatewayClient(store, json)
            val stream = NativeAgentHubKeepAliveStream(store, client)
            stream.setScreenInteractive(true)
            stream.start()
            try {
                assertTrue("Expected upstream 429 hit", upstreamHit.await(4, TimeUnit.SECONDS))
                assertTrue(
                    "Expected active cooldown >= 40s on screen-on 429 Retry-After: 45",
                    waitUntil(2_000L) { (stream.activeCooldownRetryAfterSeconds() ?: 0L) >= 40L },
                )
            } finally {
                stream.close()
            }
        } finally {
            stop.countDown()
            runCatching { server.close() }
            acceptThread.join(1_000)
            dir.deleteRecursively()
        }
    }

    @Test
    fun forcedHandoverResetsBackoffSkipsTransientPenaltyAndReconnectsImmediately() {
        val decision = NativeAgentHubStreamPolicy.evaluateReconnectDecision(
            networkAvailable = true,
            paused = false,
            connectedAtMs = 0L,
            hasTransientDisconnect = true,
            forcedHandover = true,
            backoffResetRequested = true,
            receivedAnyFrame = false,
        )
        assertFalse(decision.shouldIncrementTransientRetries)
        assertTrue(decision.shouldResetBackoff)
        assertTrue(decision.skipSleep)

        val (dir, store) = newStore("osmat-handover-fast-")
        val firstConnected = CountDownLatch(1)
        val secondConnected = CountDownLatch(1)
        val (server, stop, acceptThread) = startMockServer { sock, idx, stopLatch ->
            readHttpRequest(sock)
            writeSse200(sock.getOutputStream(), "ep-handover", ": open\n\n")
            if (idx == 1) firstConnected.countDown() else secondConnected.countDown()
            stopLatch.await(5, TimeUnit.SECONDS)
        }
        try {
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-handover")
            val client = AgentHubGatewayClient(store, json)
            val slowPolicy = NativeAgentHubScreenBackoffPolicy(
                initialBackoffMs = 5_000L,
                interactiveMaxBackoffMs = 15_000L,
                screenOffMaxBackoffMs = 120_000L,
            )
            val stream = NativeAgentHubKeepAliveStream(store, client, backoffPolicy = slowPolicy)
            stream.start()
            try {
                assertTrue("Expected initial SSE connect", firstConnected.await(4, TimeUnit.SECONDS))
                assertTrue(waitUntil(2_000L) { stream.telemetry().upstreamConnected })
                val startNanos = System.nanoTime()
                stream.setNetworkAvailable(available = true, forceRefresh = true)
                assertTrue("Expected immediate handover reconnect", secondConnected.await(2, TimeUnit.SECONDS))
                val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNanos)
                assertTrue("Forced handover must reconnect without 5s backoff sleep, took ${elapsedMs}ms", elapsedMs < 1_500L)
            } finally {
                stream.close()
            }
        } finally {
            stop.countDown()
            runCatching { server.close() }
            acceptThread.join(1_000)
            dir.deleteRecursively()
        }
    }

    @Test
    fun loopbackSseCooldownBlocksNonRelayQueryBeforeProxySseStream() {
        val (dir, store) = newStore("osmat-loopback-nonrelay-429-")
        val upstreamHits = AtomicInteger(0)
        val first429 = CountDownLatch(1)
        val (server, stop, acceptThread) = startMockServer { sock, _, _ ->
            readHttpRequest(sock)
            upstreamHits.incrementAndGet()
            writeJsonResponse(
                sock.getOutputStream(),
                "429 Too Many Requests",
                """{"ok":false,"error":"rate_limited"}""",
                extraHeaders = "Retry-After: 45\r\n",
            )
            first429.countDown()
        }
        store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "tok-cooldown")
        val loopback = LoopbackControlServer(requestedPort = 0, configStore = store)
        val relay = loopback.nativeAgentHubStream
        val loopbackPort = loopback.start()
        relay.start()
        try {
            assertTrue("Expected relay to hit upstream 429", first429.await(4, TimeUnit.SECONDS))
            assertTrue(waitUntil(2_000L) { (relay.activeCooldownRetryAfterSeconds() ?: 0L) >= 40L })
            val hitsBefore = upstreamHits.get()

            val conn = (URI("http://127.0.0.1:$loopbackPort/v3/remote/stream?session=sess-nonrelay").toURL()
                .openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 2_000
                readTimeout = 2_000
            }
            try {
                assertEquals(429, conn.responseCode)
                val retryAfter = conn.getHeaderField("Retry-After")?.toLongOrNull() ?: 0L
                assertTrue("Expected Retry-After >= 40s, got $retryAfter", retryAfter >= 40L)
            } finally {
                conn.disconnect()
            }
            assertEquals("Non-relay SSE query during cooldown must not call proxySseStream", hitsBefore, upstreamHits.get())
        } finally {
            relay.close()
            loopback.close()
            stop.countDown()
            runCatching { server.close() }
            acceptThread.join(1_000)
            dir.deleteRecursively()
        }
    }
}
