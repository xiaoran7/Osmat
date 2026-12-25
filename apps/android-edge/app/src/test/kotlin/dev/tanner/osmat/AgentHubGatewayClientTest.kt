package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.net.URI
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.security.cert.CertPathValidatorException
import java.security.cert.CertificateException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.SSLException
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLKeyException
import javax.net.ssl.SSLPeerUnverifiedException
import javax.net.ssl.SSLProtocolException

/**
 * Canonical JVM unit & loopback integration suite for [AgentHubGatewayClient]:
 * public-HTTP refusal, encrypted cookie login/proxy, CF Access persistence,
 * loopback token stripping, 3xx SSRF redirect blocking, and Remote v3 path normalization.
 *
 * Author: Tanner
 */
class AgentHubGatewayClientTest {

    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun enforcesHttpsOnPublicHostsAndProxiesRealRemoteV3LoginCookieAndCfAccess() {
        // 1. Transport guard: block public HTTP, allow HTTPS and loopback/Tailnet HTTP
        assertNull(AgentHubGatewayClient.validateBaseUrl("http://agenthub.example.com"))
        assertNotNull(AgentHubGatewayClient.validateBaseUrl("https://agenthub.example.com"))
        assertNotNull(AgentHubGatewayClient.validateBaseUrl("http://127.0.0.1:3100"))
        assertNotNull(AgentHubGatewayClient.validateBaseUrl("http://100.64.0.42:3100"))
        assertFalse(AgentHubGatewayClient.isPrivateOrLoopbackHost("10.999.0.1"))

        val tempRoot = Files.createTempDirectory("osmat-android-agenthub-").toFile()
        var lastCookieReceived = ""
        val mockGateway = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val gwPort = mockGateway.localPort
        val gwThread = Thread {
            while (!mockGateway.isClosed) {
                val client = runCatching { mockGateway.accept() }.getOrNull() ?: break
                client.use { sock ->
                    val reader = sock.getInputStream().bufferedReader(StandardCharsets.UTF_8)
                    val reqLine = reader.readLine() ?: return@use
                    var contentLen = 0
                    while (true) {
                        val h = reader.readLine() ?: break
                        if (h.isEmpty()) break
                        if (h.startsWith("Cookie:", ignoreCase = true)) {
                            lastCookieReceived = h.substringAfter(':').trim()
                        }
                        if (h.startsWith("Content-Length:", ignoreCase = true)) {
                            contentLen = h.substringAfter(':').trim().toIntOrNull() ?: 0
                        }
                    }
                    if (contentLen > 0) {
                        val chars = CharArray(contentLen)
                        reader.read(chars, 0, contentLen)
                    }
                    val out = sock.getOutputStream()
                    val (status, extraHdr, body) = when {
                        reqLine.startsWith("POST /v1/auth/login ") -> Triple(
                            "200 OK",
                            "Set-Cookie: agent_pulse_session=android_sess_tok_888; Path=/; HttpOnly\r\n",
                            """{"ok":true,"user":{"email":"tanner@example.com"}}""",
                        )
                        reqLine.startsWith("GET /v3/remote/sessions ") -> Triple(
                            "200 OK",
                            "",
                            """{"runners":[{"id":"runner-win-01","online":true}],"sessions":[{"hub_session_id":"hub-1","title":"Live Session"}]}""",
                        )
                        reqLine.startsWith("POST /v3/remote/runners/runner-win-01/commands ") -> Triple(
                            "202 Accepted",
                            "",
                            """{"status":"queued","seq":11}""",
                        )
                        else -> Triple("404 Not Found", "", """{"error":"not_found"}""")
                    }
                    val bytes = body.toByteArray(StandardCharsets.UTF_8)
                    val resp = "HTTP/1.1 $status\r\nContent-Type: application/json\r\n${extraHdr}Content-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
                    out.write(resp.toByteArray(StandardCharsets.UTF_8))
                    out.write(bytes)
                    out.flush()
                }
            }
        }.apply { isDaemon = true; start() }

        val store = SecureConfigStore(
            secretKey = SecureConfigStore.generateJvmTestKey(),
            storageDir = File(tempRoot, "store"),
        )
        try {
            LoopbackControlServer(
                requestedPort = 0,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
            ).use { server ->
                server.start()

                // 2. Unconfigured -> honest 503 AGENTHUB_NOT_CONFIGURED
                val (uncfgCode, uncfgBody) = httpRequest("GET", "${server.baseUrl}/v3/remote/sessions")
                assertEquals(503, uncfgCode)
                assertTrue(uncfgBody.contains("AGENTHUB_NOT_CONFIGURED"))

                // 3. Real login -> stores encrypted cookie without leaking plaintext on GET /v1/config
                val (loginCode, _) = httpRequest(
                    "POST",
                    "${server.baseUrl}/v1/agenthub/login",
                    """{"baseUrl":"http://127.0.0.1:$gwPort","email":"tanner@example.com","password":"pw"}""",
                )
                assertEquals(200, loginCode)
                val (cfgCode, cfgBody) = httpRequest("GET", "${server.baseUrl}/v1/config")
                assertEquals(200, cfgCode)
                assertFalse(cfgBody.contains("android_sess_tok_888"))
                assertEquals(true, json.parseToJsonElement(cfgBody).jsonObject["hasAgentHubAuth"]?.jsonPrimitive?.booleanOrNull)

                // 4. Real /v3/remote/sessions & command proxied with stored session cookie
                val (sessCode, sessBody) = httpRequest("GET", "${server.baseUrl}/v3/remote/sessions")
                assertEquals(200, sessCode)
                assertTrue(lastCookieReceived.contains("agent_pulse_session=android_sess_tok_888"))
                val sessions = json.parseToJsonElement(sessBody).jsonObject["sessions"]?.jsonArray
                assertEquals(1, sessions?.size)

                val (cmdCode, cmdBody) = httpRequest(
                    "POST",
                    "${server.baseUrl}/v3/remote/runners/runner-win-01/commands",
                    """{"client_cmd_id":"c1","hub_session_id":"hub-1","host_generation":"g1","command":{"action":"interrupt"}}""",
                )
                assertEquals(202, cmdCode)
                assertTrue(cmdBody.contains("\"queued\""))

                // 5. Standalone CF Access credential update via /v1/config persists
                val (cfCode, _) = httpRequest(
                    "POST",
                    "${server.baseUrl}/v1/config",
                    """{"agentHubCfClientId":"cf-id-only","agentHubCfClientSecret":"cf-secret-only"}""",
                )
                assertEquals(200, cfCode)
                val savedHub = store.getAgentHubConfig()
                assertEquals("cf-id-only", savedHub.cfClientId)
                assertEquals("cf-secret-only", savedHub.cfClientSecret)

                // 6. normalizeRemoteV3Path preserves valid percent-encoded & '+' segments while blocking traversal
                assertEquals("/v3/remote/sessions/runner+1/sess%202", AgentHubGatewayClient.normalizeRemoteV3Path("/v3/remote/sessions/runner+1/sess%202"))
                assertNull(AgentHubGatewayClient.normalizeRemoteV3Path("/v3/remote/../../v1/admin"))
                assertNull(AgentHubGatewayClient.normalizeRemoteV3Path("/v3/remote/%2e%2e/admin"))
                assertNull(AgentHubGatewayClient.normalizeRemoteV3Path("/v3/remote/foo%2fbar"))
            }
        } finally {
            runCatching { mockGateway.close() }
            runCatching { gwThread.join(500) }
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun stripsOsmatTokenBeforeUpstreamForwardAndBlocks3xxRedirectsAs502() {
        val capturedUpstreamUri = AtomicReference("")
        val upstream = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val tempRoot = Files.createTempDirectory("osmat-ah-redir-").toFile()
        try {
            upstream.createContext("/v3/remote/sessions") { ex ->
                capturedUpstreamUri.set(ex.requestURI.toString())
                val b = """{"ok":true,"sessions":[]}""".toByteArray()
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            upstream.createContext("/v3/remote/redirect") { ex ->
                ex.responseHeaders.add("Location", "http://169.254.169.254/latest")
                ex.sendResponseHeaders(302, -1); ex.close()
            }
            upstream.start()

            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${upstream.address.port}", token = "ah-tok")

            LoopbackControlServer(
                requestedPort = 0,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                authToken = "loopback-secret-999",
            ).use { server ->
                val port = server.start()

                val (v3Code, _) = rawHttp(
                    port,
                    "GET /v3/remote/sessions?osmat_token=loopback-secret-999&runner=r1 HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nConnection: close\r\n\r\n",
                )
                assertEquals(200, v3Code)
                assertEquals("/v3/remote/sessions?runner=r1", capturedUpstreamUri.get())
                assertFalse(capturedUpstreamUri.get().contains("loopback-secret-999"))

                val (redirCode, redirBody) = rawHttp(
                    port,
                    "GET /v3/remote/redirect?osmat_token=loopback-secret-999 HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nConnection: close\r\n\r\n",
                )
                assertEquals(502, redirCode)
                assertTrue(redirBody.contains("AGENTHUB_REDIRECT_BLOCKED"))
            }
        } finally {
            upstream.stop(0)
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun normalizesV1LoginAcceptsJsonTokenRecovers401RetriesTransientGetAndCoalescesBursts() {
        // 1. /v1, /v1/auth/login, /v3/remote suffix normalization
        assertEquals("https://platform.example.com", AgentHubGatewayClient.validateBaseUrl("https://platform.example.com/v1/")?.baseUrl)
        assertEquals("https://platform.example.com", AgentHubGatewayClient.validateBaseUrl("https://platform.example.com/v1/auth/login")?.baseUrl)
        assertEquals("https://platform.example.com", AgentHubGatewayClient.validateBaseUrl("https://platform.example.com/v3/remote")?.baseUrl)

        val tempRoot = Files.createTempDirectory("osmat-ah-hardening-").toFile()
        val getAttempts = AtomicInteger(0)
        val postAttempts = AtomicInteger(0)
        val burstHits = AtomicInteger(0)
        val upstream = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            // Token-only JSON login without Set-Cookie
            upstream.createContext("/v1/auth/login") { ex ->
                ex.requestBody.use { it.readBytes() }
                val b = """{"ok":true,"token":"ah-json-bearer-991"}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, b.size.toLong())
                ex.responseBody.use { it.write(b) }
            }
            // Transient 503 -> 200 on idempotent GET
            upstream.createContext("/v3/remote/runners/r1/hello") { ex ->
                val n = getAttempts.incrementAndGet()
                val (code, body) = if (n == 1) {
                    503 to """{"ok":false,"error":"temporary_unavailable"}"""
                } else {
                    200 to """{"ok":true,"universal_preview":{"ready":true},"codex_session_control":{"enabled":true}}"""
                }
                val b = body.toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(code, b.size.toLong())
                ex.responseBody.use { it.write(b) }
            }
            // POST must never retry on 503
            upstream.createContext("/v3/remote/runners/r1/commands") { ex ->
                ex.requestBody.use { it.readBytes() }
                postAttempts.incrementAndGet()
                val b = """{"ok":false,"error":"busy"}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(503, b.size.toLong())
                ex.responseBody.use { it.write(b) }
            }
            // 401 without WWW-Authenticate header must return 401 (not 502 IOException)
            upstream.createContext("/v3/remote/auth-check") { ex ->
                val b = """{"error":{"code":null,"message":"token expired"}}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(401, b.size.toLong())
                ex.responseBody.use { it.write(b) }
            }
            // Slow sessions endpoint to verify single-flight burst coalescing
            upstream.createContext("/v3/remote/sessions") { ex ->
                burstHits.incrementAndGet()
                Thread.sleep(160)
                val b = """{"runners":[],"sessions":[{"hub_session_id":"s1"}]}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, b.size.toLong())
                ex.responseBody.use { it.write(b) }
            }
            upstream.start()

            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            val client = AgentHubGatewayClient(store, json)

            // Login via URL with trailing /v1 -> receives JSON token (no Set-Cookie) and stores it
            val loginRes = client.login(
                baseUrlOverride = "http://127.0.0.1:${upstream.address.port}/v1/",
                email = "tanner@example.com",
                password = "secret",
            )
            assertTrue(loginRes.ok)
            assertEquals("ah-json-bearer-991", store.getAgentHubConfig().token)

            // Masked placeholder must never overwrite saved AgentHub / gateway secrets
            store.saveAgentHubConfig(token = "ah-j••••-991")
            assertEquals("ah-json-bearer-991", store.getAgentHubConfig().token)
            store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:9999", apiKey = "sk-real-key-123456")
            store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:9999", apiKey = "sk-r••••3456")
            assertEquals("sk-real-key-123456", store.getGatewayConfig().apiKey)

            // Idempotent GET retries 503 -> succeeds and preserves universal_preview / codex_session_control
            val helloRes = client.proxyJson("GET", "/v3/remote/runners/r1/hello", null)
            assertTrue(helloRes.ok)
            assertEquals(200, helloRes.status)
            assertEquals(2, getAttempts.get())
            assertTrue(helloRes.bodyJson.contains("universal_preview"))
            assertTrue(helloRes.bodyJson.contains("codex_session_control"))

            // POST never retries on 503
            val postRes = client.proxyJson("POST", "/v3/remote/runners/r1/commands", """{"command":{"action":"interrupt"}}""")
            assertFalse(postRes.ok)
            assertEquals(503, postRes.status)
            assertEquals(1, postAttempts.get())

            // HTTP 401 without WWW-Authenticate returns 401 cleanly
            val unauthRes = client.proxyJson("GET", "/v3/remote/auth-check", null)
            assertFalse(unauthRes.ok)
            assertEquals(401, unauthRes.status)

            // Concurrent burst GET /v3/remote/sessions coalesces into a single upstream call
            val pool = Executors.newFixedThreadPool(3)
            try {
                val gate = CountDownLatch(1)
                val futures = (1..3).map {
                    pool.submit<AgentHubGatewayClient.GatewayCallResult> {
                        gate.await(2, TimeUnit.SECONDS)
                        client.proxyJson("GET", "/v3/remote/sessions", null)
                    }
                }
                gate.countDown()
                for (f in futures) {
                    val r = f.get(5, TimeUnit.SECONDS)
                    assertTrue(r.ok)
                }
                assertEquals(1, burstHits.get())
            } finally {
                pool.shutdownNow()
            }

            // Unreachable error strips raw query params from user-facing error message
            val closedPort = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { it.localPort }
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:$closedPort", token = "ah-tok")
            val errRes = client.proxyJson("GET", "/v3/remote/sessions?secret_cursor=sensitive_val_xyz", null)
            assertFalse(errRes.ok)
            assertEquals(502, errRes.status)
            assertFalse(errRes.bodyJson.contains("sensitive_val_xyz"))
            assertTrue(errRes.bodyJson.contains("UPSTREAM_CONNECTION_REFUSED"))
        } finally {
            upstream.stop(0)
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun sameOriginCredentialSwitchClearsOppositeCredentialAndRotatesFingerprint() {
        val tempRoot = Files.createTempDirectory("osmat-ah-cred-iso").toFile()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            val url = "https://gateway.example.org"
            val tokenA = "agen-account-a-bearer-9999"
            val cookieB = "agent_pulse_session=acct-b-9999"
            val tokenC = "agen-account-c-bearer-9999"

            // Account A: bearer token
            val cfgA = store.saveAgentHubConfig(baseUrl = url, token = tokenA)
            assertEquals(tokenA, cfgA.token)
            assertEquals("", cfgA.cookie)
            val fpA = store.getGatewayConfig().agentHubAuthFingerprint
            assertEquals(16, fpA.length)
            assertEquals(SecureConfigStore.computeAgentHubAuthFingerprint(tokenA, ""), fpA)
            assertFalse(cfgA.toPublicJson().toString().contains(tokenA))

            // Account B: cookie-only save on the SAME origin must clear bearer token and rotate fingerprint
            val cfgB = store.saveAgentHubConfig(baseUrl = url, cookie = cookieB)
            assertEquals("", cfgB.token)
            assertEquals(cookieB, cfgB.cookie)
            val fpB = store.getGatewayConfig().agentHubAuthFingerprint
            assertEquals(16, fpB.length)
            assertNotEquals(fpA, fpB)
            assertEquals(SecureConfigStore.computeAgentHubAuthFingerprint("", cookieB), fpB)
            assertFalse(cfgB.toPublicJson().toString().contains(cookieB))

            // Masked placeholder save on same origin must NOT clear active cookie
            val cfgMasked = store.saveAgentHubConfig(baseUrl = url, token = "agen••••9999")
            assertEquals("", cfgMasked.token)
            assertEquals(cookieB, cfgMasked.cookie)
            assertEquals(fpB, store.getGatewayConfig().agentHubAuthFingerprint)

            // Account C: token-only save on the SAME origin must clear cookie and rotate fingerprint
            val cfgC = store.saveAgentHubConfig(baseUrl = url, token = tokenC)
            assertEquals(tokenC, cfgC.token)
            assertEquals("", cfgC.cookie)
            val fpC = store.getGatewayConfig().agentHubAuthFingerprint
            assertEquals(16, fpC.length)
            assertNotEquals(fpB, fpC)

            // Dual save keeps only one primary credential
            val cfgDual = store.saveAgentHubConfig(baseUrl = url, token = tokenA, cookie = cookieB)
            assertEquals(tokenA, cfgDual.token)
            assertEquals("", cfgDual.cookie)

            // clearAuth resets both credentials and fingerprint
            store.saveAgentHubConfig(clearAuth = true)
            assertEquals("", store.getAgentHubConfig().token)
            assertEquals("", store.getAgentHubConfig().cookie)
            assertEquals("", store.getGatewayConfig().agentHubAuthFingerprint)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun retries408_429WithRetryAfter_and529OnIdempotentGetWhileNeverRetrying401_403OrPost() {
        assertEquals(50L, AgentHubGatewayClient.computeRetryDelayMs(0, "0"))
        assertEquals(500L, AgentHubGatewayClient.computeRetryDelayMs(0, "0.5"))
        assertEquals(1_000L, AgentHubGatewayClient.computeRetryDelayMs(0, "1"))
        assertEquals(AgentHubGatewayClient.MAX_RETRY_AFTER_MS, AgentHubGatewayClient.computeRetryDelayMs(0, "99999"))
        assertEquals(AgentHubGatewayClient.MAX_RETRY_AFTER_MS, AgentHubGatewayClient.computeRetryDelayMs(0, "1e300"))
        assertEquals(100L, AgentHubGatewayClient.computeRetryDelayMs(0, "-5", randomUnit = 0.0))
        assertEquals(200L, AgentHubGatewayClient.computeRetryDelayMs(0, "invalid", randomUnit = 1.0))
        assertEquals(225L, AgentHubGatewayClient.computeRetryDelayMs(1, "NaN", randomUnit = 0.0))
        assertEquals(450L, AgentHubGatewayClient.computeRetryDelayMs(1, null, randomUnit = 1.0))
        val now = 1_700_000_000_000L
        assertEquals(50L, AgentHubGatewayClient.computeRetryDelayMs(0, "Tue, 14 Nov 2023 22:13:10 GMT", nowEpochMs = now))
        assertEquals(AgentHubGatewayClient.MAX_RETRY_AFTER_MS, AgentHubGatewayClient.computeRetryDelayMs(0, "Tue, 14 Nov 2023 22:14:00 GMT", nowEpochMs = now))
        assertFalse(429 in AgentHubGatewayClient.RETRYABLE_HTTP_STATUS)

        val tempRoot = Files.createTempDirectory("osmat-ah-retry-").toFile()
        val hits429 = AtomicInteger(0)
        val hits408 = AtomicInteger(0)
        val hits503 = AtomicInteger(0)
        val hits529 = AtomicInteger(0)
        val hits401 = AtomicInteger(0)
        val hits403 = AtomicInteger(0)
        val postHits = AtomicInteger(0)
        val upstream = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            upstream.createContext("/v3/remote/rate-limited") { ex ->
                hits429.incrementAndGet()
                ex.responseHeaders.add("Retry-After", "15")
                val b = """{"ok":false,"error":"rate_limited"}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(429, b.size.toLong())
                ex.responseBody.use { it.write(b) }
            }
            upstream.createContext("/v3/remote/timeout-status") { ex ->
                val n = hits408.incrementAndGet()
                val (code, body) = if (n == 1) 408 to """{"ok":false}""" else 200 to """{"ok":true}"""
                val b = body.toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(code, b.size.toLong())
                ex.responseBody.use { it.write(b) }
            }
            upstream.createContext("/v3/remote/unavailable") { ex ->
                val n = hits503.incrementAndGet()
                val (code, body) = if (n == 1) {
                    ex.responseHeaders.add("Retry-After", "0")
                    503 to """{"ok":false,"error":"unavailable"}"""
                } else {
                    200 to """{"ok":true,"recovered":true}"""
                }
                val b = body.toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(code, b.size.toLong())
                ex.responseBody.use { it.write(b) }
            }
            upstream.createContext("/v3/remote/overloaded") { ex ->
                val n = hits529.incrementAndGet()
                val (code, body) = if (n == 1) 529 to """{"ok":false}""" else 200 to """{"ok":true}"""
                val b = body.toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(code, b.size.toLong())
                ex.responseBody.use { it.write(b) }
            }
            upstream.createContext("/v3/remote/auth-401") { ex ->
                hits401.incrementAndGet()
                val b = """{"ok":false,"error":"unauthorized"}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(401, b.size.toLong())
                ex.responseBody.use { it.write(b) }
            }
            upstream.createContext("/v3/remote/auth-403") { ex ->
                hits403.incrementAndGet()
                val b = """{"ok":false,"error":"forbidden"}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(403, b.size.toLong())
                ex.responseBody.use { it.write(b) }
            }
            upstream.createContext("/v3/remote/runners/r1/commands") { ex ->
                ex.requestBody.use { it.readBytes() }
                postHits.incrementAndGet()
                ex.responseHeaders.add("Retry-After", "7")
                val b = """{"ok":false,"error":"rate_limited"}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(429, b.size.toLong())
                ex.responseBody.use { it.write(b) }
            }
            upstream.createContext("/v3/remote/stream") { ex ->
                ex.responseHeaders.add("Retry-After", "42")
                val b = """{"ok":false,"error":"rate_limited"}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(429, b.size.toLong())
                ex.responseBody.use { it.write(b) }
            }
            upstream.start()

            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${upstream.address.port}", token = "ah-tok")
            val client = AgentHubGatewayClient(store, json)

            val r429 = client.proxyJson("GET", "/v3/remote/rate-limited", null)
            assertFalse(r429.ok); assertEquals(429, r429.status); assertEquals(1, hits429.get())
            assertEquals("15", r429.retryAfter)

            val loopbackOut = java.io.ByteArrayOutputStream()
            dev.tanner.osmat.keepalive.LoopbackHttpCodec.writeJsonResponse(
                loopbackOut, r429.status, r429.bodyJson, "127.0.0.1", 4391, retryAfter = r429.retryAfter,
            )
            val loopbackWire = loopbackOut.toString(StandardCharsets.UTF_8.name())
            assertTrue(loopbackWire.startsWith("HTTP/1.1 429 Too Many Requests\r\n"))
            assertTrue(loopbackWire.contains("Retry-After: 15\r\n"))

            val sseOut = java.io.ByteArrayOutputStream()
            client.proxySseStream("", null, sseOut, "127.0.0.1", 4391)
            val sseWire = sseOut.toString(StandardCharsets.UTF_8.name())
            assertTrue(sseWire.startsWith("HTTP/1.1 429 Too Many Requests\r\n"))
            assertTrue(sseWire.contains("Retry-After: 42\r\n"))

            val r408 = client.proxyJson("GET", "/v3/remote/timeout-status", null)
            assertTrue(r408.ok); assertEquals(2, hits408.get())

            val r503 = client.proxyJson("GET", "/v3/remote/unavailable", null)
            assertTrue(r503.ok); assertEquals(2, hits503.get())

            val r529 = client.proxyJson("GET", "/v3/remote/overloaded", null)
            assertTrue(r529.ok); assertEquals(2, hits529.get())

            val r401 = client.proxyJson("GET", "/v3/remote/auth-401", null)
            assertFalse(r401.ok); assertEquals(401, r401.status); assertEquals(1, hits401.get())

            val r403 = client.proxyJson("GET", "/v3/remote/auth-403", null)
            assertFalse(r403.ok); assertEquals(403, r403.status); assertEquals(1, hits403.get())

            val postRes = client.proxyJson("POST", "/v3/remote/runners/r1/commands", """{"action":"interrupt"}""")
            assertFalse(postRes.ok); assertEquals(429, postRes.status); assertEquals(1, postHits.get())
            assertEquals("7", postRes.retryAfter)
        } finally {
            upstream.stop(0)
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun narrowsSslFastFailAllowsRetryableTlsResetAndCapsSocketTimeoutRetriesToOne() {
        assertTrue(AgentHubGatewayClient.isNonRecoverableSslException(SSLPeerUnverifiedException("Host mismatch")))
        assertTrue(AgentHubGatewayClient.isNonRecoverableSslException(SSLKeyException("Bad key")))
        assertTrue(AgentHubGatewayClient.isNonRecoverableSslException(SSLHandshakeException("PKIX").apply { initCause(CertificateException("expired")) }))
        assertTrue(AgentHubGatewayClient.isNonRecoverableSslException(SSLHandshakeException("Chain").apply { initCause(CertPathValidatorException("revoked")) }))
        assertFalse(AgentHubGatewayClient.isNonRecoverableSslException(SSLException("Read error", SocketException("Connection reset"))))
        assertFalse(AgentHubGatewayClient.isNonRecoverableSslException(SSLProtocolException("Connection reset by peer")))
        assertFalse(AgentHubGatewayClient.isNonRecoverableSslException(SSLHandshakeException("Reset").apply { initCause(SocketException("Connection reset")) }))

        val tempRoot = Files.createTempDirectory("osmat-ah-ssl-timeout-").toFile()
        val timeoutAttempts = AtomicInteger(0)
        val releaseSlow = CountDownLatch(1)
        val slowServer = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val slowSockets = java.util.Collections.synchronizedList(mutableListOf<Socket>())
        val slowThread = Thread {
            while (!slowServer.isClosed) {
                val sock = runCatching { slowServer.accept() }.getOrNull() ?: break
                timeoutAttempts.incrementAndGet()
                slowSockets.add(sock)
                Thread {
                    releaseSlow.await(10, TimeUnit.SECONDS)
                    runCatching { sock.close() }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            store.saveAgentHubConfig(baseUrl = "https://agenthub.example.com", token = "ah-tok")

            // 1. Retryable SSLException(SocketException("Connection reset")) retries with Connection: close and succeeds
            val resetAttempts = AtomicInteger(0)
            val seenConnectionHeaders = java.util.Collections.synchronizedList(mutableListOf<String?>())
            val resetClient = AgentHubGatewayClient(store, json, openConnection = { urlStr ->
                val attempt = resetAttempts.incrementAndGet()
                val recorded = java.util.concurrent.atomic.AtomicBoolean(false)
                object : HttpURLConnection(URI(urlStr).toURL()) {
                    override fun connect() {}
                    override fun disconnect() {}
                    override fun usingProxy(): Boolean = false
                    override fun getResponseCode(): Int {
                        if (recorded.compareAndSet(false, true)) {
                            seenConnectionHeaders.add(getRequestProperty("Connection"))
                        }
                        if (attempt == 1) throw SSLException("Read error: Connection reset by peer", SocketException("Connection reset"))
                        return 200
                    }
                    override fun getContentType(): String = "application/json"
                    override fun getInputStream(): InputStream =
                        ByteArrayInputStream("""{"ok":true,"retried":true}""".toByteArray(StandardCharsets.UTF_8))
                }
            })
            val resetRes = resetClient.proxyJson("GET", "/v3/remote/sessions", null)
            assertTrue(resetRes.ok)
            assertEquals(200, resetRes.status)
            assertEquals(2, resetAttempts.get())
            assertEquals(listOf(null, "close"), seenConnectionHeaders)

            // 2. SSLPeerUnverifiedException fails fast on first attempt (no retry)
            val unverifiedAttempts = AtomicInteger(0)
            val unverifiedClient = AgentHubGatewayClient(store, json, openConnection = { urlStr ->
                unverifiedAttempts.incrementAndGet()
                object : HttpURLConnection(URI(urlStr).toURL()) {
                    override fun connect() {}
                    override fun disconnect() {}
                    override fun usingProxy(): Boolean = false
                    override fun getResponseCode(): Int = throw SSLPeerUnverifiedException("Hostname not verified")
                }
            })
            val unverifiedRes = unverifiedClient.proxyJson("GET", "/v3/remote/sessions", null)
            assertFalse(unverifiedRes.ok)
            assertEquals(502, unverifiedRes.status)
            assertTrue(unverifiedRes.bodyJson.contains("AGENTHUB_UNREACHABLE"))
            assertEquals(1, unverifiedAttempts.get())

            // 3. SocketTimeoutException caps retries at 1 (2 total attempts, not 3)
            val client = AgentHubGatewayClient(store, json)
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${slowServer.localPort}", token = "ah-tok")
            val timeoutRes = client.proxyJson("GET", "/v3/remote/sessions", null, readTimeoutMs = 1_000)
            assertFalse(timeoutRes.ok)
            assertEquals(502, timeoutRes.status)
            assertTrue(timeoutRes.bodyJson.contains("UPSTREAM_TIMEOUT"))
            assertEquals(2, timeoutAttempts.get())
        } finally {
            releaseSlow.countDown()
            runCatching { slowServer.close() }
            synchronized(slowSockets) { slowSockets.forEach { runCatching { it.close() } } }
            runCatching { slowThread.join(500) }
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun writesStructured502JsonOnPreHeaderSseFailureAndClosesCleanlyAfterHeaders() {
        val tempRoot = Files.createTempDirectory("osmat-ah-sse-err-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        val client = AgentHubGatewayClient(store, json)

        val closedPort = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { it.localPort }
        store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:$closedPort", token = "ah-tok")
        val preHeaderOut = ByteArrayOutputStream()
        client.proxySseStream("", null, preHeaderOut, "127.0.0.1", 4391)
        val preHeaderResp = preHeaderOut.toString(StandardCharsets.UTF_8.name())
        assertTrue("Expected HTTP 502 status line, got: $preHeaderResp", preHeaderResp.startsWith("HTTP/1.1 502 "))
        val parsed = json.parseToJsonElement(preHeaderResp.substringAfter("\r\n\r\n", "")).jsonObject
        assertEquals(false, parsed["ok"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("AGENTHUB_UPSTREAM_UNREACHABLE", parsed["error"]?.jsonPrimitive?.content)
        assertEquals("UPSTREAM_CONNECTION_REFUSED", parsed["causeCode"]?.jsonPrimitive?.content)

        val sseServer = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))
        val sseThread = Thread {
            val sock = runCatching { sseServer.accept() }.getOrNull() ?: return@Thread
            runCatching {
                sock.setSoLinger(true, 0)
                val reader = sock.getInputStream().bufferedReader(StandardCharsets.UTF_8)
                while (true) {
                    val line = reader.readLine() ?: break
                    if (line.isEmpty()) break
                }
                val out = sock.getOutputStream()
                out.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\ndata: ping\n\n".toByteArray(StandardCharsets.UTF_8))
                out.flush()
                Thread.sleep(50)
                sock.close()
            }
        }.apply { isDaemon = true; start() }

        try {
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${sseServer.localPort}", token = "ah-tok")
            val postHeaderOut = ByteArrayOutputStream()
            client.proxySseStream("", null, postHeaderOut, "127.0.0.1", 4391)
            val postHeaderResp = postHeaderOut.toString(StandardCharsets.UTF_8.name())
            assertTrue(postHeaderResp.startsWith("HTTP/1.1 200 OK\r\n"))
            assertTrue(postHeaderResp.contains("data: ping\n\n"))
            assertFalse(postHeaderResp.contains("AGENTHUB_UPSTREAM_UNREACHABLE"))
            assertFalse(postHeaderResp.contains("HTTP/1.1 502"))
        } finally {
            runCatching { sseServer.close() }
            runCatching { sseThread.join(500) }
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun buildFlightKeyUsesSha256IncludesCfSecretAndAvoids32BitHashCodeCollisions() {
        assertEquals("Aa".hashCode(), "BB".hashCode())
        val url = "https://agenthub.example.com/v3/remote/sessions"
        val cfgA = SecureConfigStore.AgentHubGatewayConfig(
            baseUrl = "https://agenthub.example.com",
            token = "Aa",
            cookie = "session=secret-cookie-1",
            cfClientId = "cf-id-1",
            cfClientSecret = "cf-sec-1",
        )
        val cfgB = cfgA.copy(token = "BB")
        val cfgDiffSecret = cfgA.copy(cfClientSecret = "cf-sec-2")
        val keyA = AgentHubGatewayClient.buildFlightKey(url, cfgA)
        val keyB = AgentHubGatewayClient.buildFlightKey(url, cfgB)
        val keyDiffSecret = AgentHubGatewayClient.buildFlightKey(url, cfgDiffSecret)
        assertTrue(keyA.matches(Regex("^[0-9a-f]{32}$")))
        assertTrue(keyB.matches(Regex("^[0-9a-f]{32}$")))
        assertNotEquals("SHA-256 flightKey must distinguish hashCode-colliding tokens", keyA, keyB)
        assertNotEquals("SHA-256 flightKey must distinguish different cfClientSecret values", keyA, keyDiffSecret)
        assertFalse(keyA.contains("secret-cookie-1"))
        assertFalse(keyA.contains("cf-id-1"))
        assertFalse(keyA.contains("cf-sec-1"))
    }

    private fun httpRequest(method: String, url: String, jsonBody: String? = null): Pair<Int, String> {
        val conn = URI(url).toURL().openConnection() as HttpURLConnection
        conn.requestMethod = method
        conn.connectTimeout = 5_000
        conn.readTimeout = 10_000
        if (jsonBody != null) {
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8")
            conn.outputStream.use { it.write(jsonBody.toByteArray(StandardCharsets.UTF_8)) }
        }
        val code = conn.responseCode
        val stream = if (code in 200..299) conn.inputStream else conn.errorStream
        val text = stream?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
        conn.disconnect()
        return code to text
    }

    private fun rawHttp(port: Int, rawRequest: String): Pair<Int, String> {
        Socket(InetAddress.getByName("127.0.0.1"), port).use { sock ->
            sock.soTimeout = 8_000
            sock.getOutputStream().write(rawRequest.toByteArray(StandardCharsets.UTF_8))
            sock.getOutputStream().flush()
            val rawResp = sock.getInputStream().readBytes().toString(StandardCharsets.UTF_8)
            val status = rawResp.lineSequence().firstOrNull()?.split(' ')?.getOrNull(1)?.toIntOrNull() ?: 0
            val body = rawResp.substringAfter("\r\n\r\n", "")
            return status to body
        }
    }
}
