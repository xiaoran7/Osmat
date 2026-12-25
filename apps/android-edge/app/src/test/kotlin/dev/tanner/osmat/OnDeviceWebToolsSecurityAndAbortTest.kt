package dev.tanner.osmat

import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.keepalive.OnDeviceWebAndSearchTools
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.Proxy
import java.net.ServerSocket
import java.net.SocketTimeoutException
import java.net.URL
import java.nio.charset.StandardCharsets
import java.security.KeyStore
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.spec.SecretKeySpec
import javax.net.ssl.ExtendedSSLSession
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLServerSocket
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManagerFactory
import kotlin.io.path.createTempDirectory

/**
 * Security and cancellation regression tests for on-device Android `web_fetch` and `web_search`.
 *
 * Author: Tanner
 */
class OnDeviceWebToolsSecurityAndAbortTest {

    @Test
    fun validateSafePublicUrlReturnsValidatedAddressesAndRejectsBlockedRanges() {
        val publicV4 = InetAddress.getByName("93.184.216.34")
        val publicV6 = InetAddress.getByName("2606:2800:220:1:248:1893:25c8:1946")

        val (okV4, errV4) = OnDeviceWebAndSearchTools.validateSafePublicUrl("https://example.test/docs?q=a%20b") {
            arrayOf(publicV4)
        }
        assertNull(errV4)
        assertNotNull(okV4)
        assertEquals("example.test", okV4!!.host)
        assertEquals(listOf(publicV4), okV4.addresses)

        val (okV6, errV6) = OnDeviceWebAndSearchTools.validateSafePublicUrl("https://ipv6.example.test:8443/p") {
            arrayOf(publicV6)
        }
        assertNull(errV6)
        assertNotNull(okV6)
        assertEquals(listOf(publicV6), okV6!!.addresses)
        val pinnedV6 = OnDeviceWebAndSearchTools.buildPinnedUrl(okV6.uri, publicV6)
        assertEquals("https://[2606:2800:220:1:248:1893:25c8:1946]:8443/p", pinnedV6.toString())

        val blockedIps = listOf(
            "127.0.0.1",
            "10.0.0.5",
            "172.16.1.2",
            "192.168.1.10",
            "100.64.0.1",
            "169.254.169.254",
            "198.18.0.2",
            "::1",
            "fd00::1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
        )
        for (ip in blockedIps) {
            val addr = InetAddress.getByName(ip)
            val (res, err) = OnDeviceWebAndSearchTools.validateSafePublicUrl("https://target.example.test/") {
                arrayOf(addr)
            }
            assertNull("Expected $ip to be blocked", res)
            assertNotNull("Expected error for $ip", err)
        }

        // Mixed public + private DNS response must be rejected as a whole
        val (mixedRes, _) = OnDeviceWebAndSearchTools.validateSafePublicUrl("https://mixed.example.test/") {
            arrayOf(publicV4, InetAddress.getByName("127.0.0.1"))
        }
        assertNull(mixedRes)
    }

    @Test
    fun readBoundedHttpPinsValidatedIpUsesNoProxySendsHostHeaderAndPreventsDnsRebinding() {
        val capturedHostHeader = AtomicReference<String>()
        val server = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        val serverThread = Thread {
            server.use { srv ->
                val sock = srv.accept()
                sock.use { s ->
                    val reader = BufferedReader(InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8))
                    while (true) {
                        val line = reader.readLine() ?: break
                        if (line.isEmpty()) break
                        if (line.startsWith("Host:", ignoreCase = true)) {
                            capturedHostHeader.set(line.substringAfter(':').trim())
                        }
                    }
                    val body = "<html><body>Pinned OK</body></html>"
                    val resp = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: ${body.toByteArray().size}\r\nConnection: close\r\n\r\n$body"
                    s.getOutputStream().write(resp.toByteArray(StandardCharsets.UTF_8))
                    s.getOutputStream().flush()
                }
            }
        }.apply { isDaemon = true; start() }

        val dnsCalls = AtomicInteger(0)
        val observedUrl = AtomicReference<URL>()
        val observedProxy = AtomicReference<Proxy>()
        val config = OnDeviceWebAndSearchTools.HttpRequestConfig(
            resolveHost = {
                // Two-lookup DNS rebinding sequence: 1st returns public IP, 2nd would return loopback
                if (dnsCalls.incrementAndGet() == 1) {
                    arrayOf(InetAddress.getByName("93.184.216.34"))
                } else {
                    arrayOf(InetAddress.getByName("127.0.0.1"))
                }
            },
            openConnection = { pinnedUrl, proxy ->
                observedUrl.set(pinnedUrl)
                observedProxy.set(proxy)
                URL(pinnedUrl.protocol, "127.0.0.1", server.localPort, pinnedUrl.file)
                    .openConnection(Proxy.NO_PROXY) as HttpURLConnection
            },
        )

        val (status, _, body) = OnDeviceWebAndSearchTools.readBoundedHttp(
            rawUrl = "http://rebind.example.test:8080/items?q=a%20b",
            timeoutMs = 5_000,
            config = config,
        )
        serverThread.join(3_000)

        assertEquals(200, status)
        assertTrue(body.contains("Pinned OK"))
        assertEquals(1, dnsCalls.get())
        assertEquals("93.184.216.34", observedUrl.get().host)
        assertEquals(8080, observedUrl.get().port)
        assertEquals("/items?q=a%20b", observedUrl.get().file)
        assertEquals(Proxy.NO_PROXY, observedProxy.get())
        assertEquals("rebind.example.test:8080", capturedHostHeader.get())
    }

    @Test
    fun readBoundedHttpFallsBackToNextValidatedAddressOnConnectFailure() {
        val capturedHostHeader = AtomicReference<String>()
        val server = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        val serverThread = Thread {
            server.use { srv ->
                val sock = srv.accept()
                sock.use { s ->
                    val reader = BufferedReader(InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8))
                    while (true) {
                        val line = reader.readLine() ?: break
                        if (line.isEmpty()) break
                        if (line.startsWith("Host:", ignoreCase = true)) {
                            capturedHostHeader.set(line.substringAfter(':').trim())
                        }
                    }
                    val body = "Dual-stack failover OK"
                    val resp = "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n$body"
                    s.getOutputStream().write(resp.toByteArray(StandardCharsets.UTF_8))
                    s.getOutputStream().flush()
                }
            }
        }.apply { isDaemon = true; start() }

        val dnsCalls = AtomicInteger(0)
        val attemptedHosts = mutableListOf<String>()
        val observedProxies = mutableListOf<Proxy>()
        val secondConnRef = AtomicReference<HttpURLConnection>()
        val fakeNowMs = AtomicLong(1_000L)
        val config = OnDeviceWebAndSearchTools.HttpRequestConfig(
            resolveHost = {
                dnsCalls.incrementAndGet()
                arrayOf(
                    InetAddress.getByName("2606:2800:220:1:248:1893:25c8:1946"),
                    InetAddress.getByName("93.184.216.34"),
                )
            },
            openConnection = { pinnedUrl, proxy ->
                attemptedHosts.add(pinnedUrl.host)
                observedProxies.add(proxy)
                if (pinnedUrl.host.contains(':')) {
                    fakeNowMs.addAndGet(200L)
                    throw ConnectException("IPv6 unreachable")
                }
                val conn = URL(pinnedUrl.protocol, "127.0.0.1", server.localPort, pinnedUrl.file)
                    .openConnection(Proxy.NO_PROXY) as HttpURLConnection
                secondConnRef.set(conn)
                conn
            },
            nowMs = { fakeNowMs.get() },
        )

        val (status, _, body) = OnDeviceWebAndSearchTools.readBoundedHttp(
            rawUrl = "http://dualstack.example.test:8080/health",
            timeoutMs = 4_000,
            config = config,
        )
        serverThread.join(3_000)

        assertEquals(200, status)
        assertEquals("Dual-stack failover OK", body)
        assertEquals(1, dnsCalls.get())
        assertEquals(listOf("[2606:2800:220:1:248:1893:25c8:1946]", "93.184.216.34"), attemptedHosts)
        assertEquals(listOf(Proxy.NO_PROXY, Proxy.NO_PROXY), observedProxies)
        assertEquals("dualstack.example.test:8080", capturedHostHeader.get())
        assertEquals(3_800, secondConnRef.get().connectTimeout)
        assertEquals(3_800, secondConnRef.get().readTimeout)
    }

    @Test
    fun readBoundedHttpRespectsUnifiedTimeoutBudgetAndCancelAcrossMultipleAddresses() {
        // 1) Exhausting the unified timeout budget stops attempting remaining validated addresses
        val fakeNowMs = AtomicLong(10_000L)
        val timeoutAttempts = mutableListOf<String>()
        val timeoutConfig = OnDeviceWebAndSearchTools.HttpRequestConfig(
            resolveHost = {
                arrayOf(
                    InetAddress.getByName("93.184.216.34"),
                    InetAddress.getByName("93.184.216.35"),
                    InetAddress.getByName("93.184.216.36"),
                )
            },
            openConnection = { pinnedUrl, _ ->
                timeoutAttempts.add(pinnedUrl.host)
                fakeNowMs.addAndGet(1_100L)
                throw ConnectException("slow connect failure")
            },
            nowMs = { fakeNowMs.get() },
        )
        val timeoutFailure = runCatching {
            OnDeviceWebAndSearchTools.readBoundedHttp(
                rawUrl = "http://budget.example.test/",
                timeoutMs = 1_000,
                config = timeoutConfig,
            )
        }.exceptionOrNull()
        assertTrue("Expected SocketTimeoutException when budget exhausted, got $timeoutFailure", timeoutFailure is SocketTimeoutException)
        assertEquals(listOf("93.184.216.34"), timeoutAttempts)

        // 2) Cancellation during first address failure stops before attempting the second address
        val cancelled = AtomicBoolean(false)
        val cancelAttempts = mutableListOf<String>()
        val cancelDnsCalls = AtomicInteger(0)
        val cancelConfig = OnDeviceWebAndSearchTools.HttpRequestConfig(
            resolveHost = {
                cancelDnsCalls.incrementAndGet()
                arrayOf(
                    InetAddress.getByName("93.184.216.34"),
                    InetAddress.getByName("93.184.216.35"),
                )
            },
            openConnection = { pinnedUrl, _ ->
                cancelAttempts.add(pinnedUrl.host)
                cancelled.set(true)
                throw ConnectException("aborted during connect")
            },
        )
        val (cancelStatus, _, cancelErr) = OnDeviceWebAndSearchTools.readBoundedHttp(
            rawUrl = "http://cancel-multi.example.test/",
            timeoutMs = 5_000,
            isCancelled = { cancelled.get() },
            config = cancelConfig,
        )
        assertEquals(-1, cancelStatus)
        assertEquals("Request cancelled.", cancelErr)
        assertEquals(1, cancelDnsCalls.get())
        assertEquals(listOf("93.184.216.34"), cancelAttempts)
    }

    @Test
    fun ipPinnedHttpsMultiAddressFailoverPreservesSniAndHostnameVerification() {
        val tempDir = createTempDirectory("osmat-tls-multi-addr").toFile()
        try {
            val sslContext = createSelfSignedSslContext(tempDir, "multi.example.test")
            val serverSocket = (sslContext.serverSocketFactory.createServerSocket(0, 4, InetAddress.getByName("127.0.0.1")) as SSLServerSocket)
            val observedSniNames = mutableListOf<String?>()
            val expectedConnections = 2
            val serverDone = CountDownLatch(expectedConnections)
            val serverThread = Thread {
                serverSocket.use { srv ->
                    repeat(expectedConnections) {
                        runCatching {
                            val sock = srv.accept() as SSLSocket
                            sock.use { s ->
                                s.startHandshake()
                                val session = s.session as? ExtendedSSLSession
                                val sni = session?.requestedServerNames
                                    ?.filterIsInstance<SNIHostName>()
                                    ?.firstOrNull()
                                    ?.asciiName
                                synchronized(observedSniNames) { observedSniNames.add(sni) }
                                val reader = BufferedReader(InputStreamReader(s.inputStream, StandardCharsets.UTF_8))
                                while (true) {
                                    val line = reader.readLine() ?: break
                                    if (line.isEmpty()) break
                                }
                                val body = "TLS Failover OK"
                                val resp = "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n$body"
                                s.outputStream.write(resp.toByteArray(StandardCharsets.UTF_8))
                                s.outputStream.flush()
                            }
                        }
                        serverDone.countDown()
                    }
                }
            }.apply { isDaemon = true; start() }

            val attemptedHosts = mutableListOf<String>()
            val config = OnDeviceWebAndSearchTools.HttpRequestConfig(
                resolveHost = {
                    arrayOf(
                        InetAddress.getByName("93.184.216.34"),
                        InetAddress.getByName("93.184.216.35"),
                    )
                },
                openConnection = { pinnedUrl, proxy ->
                    assertEquals(Proxy.NO_PROXY, proxy)
                    attemptedHosts.add(pinnedUrl.host)
                    if (pinnedUrl.host == "93.184.216.34") {
                        throw ConnectException("primary edge unreachable")
                    }
                    URL("https", "127.0.0.1", serverSocket.localPort, pinnedUrl.file)
                        .openConnection(Proxy.NO_PROXY) as HttpURLConnection
                },
                baseSslSocketFactory = { sslContext.socketFactory },
                baseHostnameVerifier = HttpsURLConnection.getDefaultHostnameVerifier(),
            )

            // Matching hostname fails over from .34 to .35 and succeeds with SNI = multi.example.test
            val (okStatus, _, okBody) = OnDeviceWebAndSearchTools.readBoundedHttp(
                rawUrl = "https://multi.example.test/tls-failover",
                timeoutMs = 5_000,
                config = config,
            )
            assertEquals(200, okStatus)
            assertEquals("TLS Failover OK", okBody)
            assertEquals(listOf("93.184.216.34", "93.184.216.35"), attemptedHosts)

            // Mismatched hostname still fails verification even after failing over to the second address
            val mismatchResult = runCatching {
                OnDeviceWebAndSearchTools.readBoundedHttp(
                    rawUrl = "https://wrong.example.test/tls-failover-mismatch",
                    timeoutMs = 5_000,
                    config = config,
                )
            }
            assertTrue("Expected mismatched certificate hostname to fail after failover", mismatchResult.isFailure)

            serverDone.await(5, TimeUnit.SECONDS)
            serverThread.join(3_000)
            synchronized(observedSniNames) {
                assertTrue("Expected server to observe SNI multi.example.test, got $observedSniNames", observedSniNames.contains("multi.example.test"))
            }
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun readBoundedHttpRevalidatesAndBlocksRedirectToPrivateIp() {
        val server = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        val serverThread = Thread {
            server.use { srv ->
                val sock = srv.accept()
                sock.use { s ->
                    val reader = BufferedReader(InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8))
                    while (true) {
                        val line = reader.readLine() ?: break
                        if (line.isEmpty()) break
                    }
                    val resp = "HTTP/1.1 302 Found\r\nLocation: /second-hop\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    s.getOutputStream().write(resp.toByteArray(StandardCharsets.UTF_8))
                    s.getOutputStream().flush()
                }
            }
        }.apply { isDaemon = true; start() }

        val dnsCalls = AtomicInteger(0)
        val openCalls = AtomicInteger(0)
        val config = OnDeviceWebAndSearchTools.HttpRequestConfig(
            resolveHost = {
                if (dnsCalls.incrementAndGet() == 1) {
                    arrayOf(InetAddress.getByName("93.184.216.34"))
                } else {
                    arrayOf(InetAddress.getByName("127.0.0.1"))
                }
            },
            openConnection = { pinnedUrl, _ ->
                openCalls.incrementAndGet()
                URL(pinnedUrl.protocol, "127.0.0.1", server.localPort, pinnedUrl.file)
                    .openConnection(Proxy.NO_PROXY) as HttpURLConnection
            },
        )

        val (status, _, err) = OnDeviceWebAndSearchTools.readBoundedHttp(
            rawUrl = "http://rebind.example.test/start",
            timeoutMs = 5_000,
            config = config,
        )
        serverThread.join(3_000)

        assertEquals(-1, status)
        assertTrue(err.contains("private, loopback, or reserved", ignoreCase = true))
        assertEquals(2, dnsCalls.get())
        assertEquals(1, openCalls.get())
    }

    @Test
    fun ipPinnedHttpsSendsOriginalSniAndEnforcesHostnameVerification() {
        val tempDir = createTempDirectory("osmat-tls-sni-test").toFile()
        try {
            val sslContext = createSelfSignedSslContext(tempDir, "pinned.example.test")
            val serverSocket = (sslContext.serverSocketFactory.createServerSocket(0, 4, InetAddress.getByName("127.0.0.1")) as SSLServerSocket)
            val observedSniNames = mutableListOf<String?>()
            val expectedConnections = 2
            val serverDone = CountDownLatch(expectedConnections)
            val serverThread = Thread {
                serverSocket.use { srv ->
                    repeat(expectedConnections) {
                        runCatching {
                            val sock = srv.accept() as SSLSocket
                            sock.use { s ->
                                s.startHandshake()
                                val session = s.session as? ExtendedSSLSession
                                val sni = session?.requestedServerNames
                                    ?.filterIsInstance<SNIHostName>()
                                    ?.firstOrNull()
                                    ?.asciiName
                                synchronized(observedSniNames) { observedSniNames.add(sni) }
                                val reader = BufferedReader(InputStreamReader(s.inputStream, StandardCharsets.UTF_8))
                                while (true) {
                                    val line = reader.readLine() ?: break
                                    if (line.isEmpty()) break
                                }
                                val body = "TLS SNI OK"
                                val resp = "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n$body"
                                s.outputStream.write(resp.toByteArray(StandardCharsets.UTF_8))
                                s.outputStream.flush()
                            }
                        }
                        serverDone.countDown()
                    }
                }
            }.apply { isDaemon = true; start() }

            val config = OnDeviceWebAndSearchTools.HttpRequestConfig(
                resolveHost = { arrayOf(InetAddress.getByName("93.184.216.34")) },
                openConnection = { pinnedUrl, proxy ->
                    assertEquals("93.184.216.34", pinnedUrl.host)
                    assertEquals(Proxy.NO_PROXY, proxy)
                    URL("https", "127.0.0.1", serverSocket.localPort, pinnedUrl.file)
                        .openConnection(Proxy.NO_PROXY) as HttpURLConnection
                },
                baseSslSocketFactory = { sslContext.socketFactory },
                baseHostnameVerifier = HttpsURLConnection.getDefaultHostnameVerifier(),
            )

            // 1) Matching hostname succeeds and sends original hostname in TLS SNI
            val (okStatus, _, okBody) = OnDeviceWebAndSearchTools.readBoundedHttp(
                rawUrl = "https://pinned.example.test/tls-ok",
                timeoutMs = 5_000,
                config = config,
            )
            assertEquals(200, okStatus)
            assertEquals("TLS SNI OK", okBody)

            // 2) Mismatched hostname fails certificate hostname verification
            val mismatchResult = runCatching {
                OnDeviceWebAndSearchTools.readBoundedHttp(
                    rawUrl = "https://wrong.example.test/tls-mismatch",
                    timeoutMs = 5_000,
                    config = config,
                )
            }
            assertTrue("Expected mismatched certificate hostname to fail", mismatchResult.isFailure)

            serverDone.await(5, TimeUnit.SECONDS)
            serverThread.join(3_000)
            synchronized(observedSniNames) {
                assertTrue("Expected server to observe SNI pinned.example.test, got $observedSniNames", observedSniNames.contains("pinned.example.test"))
            }
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun executeWebFetchAndWebSearchDisconnectSlowSocketAndClearAbortHookOnCancel() {
        val executor = Executors.newSingleThreadExecutor()
        try {
            verifyAbortDisconnectsSlowSocket(executor, isSearch = false)
            verifyAbortDisconnectsSlowSocket(executor, isSearch = true)
        } finally {
            executor.shutdownNow()
        }
    }

    @Test
    fun trickledResponseBodyStopsAtTotalDeadline() {
        val server = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        val serverThread = Thread {
            runCatching {
                server.accept().use { s ->
                    val reader = BufferedReader(InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8))
                    while (!reader.readLine().isNullOrEmpty()) Unit
                    val out = s.getOutputStream()
                    out.write("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 60\r\n\r\n".toByteArray(StandardCharsets.UTF_8))
                    repeat(60) {
                        out.write('x'.code)
                        out.flush()
                        Thread.sleep(50)
                    }
                }
            }
        }.apply { isDaemon = true; start() }
        val config = OnDeviceWebAndSearchTools.HttpRequestConfig(
            resolveHost = { arrayOf(InetAddress.getByName("93.184.216.34")) },
            openConnection = { pinnedUrl, _ ->
                URL(pinnedUrl.protocol, "127.0.0.1", server.localPort, pinnedUrl.file)
                    .openConnection(Proxy.NO_PROXY) as HttpURLConnection
            },
        )

        val error = server.use {
            runCatching {
                OnDeviceWebAndSearchTools.readBoundedHttp("http://trickle.example.test/", timeoutMs = 500, config = config)
            }.exceptionOrNull()
        }
        serverThread.join(5_000)

        assertTrue("Expected timeout, got: $error", error is java.net.SocketTimeoutException)
    }

    @Test
    fun abortStopsBeforeFollowingFurtherRedirects() {
        val server = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        val cancelled = AtomicBoolean(false)
        val serverThread = Thread {
            server.use { srv ->
                val sock = srv.accept()
                sock.use { s ->
                    val reader = BufferedReader(InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8))
                    while (true) {
                        val line = reader.readLine() ?: break
                        if (line.isEmpty()) break
                    }
                    // Cancel right as hop 0 responds with a redirect
                    cancelled.set(true)
                    val resp = "HTTP/1.1 302 Found\r\nLocation: /hop-2\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    s.getOutputStream().write(resp.toByteArray(StandardCharsets.UTF_8))
                    s.getOutputStream().flush()
                }
            }
        }.apply { isDaemon = true; start() }

        val dnsCalls = AtomicInteger(0)
        val openCalls = AtomicInteger(0)
        val hookStates = mutableListOf<Boolean>()
        val config = OnDeviceWebAndSearchTools.HttpRequestConfig(
            resolveHost = {
                dnsCalls.incrementAndGet()
                arrayOf(InetAddress.getByName("93.184.216.34"))
            },
            openConnection = { pinnedUrl, _ ->
                openCalls.incrementAndGet()
                URL(pinnedUrl.protocol, "127.0.0.1", server.localPort, pinnedUrl.file)
                    .openConnection(Proxy.NO_PROXY) as HttpURLConnection
            },
        )

        val (ok, rawJson) = OnDeviceWebAndSearchTools.executeWebFetchInternal(
            args = buildJsonObject { put("url", "http://redirect.example.test/hop-1") },
            isCancelled = { cancelled.get() },
            onAbortableConnection = { hook -> synchronized(hookStates) { hookStates.add(hook != null) } },
            config = config,
        )
        serverThread.join(3_000)

        assertFalse(ok)
        assertTrue(rawJson.contains("Request cancelled"))
        assertEquals(1, dnsCalls.get())
        assertEquals(1, openCalls.get())
        assertEquals(listOf(true, false), hookStates)
    }

    @Test
    fun executeOnDeviceToolForwardsCancellationToWebFetchAndWebSearch() = runBlocking {
        val tempDir = createTempDirectory("osmat-web-cancel-forward").toFile()
        try {
            val configStore = SecureConfigStore(SecretKeySpec(ByteArray(32) { it.toByte() }, "AES"), storageDir = tempDir)
            val posixShell = EmbeddedPosixShell(File(tempDir, "ws").apply { mkdirs() })
            val deps = OnDeviceAgentHelpers.ToolRuntimeDeps(
                configStore = configStore,
                posixShell = posixShell,
                shizukuExecutor = null,
                nowPlayingController = null,
                magpieClient = null,
                dovetClient = null,
                crossDeviceBridge = null,
            )

            val (fetchOk, fetchJson) = OnDeviceAgentHelpers.executeOnDeviceTool(
                deps = deps,
                name = "web_fetch",
                args = buildJsonObject { put("url", "https://example.com/") },
                sessionId = "s_cancel",
                onTodoUpdated = {},
                onShellDelta = { _, _ -> },
                onActiveProcess = null,
                isCancelled = { true },
                onAbortableConnection = {},
            )
            assertFalse(fetchOk)
            assertEquals("Request cancelled.", Json.parseToJsonElement(fetchJson).jsonObject["error"]?.jsonPrimitive?.content)

            val (searchOk, searchJson) = OnDeviceAgentHelpers.executeOnDeviceTool(
                deps = deps,
                name = "web_search",
                args = buildJsonObject { put("query", "osmat") },
                sessionId = "s_cancel",
                onTodoUpdated = {},
                onShellDelta = { _, _ -> },
                onActiveProcess = null,
                isCancelled = { true },
                onAbortableConnection = {},
            )
            assertFalse(searchOk)
            assertEquals("Request cancelled.", Json.parseToJsonElement(searchJson).jsonObject["error"]?.jsonPrimitive?.content)
        } finally {
            tempDir.deleteRecursively()
        }
    }

    private fun verifyAbortDisconnectsSlowSocket(
        executor: java.util.concurrent.ExecutorService,
        isSearch: Boolean,
    ) {
        val server = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        val accepted = CountDownLatch(1)
        val releaseServer = CountDownLatch(1)
        val serverThread = Thread {
            server.use { srv ->
                runCatching {
                    val sock = srv.accept()
                    sock.use { s ->
                        BufferedReader(InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8)).readLine()
                        accepted.countDown()
                        releaseServer.await(5, TimeUnit.SECONDS)
                    }
                }
            }
        }.apply { isDaemon = true; start() }

        val cancelled = AtomicBoolean(false)
        val registeredHook = AtomicReference<(() -> Unit)?>(null)
        val hookRegisteredLatch = CountDownLatch(1)
        val hookClearedLatch = CountDownLatch(1)
        val config = OnDeviceWebAndSearchTools.HttpRequestConfig(
            resolveHost = { arrayOf(InetAddress.getByName("93.184.216.34")) },
            openConnection = { pinnedUrl, _ ->
                URL("http", "127.0.0.1", server.localPort, pinnedUrl.file)
                    .openConnection(Proxy.NO_PROXY) as HttpURLConnection
            },
        )

        val startedAt = System.nanoTime()
        val future = executor.submit<Pair<Boolean, String>> {
            val onAbort: ((() -> Unit)?) -> Unit = { hook ->
                if (hook != null) {
                    registeredHook.set(hook)
                    hookRegisteredLatch.countDown()
                } else {
                    registeredHook.set(null)
                    hookClearedLatch.countDown()
                }
            }
            if (isSearch) {
                OnDeviceWebAndSearchTools.executeWebSearchInternal(
                    args = buildJsonObject { put("query", "slow-server") },
                    isCancelled = { cancelled.get() },
                    onAbortableConnection = onAbort,
                    config = config,
                )
            } else {
                OnDeviceWebAndSearchTools.executeWebFetchInternal(
                    args = buildJsonObject { put("url", "http://slow.example.test/hang") },
                    isCancelled = { cancelled.get() },
                    onAbortableConnection = onAbort,
                    config = config,
                )
            }
        }

        assertTrue("Expected abort hook registration", hookRegisteredLatch.await(3, TimeUnit.SECONDS))
        assertTrue("Expected slow server accept", accepted.await(3, TimeUnit.SECONDS))
        cancelled.set(true)
        registeredHook.get()?.invoke()

        val (ok, json) = future.get(3, TimeUnit.SECONDS)
        val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startedAt)
        releaseServer.countDown()
        serverThread.join(3_000)

        assertFalse(ok)
        assertTrue("Expected cancellation error, got: $json", json.contains("Request cancelled"))
        assertTrue("Expected abort hook to be cleared in finally", hookClearedLatch.await(2, TimeUnit.SECONDS))
        assertNull(registeredHook.get())
        assertTrue("Expected prompt abort (< 3000ms), took ${elapsedMs}ms", elapsedMs < 3_000L)
    }

    private fun createSelfSignedSslContext(tempDir: File, dnsName: String): SSLContext {
        val keystoreFile = File(tempDir, "test-sni.p12")
        val password = "changeit"
        val keytoolPath = File(System.getProperty("java.home"), "bin/keytool").absolutePath
        val proc = ProcessBuilder(
            keytoolPath,
            "-genkeypair",
            "-alias", "test",
            "-keyalg", "RSA",
            "-keysize", "2048",
            "-validity", "2",
            "-storetype", "PKCS12",
            "-keystore", keystoreFile.absolutePath,
            "-storepass", password,
            "-keypass", password,
            "-dname", "CN=$dnsName",
            "-ext", "SAN=dns:$dnsName",
        ).redirectErrorStream(true).start()
        val output = proc.inputStream.bufferedReader().readText()
        val exitCode = proc.waitFor()
        assertEquals("keytool failed: $output", 0, exitCode)

        val ks = KeyStore.getInstance("PKCS12")
        keystoreFile.inputStream().use { ks.load(it, password.toCharArray()) }
        val kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply {
            init(ks, password.toCharArray())
        }
        val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply {
            init(ks)
        }
        return SSLContext.getInstance("TLS").apply {
            init(kmf.keyManagers, tmf.trustManagers, null)
        }
    }
}
