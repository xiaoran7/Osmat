package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.AgentHubResponseValidator
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URI
import java.net.URL
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * Focused regression suite for Android gateway proxy hardening:
 * 1. Timeout-isolated single-flight GET coalescing (short background poll vs default foreground read).
 * 2. 2xx HTML / non-JSON rejection as HTTP 502 GATEWAY_HTML_INTERSTITIAL with zero-DOM large JSON pass-through.
 * 3. Non-SSE 2xx rejection on /v3/remote/stream as HTTP 502 JSON before writing SSE headers.
 * 4. Immediate active SSE socket disconnect on network handover/loss, logout, login, config switch, and server close.
 *
 * Author: Tanner
 */
class AgentHubProxyHardeningTest {

    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun isolatesCustomShortTimeoutPollFromDefaultForegroundReadWhileKeepingDefaultCoalescing() {
        val tempRoot = Files.createTempDirectory("osmat-ah-timeout-iso-").toFile()
        val upstreamHits = AtomicInteger(0)
        val firstRequestEntered = CountDownLatch(1)
        val upstream = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val serverPool = Executors.newCachedThreadPool()
        val clientPool = Executors.newFixedThreadPool(4)
        try {
            upstream.executor = serverPool
            upstream.createContext("/v3/remote/sessions") { ex ->
                upstreamHits.incrementAndGet()
                firstRequestEntered.countDown()
                // Exceeds the 1_000ms short poll timeout, well within the 20_000ms foreground budget
                Thread.sleep(1_450)
                val body = """{"ok":true,"runners":[],"sessions":[{"hub_session_id":"sess-fg-1"}]}"""
                    .toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json; charset=utf-8")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            upstream.start()

            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${upstream.address.port}", token = "ah-tok")
            val client = AgentHubGatewayClient(store, json)

            // Start a short-timeout background poll first (e.g., RemoteWorkMonitor), then a default foreground read
            val shortFuture = clientPool.submit<AgentHubGatewayClient.GatewayCallResult> {
                client.proxyJson("GET", "/v3/remote/sessions", null, readTimeoutMs = 1_000)
            }
            assertTrue("Short poll should reach upstream first", firstRequestEntered.await(3, TimeUnit.SECONDS))
            val foregroundFuture = clientPool.submit<AgentHubGatewayClient.GatewayCallResult> {
                client.proxyJson("GET", "/v3/remote/sessions", null)
            }

            val shortRes = shortFuture.get(6, TimeUnit.SECONDS)
            val fgRes = foregroundFuture.get(6, TimeUnit.SECONDS)

            assertFalse("Short-timeout poll should fail with timeout", shortRes.ok)
            assertEquals(502, shortRes.status)
            assertTrue("Expected UPSTREAM_TIMEOUT, got: ${shortRes.bodyJson}", shortRes.bodyJson.contains("UPSTREAM_TIMEOUT"))

            assertTrue("Foreground read must not be aborted by concurrent short-timeout poll", fgRes.ok)
            assertEquals(200, fgRes.status)
            assertTrue(fgRes.bodyJson.contains("sess-fg-1"))
            assertTrue("Short poll and foreground read must not share one flight", upstreamHits.get() >= 2)

            // Verify two concurrent default-timeout foreground reads STILL coalesce into a single upstream call
            val hitsBeforeBurst = upstreamHits.get()
            val gate = CountDownLatch(1)
            val burstFutures = (1..2).map {
                clientPool.submit<AgentHubGatewayClient.GatewayCallResult> {
                    gate.await(2, TimeUnit.SECONDS)
                    client.proxyJson("GET", "/v3/remote/sessions", null)
                }
            }
            gate.countDown()
            burstFutures.forEach { f ->
                val r = f.get(6, TimeUnit.SECONDS)
                assertTrue(r.ok)
                assertEquals(200, r.status)
            }
            assertEquals(hitsBeforeBurst + 1, upstreamHits.get())
        } finally {
            clientPool.shutdownNow()
            upstream.stop(0)
            serverPool.shutdownNow()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun rejects2xxHtmlAndNonJsonAs502InterstitialWhilePreservingLargeJsonFastPass() {
        val tempRoot = Files.createTempDirectory("osmat-ah-html-json-").toFile()
        val htmlHits = AtomicInteger(0)
        val upstream = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            upstream.createContext("/v3/remote/sessions") { ex ->
                htmlHits.incrementAndGet()
                val html = "<!DOCTYPE html><html><head><title>Wi-Fi Login</title></head><body>Captive Portal</body></html>"
                    .toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "text/html; charset=utf-8")
                ex.sendResponseHeaders(200, html.size.toLong())
                ex.responseBody.use { it.write(html) }
            }
            upstream.createContext("/v3/remote/plain-text") { ex ->
                val text = "Gateway maintenance page".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "text/plain; charset=utf-8")
                ex.sendResponseHeaders(200, text.size.toLong())
                ex.responseBody.use { it.write(text) }
            }
            val largePayload = buildString(AgentHubResponseValidator.FAST_PASS_JSON_THRESHOLD_CHARS + 128) {
                append("""{"ok":true,"sessions":[{"hub_session_id":"big","pad":"""")
                append("x".repeat(AgentHubResponseValidator.FAST_PASS_JSON_THRESHOLD_CHARS + 64))
                append(""""}]}""")
            }
            upstream.createContext("/v3/remote/large-json") { ex ->
                val bytes = largePayload.toByteArray(StandardCharsets.UTF_8)
                // Omit Content-Type intentionally to verify length-based zero-DOM fast pass-through
                ex.sendResponseHeaders(200, bytes.size.toLong())
                ex.responseBody.use { it.write(bytes) }
            }
            upstream.start()

            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${upstream.address.port}", token = "ah-tok")
            val client = AgentHubGatewayClient(store, json)

            // 1. Captive-portal HTTP 200 text/html -> HTTP 502 GATEWAY_HTML_INTERSTITIAL without retries
            val htmlRes = client.proxyJson("GET", "/v3/remote/sessions", null)
            assertFalse(htmlRes.ok)
            assertEquals(502, htmlRes.status)
            assertEquals(1, htmlHits.get())
            val htmlParsed = json.parseToJsonElement(htmlRes.bodyJson).jsonObject
            assertEquals(false, htmlParsed["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(AgentHubResponseValidator.ERROR_HTML_INTERSTITIAL, htmlParsed["error"]?.jsonPrimitive?.content)

            // 2. Non-JSON text/plain 200 -> HTTP 502 GATEWAY_HTML_INTERSTITIAL
            val plainRes = client.proxyJson("GET", "/v3/remote/plain-text", null)
            assertFalse(plainRes.ok)
            assertEquals(502, plainRes.status)
            val plainParsed = json.parseToJsonElement(plainRes.bodyJson).jsonObject
            assertEquals(false, plainParsed["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(AgentHubResponseValidator.ERROR_HTML_INTERSTITIAL, plainParsed["error"]?.jsonPrimitive?.content)

            // 3. Direct wrapJsonOrError parity for 2xx HTML
            val wrappedHtml = client.wrapJsonOrError("<html><body>Login</body></html>", ok = true, fallbackCode = "HTTP_200", contentType = "text/html")
            val wrappedParsed = json.parseToJsonElement(wrappedHtml).jsonObject
            assertEquals(false, wrappedParsed["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(AgentHubResponseValidator.ERROR_HTML_INTERSTITIAL, wrappedParsed["error"]?.jsonPrimitive?.content)

            // 4. Large valid JSON > FAST_PASS_JSON_THRESHOLD_CHARS passes through intact
            val largeRes = client.proxyJson("GET", "/v3/remote/large-json", null)
            assertTrue(largeRes.ok)
            assertEquals(200, largeRes.status)
            assertEquals(largePayload, largeRes.bodyJson)
        } finally {
            upstream.stop(0)
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun rejectsNonSse2xxResponsesOnRemoteStreamAs502JsonBeforeWritingSseHeaders() {
        val tempRoot = Files.createTempDirectory("osmat-ah-sse-ct-").toFile()
        var currentContentType = "text/html; charset=utf-8"
        var currentBody = "<!DOCTYPE html><html><body>Captive Portal</body></html>"
        val upstream = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            upstream.createContext("/v3/remote/stream") { ex ->
                val bytes = currentBody.toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", currentContentType)
                ex.sendResponseHeaders(200, bytes.size.toLong())
                ex.responseBody.use { it.write(bytes) }
            }
            upstream.start()

            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${upstream.address.port}", token = "ah-tok")
            val client = AgentHubGatewayClient(store, json)

            // 1. HTTP 200 text/html -> HTTP 502 application/json with GATEWAY_HTML_INTERSTITIAL
            val htmlOut = ByteArrayOutputStream()
            client.proxySseStream("", null, htmlOut, "127.0.0.1", 4391)
            val htmlResp = htmlOut.toString(StandardCharsets.UTF_8.name())
            val htmlHeaders = htmlResp.substringBefore("\r\n\r\n")
            assertTrue("Expected HTTP 502 status line, got: $htmlResp", htmlHeaders.startsWith("HTTP/1.1 502 "))
            assertTrue(htmlHeaders.contains("Content-Type: application/json; charset=utf-8"))
            assertFalse(htmlHeaders.contains("text/event-stream"))
            val htmlJson = json.parseToJsonElement(htmlResp.substringAfter("\r\n\r\n")).jsonObject
            assertEquals(false, htmlJson["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(AgentHubResponseValidator.ERROR_HTML_INTERSTITIAL, htmlJson["error"]?.jsonPrimitive?.content)

            // 2. HTTP 200 application/json -> HTTP 502 application/json with INVALID_SSE_CONTENT_TYPE
            currentContentType = "application/json; charset=utf-8"
            currentBody = """{"ok":true,"status":"not-an-event-stream"}"""
            val jsonOut = ByteArrayOutputStream()
            client.proxySseStream("", null, jsonOut, "127.0.0.1", 4391)
            val jsonResp = jsonOut.toString(StandardCharsets.UTF_8.name())
            val jsonHeaders = jsonResp.substringBefore("\r\n\r\n")
            assertTrue("Expected HTTP 502 status line, got: $jsonResp", jsonHeaders.startsWith("HTTP/1.1 502 "))
            assertTrue(jsonHeaders.contains("Content-Type: application/json; charset=utf-8"))
            assertFalse(jsonHeaders.contains("text/event-stream"))
            val nonSseJson = json.parseToJsonElement(jsonResp.substringAfter("\r\n\r\n")).jsonObject
            assertEquals(false, nonSseJson["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(AgentHubResponseValidator.ERROR_INVALID_SSE_CONTENT_TYPE, nonSseJson["error"]?.jsonPrimitive?.content)
        } finally {
            upstream.stop(0)
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun disconnectsActiveSseStreamsImmediatelyOnNetworkAccountAndCloseTransitions() {
        val tempRoot = Files.createTempDirectory("osmat-ah-sse-reg-").toFile()
        val mockServer = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val openSockets = Collections.synchronizedList(mutableListOf<Socket>())
        val streamReady = java.util.concurrent.atomic.AtomicReference(CountDownLatch(1))
        val releaseAll = CountDownLatch(1)
        val acceptThread = Thread {
            while (!mockServer.isClosed) {
                val sock = runCatching { mockServer.accept() }.getOrNull() ?: break
                openSockets.add(sock)
                Thread {
                    runCatching {
                        val reader = sock.getInputStream().bufferedReader(StandardCharsets.UTF_8)
                        val reqLine = reader.readLine() ?: return@runCatching
                        var contentLen = 0
                        while (true) {
                            val line = reader.readLine() ?: break
                            if (line.isEmpty()) break
                            if (line.startsWith("Content-Length:", ignoreCase = true)) {
                                contentLen = line.substringAfter(':').trim().toIntOrNull() ?: 0
                            }
                        }
                        if (contentLen > 0) {
                            val chars = CharArray(contentLen)
                            reader.read(chars, 0, contentLen)
                        }
                        val out = sock.getOutputStream()
                        if (reqLine.startsWith("POST /v1/auth/login ")) {
                            val body = """{"ok":true,"token":"ah-new-token-2"}""".toByteArray(StandardCharsets.UTF_8)
                            val hdr = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n"
                            out.write(hdr.toByteArray(StandardCharsets.UTF_8))
                            out.write(body)
                            out.flush()
                            sock.close()
                        } else {
                            // Hold direct SSE stream open indefinitely until client disconnects
                            out.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\n\r\ndata: ready\n\n".toByteArray(StandardCharsets.UTF_8))
                            out.flush()
                            streamReady.get().countDown()
                            releaseAll.await(30, TimeUnit.SECONDS)
                        }
                    }
                    runCatching { sock.close() }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        val workerPool = Executors.newCachedThreadPool()
        try {
            val baseUrl = "http://127.0.0.1:${mockServer.localPort}"
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            store.saveAgentHubConfig(baseUrl = baseUrl, token = "ah-tok-1")

            fun openTrackedDirectSse(client: AgentHubGatewayClient): Pair<CountDownLatch, ByteArrayOutputStream> {
                val ready = CountDownLatch(1)
                streamReady.set(ready)
                val finished = CountDownLatch(1)
                val out = ByteArrayOutputStream()
                workerPool.submit {
                    try {
                        client.proxySseStream("", null, out, "127.0.0.1", 4391)
                    } finally {
                        finished.countDown()
                    }
                }
                assertTrue("SSE stream should establish and receive initial event", ready.await(3, TimeUnit.SECONDS))
                // Wait briefly for client thread to register and read initial chunk
                val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(2)
                while (out.size() == 0 && System.nanoTime() < deadline) {
                    Thread.sleep(10)
                }
                assertEquals(1, client.activeSseStreamCount())
                return finished to out
            }

            // 1. logout() disconnects active SSE stream immediately and unregisters it
            val directClient = AgentHubGatewayClient(store, json)
            val (logoutDone, _) = openTrackedDirectSse(directClient)
            directClient.logout()
            assertTrue("logout() must disconnect active SSE stream immediately", logoutDone.await(2, TimeUnit.SECONDS))
            assertEquals(0, directClient.activeSseStreamCount())

            // 2. login() disconnects active SSE stream immediately
            store.saveAgentHubConfig(baseUrl = baseUrl, token = "ah-tok-1")
            val (loginDone, _) = openTrackedDirectSse(directClient)
            val loginRes = directClient.login(baseUrlOverride = baseUrl, email = "tanner@example.com", password = "pw")
            assertTrue(loginRes.ok)
            assertTrue("login() must disconnect active SSE stream immediately", loginDone.await(2, TimeUnit.SECONDS))
            assertEquals(0, directClient.activeSseStreamCount())

            // 3. LoopbackControlServer.notifyNetworkAvailability(!available || networkChanged),
            //    POST /v1/config account change (cleanupAgentHubAccountState), and server.close()
            LoopbackControlServer(
                requestedPort = 0,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
            ).use { server ->
                server.start()

                // 3a. Network unchanged (available=true, networkChanged=false) keeps SSE alive;
                //     networkChanged=true disconnects immediately
                val (handoverDone, _) = openTrackedDirectSse(server.agentHubClient)
                server.notifyNetworkAvailability(available = true, networkChanged = false)
                assertFalse("Unchanged available network should not kill SSE", handoverDone.await(150, TimeUnit.MILLISECONDS))
                assertEquals(1, server.agentHubClient.activeSseStreamCount())
                server.notifyNetworkAvailability(available = true, networkChanged = true)
                assertTrue("Network handover must disconnect active SSE immediately", handoverDone.await(2, TimeUnit.SECONDS))
                assertEquals(0, server.agentHubClient.activeSseStreamCount())

                // 3b. Network lost (available=false) disconnects immediately
                val (offlineDone, _) = openTrackedDirectSse(server.agentHubClient)
                server.notifyNetworkAvailability(available = false, networkChanged = false)
                assertTrue("Network loss must disconnect active SSE immediately", offlineDone.await(2, TimeUnit.SECONDS))
                assertEquals(0, server.agentHubClient.activeSseStreamCount())

                // 3c. Account credential change via POST /v1/config -> LoopbackV2Routes.cleanupAgentHubAccountState()
                val (configSwitchDone, _) = openTrackedDirectSse(server.agentHubClient)
                val conn = (URI("${server.baseUrl}/v1/config").toURL().openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json; charset=utf-8")
                }
                conn.outputStream.use {
                    it.write("""{"agentHubToken":"ah-tok-rotated"}""".toByteArray(StandardCharsets.UTF_8))
                }
                assertEquals(200, conn.responseCode)
                conn.disconnect()
                assertTrue("cleanupAgentHubAccountState must disconnect active SSE immediately", configSwitchDone.await(2, TimeUnit.SECONDS))
                assertEquals(0, server.agentHubClient.activeSseStreamCount())

                // 3d. LoopbackControlServer.close() disconnects active SSE immediately
                val (closeDone, _) = openTrackedDirectSse(server.agentHubClient)
                server.close()
                assertTrue("LoopbackControlServer.close() must disconnect active SSE immediately", closeDone.await(2, TimeUnit.SECONDS))
                assertEquals(0, server.agentHubClient.activeSseStreamCount())
            }
        } finally {
            releaseAll.countDown()
            workerPool.shutdownNow()
            runCatching { mockServer.close() }
            synchronized(openSockets) { openSockets.forEach { runCatching { it.close() } } }
            runCatching { acceptThread.join(500) }
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun rejectsDelayedSseRegistrationAfterLogoutAndAccountSwitch() {
        val tempRoot = Files.createTempDirectory("osmat-ah-sse-race-").toFile()
        val upstreamAuthHeaders = Collections.synchronizedList(mutableListOf<String>())
        val upstream = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val workerPool = Executors.newFixedThreadPool(2)
        try {
            upstream.createContext("/v3/remote/stream") { ex ->
                upstreamAuthHeaders.add(ex.requestHeaders.getFirst("Authorization").orEmpty())
                val body = "data: sse-event\n\n".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "text/event-stream; charset=utf-8")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            upstream.start()

            val baseUrl = "http://127.0.0.1:${upstream.address.port}"
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))

            // Scenario 1: Account A stream pauses after reading cfg, before registering;
            // logout + cleanup runs while registry is empty; delayed registration must fail without hitting upstream.
            store.saveAgentHubConfig(baseUrl = baseUrl, token = "tok-account-a")
            val logoutOpenEntered = CountDownLatch(1)
            val logoutReleaseOpen = CountDownLatch(1)
            val logoutClient = AgentHubGatewayClient(
                configStore = store,
                json = json,
                openConnection = { url ->
                    logoutOpenEntered.countDown()
                    logoutReleaseOpen.await(5, TimeUnit.SECONDS)
                    URI(url).toURL().openConnection() as HttpURLConnection
                },
            )
            val logoutOut = ByteArrayOutputStream()
            val logoutStreamDone = CountDownLatch(1)
            workerPool.submit {
                try {
                    logoutClient.proxySseStream("", null, logoutOut, "127.0.0.1", 4391)
                } finally {
                    logoutStreamDone.countDown()
                }
            }
            assertTrue("Account A stream should enter openConnection", logoutOpenEntered.await(3, TimeUnit.SECONDS))
            assertEquals("Registry must be empty before delayed registration", 0, logoutClient.activeSseStreamCount())

            logoutClient.logout()
            // Simulate LoopbackV2Routes.cleanupAgentHubAccountState() second disconnect call
            logoutClient.disconnectActiveSseStreams()
            assertEquals(0, logoutClient.activeSseStreamCount())

            logoutReleaseOpen.countDown()
            assertTrue("Delayed Account A stream should abort immediately", logoutStreamDone.await(3, TimeUnit.SECONDS))
            assertEquals("Stale Account A stream must never hit upstream after logout", 0, upstreamAuthHeaders.size)
            val logoutResp = logoutOut.toString(StandardCharsets.UTF_8.name())
            val logoutHeaders = logoutResp.substringBefore("\r\n\r\n")
            assertTrue("Expected HTTP 503 on invalidated stream, got: $logoutResp", logoutHeaders.startsWith("HTTP/1.1 503 "))
            assertFalse(logoutHeaders.contains("text/event-stream"))
            assertFalse(logoutResp.contains("sse-event"))
            val logoutJson = json.parseToJsonElement(logoutResp.substringAfter("\r\n\r\n")).jsonObject
            assertEquals(false, logoutJson["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals("SSE_STREAM_INVALIDATED", logoutJson["error"]?.jsonPrimitive?.content)
            assertEquals(0, logoutClient.activeSseStreamCount())

            // Scenario 2: Account A pauses before registration while config switches to Account B + cleanup runs;
            // Account A's delayed connection is rejected, then Account B's fresh stream connects cleanly.
            store.saveAgentHubConfig(baseUrl = baseUrl, token = "tok-account-a")
            val switchOpenEntered = CountDownLatch(1)
            val switchReleaseOpen = CountDownLatch(1)
            val pauseNextOpen = AtomicInteger(1)
            val switchClient = AgentHubGatewayClient(
                configStore = store,
                json = json,
                openConnection = { url ->
                    if (pauseNextOpen.getAndDecrement() > 0) {
                        switchOpenEntered.countDown()
                        switchReleaseOpen.await(5, TimeUnit.SECONDS)
                    }
                    URI(url).toURL().openConnection() as HttpURLConnection
                },
            )
            val staleOut = ByteArrayOutputStream()
            val staleDone = CountDownLatch(1)
            workerPool.submit {
                try {
                    switchClient.proxySseStream("", null, staleOut, "127.0.0.1", 4391)
                } finally {
                    staleDone.countDown()
                }
            }
            assertTrue("Account A stream should pause before register", switchOpenEntered.await(3, TimeUnit.SECONDS))
            assertEquals(0, switchClient.activeSseStreamCount())

            store.saveAgentHubConfig(baseUrl = baseUrl, token = "tok-account-b")
            switchClient.disconnectActiveSseStreams()

            switchReleaseOpen.countDown()
            assertTrue("Stale Account A stream should abort after account switch", staleDone.await(3, TimeUnit.SECONDS))
            assertEquals("Stale Account A credentials must not reach upstream", 0, upstreamAuthHeaders.size)
            val staleResp = staleOut.toString(StandardCharsets.UTF_8.name())
            assertTrue("Expected HTTP 503 for stale Account A stream, got: $staleResp", staleResp.startsWith("HTTP/1.1 503 "))
            assertEquals(0, switchClient.activeSseStreamCount())

            // Account B's subsequent stream succeeds with Account B's token
            val freshOut = ByteArrayOutputStream()
            switchClient.proxySseStream("", null, freshOut, "127.0.0.1", 4391)
            val freshResp = freshOut.toString(StandardCharsets.UTF_8.name())
            assertTrue("Account B stream should succeed, got: $freshResp", freshResp.startsWith("HTTP/1.1 200 OK"))
            assertTrue(freshResp.contains("data: sse-event"))
            assertEquals(listOf("Bearer tok-account-b"), upstreamAuthHeaders)
            assertEquals(0, switchClient.activeSseStreamCount())
        } finally {
            workerPool.shutdownNow()
            upstream.stop(0)
            tempRoot.deleteRecursively()
        }
    }

    private class FakeHttpConn(
        url: URL,
        private val statusCode: Int,
        private val body: String = "",
        private val respContentType: String? = "application/json; charset=utf-8",
    ) : HttpURLConnection(url) {
        val capturedHeaders = mutableMapOf<String, String>()
        var disconnected = false

        override fun setRequestProperty(key: String, value: String) {
            capturedHeaders[key] = value
            super.setRequestProperty(key, value)
        }

        override fun connect() {}
        override fun disconnect() { disconnected = true }
        override fun usingProxy(): Boolean = false
        override fun getResponseCode(): Int = statusCode
        override fun getContentType(): String? = respContentType
        override fun getOutputStream(): OutputStream = ByteArrayOutputStream()
        override fun getInputStream(): InputStream = ByteArrayInputStream(body.toByteArray(StandardCharsets.UTF_8))
        override fun getErrorStream(): InputStream = ByteArrayInputStream(body.toByteArray(StandardCharsets.UTF_8))
    }

    @Test
    fun eofStatusBelow100RetriesIdempotentGetWithConnectionCloseAndMapsNonRetryableCallsTo502() {
        val tempRoot = Files.createTempDirectory("osmat-ah-eof-").toFile()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:4200", token = "ah-tok")

            // 1. Idempotent GET: attempt 1 returns -1 (stale keep-alive EOF), attempt 2 sets Connection: close and succeeds
            val getConns = mutableListOf<FakeHttpConn>()
            val getClient = AgentHubGatewayClient(store, json) { url ->
                val idx = getConns.size
                val conn = if (idx == 0) {
                    FakeHttpConn(URI(url).toURL(), statusCode = -1)
                } else {
                    FakeHttpConn(URI(url).toURL(), statusCode = 200, body = """{"ok":true,"runners":[]}""")
                }
                getConns.add(conn)
                conn
            }
            val getRes = getClient.proxyJson("GET", "/v3/remote/sessions", null)
            assertTrue("Idempotent GET should recover after EOF retry", getRes.ok)
            assertEquals(200, getRes.status)
            assertEquals(2, getConns.size)
            assertTrue("First EOF connection must be disconnected", getConns[0].disconnected)
            assertEquals("close", getConns[1].capturedHeaders["Connection"])

            // 2. Non-retryable POST, login, and proxySseStream with -1 -> structured HTTP 502 (never -1)
            val eofAttempts = AtomicInteger(0)
            val eofClient = AgentHubGatewayClient(store, json) { url ->
                eofAttempts.incrementAndGet()
                FakeHttpConn(URI(url).toURL(), statusCode = -1)
            }
            val postRes = eofClient.proxyJson("POST", "/v3/remote/runners/pc-1/commands", """{"action":"interrupt"}""")
            assertFalse(postRes.ok)
            assertEquals(502, postRes.status)
            assertEquals(1, eofAttempts.get())
            assertEquals("AGENTHUB_UNREACHABLE", json.parseToJsonElement(postRes.bodyJson).jsonObject["error"]?.jsonPrimitive?.content)

            val loginRes = eofClient.login(email = "tanner@example.com", password = "pw")
            assertFalse(loginRes.ok)
            assertEquals(502, loginRes.status)
            assertEquals("AGENTHUB_UNREACHABLE", json.parseToJsonElement(loginRes.bodyJson).jsonObject["error"]?.jsonPrimitive?.content)

            val sseOut = ByteArrayOutputStream()
            eofClient.proxySseStream("", null, sseOut, "127.0.0.1", 4391)
            val sseResp = sseOut.toString(StandardCharsets.UTF_8.name())
            assertTrue("Expected HTTP 502 on SSE EOF, got: $sseResp", sseResp.startsWith("HTTP/1.1 502 "))
            assertFalse("Must never emit HTTP/1.1 -1", sseResp.contains("HTTP/1.1 -1"))
            val sseJson = json.parseToJsonElement(sseResp.substringAfter("\r\n\r\n")).jsonObject
            assertEquals("AGENTHUB_UPSTREAM_UNREACHABLE", sseJson["error"]?.jsonPrimitive?.content)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun loopbackLoginForwardsSanitizedRetryAfterAndConfigSaveClearsCfClientIdOnOriginSwitch() {
        val tempRoot = Files.createTempDirectory("osmat-ah-login-ra-").toFile()
        val statusToSend = AtomicInteger(429)
        var retryAfterToSend = "45"
        val upstream = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            upstream.createContext("/v1/auth/login") { ex ->
                val body = """{"ok":false,"error":"rate_limited"}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json; charset=utf-8")
                ex.responseHeaders.add("Retry-After", retryAfterToSend)
                ex.sendResponseHeaders(statusToSend.get(), body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            upstream.start()

            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            val upstreamUrl = "http://127.0.0.1:${upstream.address.port}"
            store.saveAgentHubConfig(baseUrl = upstreamUrl, token = "ah-tok")

            LoopbackControlServer(
                requestedPort = 0,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
            ).use { server ->
                server.start()

                for ((code, ra) in listOf(429 to "45", 503 to "120")) {
                    statusToSend.set(code)
                    retryAfterToSend = ra
                    val conn = (URI("${server.baseUrl}/v1/agenthub/login").toURL().openConnection() as HttpURLConnection).apply {
                        requestMethod = "POST"
                        doOutput = true
                        setRequestProperty("Content-Type", "application/json; charset=utf-8")
                    }
                    conn.outputStream.use {
                        it.write("""{"baseUrl":"$upstreamUrl","email":"tanner@example.com","password":"pw"}""".toByteArray(StandardCharsets.UTF_8))
                    }
                    assertEquals(code, conn.responseCode)
                    assertEquals(ra, conn.getHeaderField("Retry-After"))
                    conn.disconnect()
                }
            }

            // AgentHubConfigSupport: origin switch without replacement clears both cfClientId & cfClientSecret
            val initial = store.saveAgentHubConfig(
                baseUrl = "https://hub-a.example.com",
                token = "tok-a",
                cfClientId = "cf-id-a",
                cfClientSecret = "cf-sec-a",
            )
            assertEquals("cf-id-a", initial.cfClientId)
            assertEquals("cf-sec-a", initial.cfClientSecret)

            val switched = store.saveAgentHubConfig(baseUrl = "https://hub-b.example.com", token = "tok-b")
            assertEquals("", switched.cfClientId)
            assertEquals("", switched.cfClientSecret)

            // Origin switch with replacement credentials writes the new CF pair
            val replaced = store.saveAgentHubConfig(
                baseUrl = "https://hub-c.example.com",
                token = "tok-c",
                cfClientId = "cf-id-c",
                cfClientSecret = "cf-sec-c",
            )
            assertEquals("cf-id-c", replaced.cfClientId)
            assertEquals("cf-sec-c", replaced.cfClientSecret)

            // clearCfSecret clears both cfClientId and cfClientSecret
            val cleared = store.saveAgentHubConfig(clearCfSecret = true)
            assertEquals("", cleared.cfClientId)
            assertEquals("", cleared.cfClientSecret)

            // Blank cfClientId removes KEY_CF_ID instead of persisting whitespace
            store.saveAgentHubConfig(cfClientId = "cf-id-temp", cfClientSecret = "cf-sec-temp")
            val blankCleared = store.saveAgentHubConfig(cfClientId = "   ")
            assertEquals("", blankCleared.cfClientId)
            assertEquals("cf-sec-temp", blankCleared.cfClientSecret)
        } finally {
            upstream.stop(0)
            tempRoot.deleteRecursively()
        }
    }
}
