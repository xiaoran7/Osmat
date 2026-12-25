package dev.tanner.osmat

import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.OsmatKeepAliveService
import dev.tanner.osmat.keepalive.WebViewRecoveryHelper
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.nio.file.Files

/**
 * JVM unit tests covering direct WebView recovery fallback HTML rendering,
 * retry bridge origin validation, and idempotent loopback server restart recovery.
 *
 * Author: Tanner
 */
class LoopbackRecoveryFallbackTest {

    @Test
    fun fallbackHtmlRendersVersionEscapingAndRetryBridgeControl() {
        val html = WebViewRecoveryHelper.buildFallbackHtml("2.10.7")
        assertTrue(html.contains("Osmat Edge v2.10.7"))
        assertTrue(html.contains("id='osmat-retry-btn'"))
        assertTrue(html.contains("OsmatAndroidBridge.retryWorkbenchLoad()"))
        assertEquals("http://127.0.0.1/", WebViewRecoveryHelper.FALLBACK_BASE_URL)

        val escaped = WebViewRecoveryHelper.buildFallbackHtml("2.10.7<img src=x onerror=\"alert('x')\"&>")
        assertFalse(escaped.contains("<img"))
        assertTrue(escaped.contains("&lt;img"))
        assertTrue(escaped.contains("&quot;alert(&#39;x&#39;)&quot;&amp;&gt;"))
    }

    @Test
    fun retryOriginValidationAllowsFallbackAndActiveLoopbackAndBlocksExternalOrigins() {
        // Fallback origin allowed when loopback is not yet loaded (boundPort == 0 or already recovered)
        assertTrue(
            WebViewRecoveryHelper.isRetryAllowedOrigin(
                currentUrl = WebViewRecoveryHelper.FALLBACK_BASE_URL,
                loadedLoopbackPort = 0,
                boundPort = 0,
            ),
        )
        assertTrue(
            WebViewRecoveryHelper.isRetryAllowedOrigin(
                currentUrl = WebViewRecoveryHelper.FALLBACK_BASE_URL,
                loadedLoopbackPort = 0,
                boundPort = 4391,
            ),
        )

        // Active loopback workbench origin allowed
        assertTrue(
            WebViewRecoveryHelper.isRetryAllowedOrigin(
                currentUrl = "http://127.0.0.1:4391/index.html?osmat_token=abc",
                loadedLoopbackPort = 4391,
                boundPort = 4391,
            ),
        )

        // Fallback origin rejected once a real loopback port is already loaded
        assertFalse(
            WebViewRecoveryHelper.isRetryAllowedOrigin(
                currentUrl = WebViewRecoveryHelper.FALLBACK_BASE_URL,
                loadedLoopbackPort = 4391,
                boundPort = 4391,
            ),
        )

        // Untrusted / external origins rejected
        assertFalse(WebViewRecoveryHelper.isRetryAllowedOrigin("https://evil.example/", loadedLoopbackPort = 0, boundPort = 0))
        assertFalse(WebViewRecoveryHelper.isRetryAllowedOrigin("http://127.0.0.1:9999/index.html", loadedLoopbackPort = 0, boundPort = 4391))
        assertFalse(WebViewRecoveryHelper.isRetryAllowedOrigin("about:blank", loadedLoopbackPort = 0, boundPort = 0))
        assertFalse(WebViewRecoveryHelper.isRetryAllowedOrigin(null, loadedLoopbackPort = 0, boundPort = 0))
        assertFalse(WebViewRecoveryHelper.isRetryAllowedOrigin("   ", loadedLoopbackPort = 0, boundPort = 0))
    }

    @Test
    fun ensureLoopbackServerStartedIsIdempotentAndRecoversAfterStop() {
        assertEquals(0, OsmatKeepAliveService.ensureLoopbackServerStarted(null))

        val tempRoot = Files.createTempDirectory("osmat-loopback-recovery-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        try {
            LoopbackControlServer(
                requestedPort = 0,
                assetLoader = { null },
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                authToken = "recovery-token",
            ).use { server ->
                assertEquals(0, server.boundPort)

                // First start binds an ephemeral port
                val firstPort = OsmatKeepAliveService.ensureLoopbackServerStarted(server)
                assertTrue("Expected bound port > 0", firstPort > 0)
                assertEquals(firstPort, server.boundPort)
                assertEquals(200, fetchHealthStatus(firstPort))

                // Second call is idempotent and returns the same port without rebinding
                val samePort = OsmatKeepAliveService.ensureLoopbackServerStarted(server)
                assertEquals(firstPort, samePort)

                // Simulate failed/stopped socket leaving boundPort == 0, then recover via ensureLoopbackServerStarted
                server.stop()
                assertEquals(0, server.boundPort)

                val recoveredPort = OsmatKeepAliveService.ensureLoopbackServerStarted(server)
                assertTrue("Expected recovered port > 0", recoveredPort > 0)
                assertEquals(recoveredPort, server.boundPort)
                assertEquals(200, fetchHealthStatus(recoveredPort))
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun loopbackStartFallsBackToEphemeralPortWhenRequestedPortIsOccupied() {
        val tempRoot = Files.createTempDirectory("osmat-loopback-occupied-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        try {
            ServerSocket(0, 8, InetAddress.getByName(LoopbackControlServer.LOOPBACK_HOST)).use { blocker ->
                val occupiedPort = blocker.localPort
                LoopbackControlServer(
                    requestedPort = occupiedPort,
                    assetLoader = { null },
                    configStore = store,
                    posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                    authToken = "occupied-token",
                ).use { server ->
                    val fallbackPort = OsmatKeepAliveService.ensureLoopbackServerStarted(server)
                    assertTrue("Expected fallback port > 0", fallbackPort > 0)
                    assertTrue("Expected fallback port != occupiedPort", fallbackPort != occupiedPort)
                    assertEquals(200, fetchHealthStatus(fallbackPort))
                }
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun surfaceRecoveryPlanAlwaysRecreatesAndShowsFallbackWhenRendererDiesUnderThrottle() {
        // First crash: auto-recover and recreate
        val first = WebViewRecoveryHelper.planSurfaceRecovery(
            nowMs = 10_000L,
            lastRecoveryAtMs = 0L,
            consecutiveRecoveries = 0,
            recreateRequested = true,
            rendererGone = true,
        )
        assertEquals(WebViewRecoveryHelper.SurfaceRecoveryMode.AUTO_RECOVER, first.mode)
        assertTrue(first.recreateWebView)
        assertEquals(1, first.nextConsecutiveRecoveries)
        assertEquals(10_000L, first.nextLastRecoveryAtMs)

        // Second renderer crash within 2.5s cooldown: still recreate dead WebView and render fallback
        val cooldownCrash = WebViewRecoveryHelper.planSurfaceRecovery(
            nowMs = 11_000L,
            lastRecoveryAtMs = 10_000L,
            consecutiveRecoveries = 1,
            recreateRequested = true,
            rendererGone = true,
        )
        assertEquals(WebViewRecoveryHelper.SurfaceRecoveryMode.FALLBACK_ONLY, cooldownCrash.mode)
        assertTrue(cooldownCrash.recreateWebView)
        assertEquals(1, cooldownCrash.nextConsecutiveRecoveries)
        assertEquals(10_000L, cooldownCrash.nextLastRecoveryAtMs)

        // Fifth renderer crash within 120s budget window: still recreate dead WebView and render fallback
        val budgetExhaustedCrash = WebViewRecoveryHelper.planSurfaceRecovery(
            nowMs = 50_000L,
            lastRecoveryAtMs = 10_000L,
            consecutiveRecoveries = WebViewRecoveryHelper.MAX_CONSECUTIVE_RECOVERIES,
            recreateRequested = false,
            rendererGone = true,
        )
        assertEquals(WebViewRecoveryHelper.SurfaceRecoveryMode.FALLBACK_ONLY, budgetExhaustedCrash.mode)
        assertTrue(budgetExhaustedCrash.recreateWebView)
        assertEquals(WebViewRecoveryHelper.MAX_CONSECUTIVE_RECOVERIES, budgetExhaustedCrash.nextConsecutiveRecoveries)

        // Throttled non-renderer-gone probe (e.g. onResume probe) skips cleanly
        val throttledProbe = WebViewRecoveryHelper.planSurfaceRecovery(
            nowMs = 11_000L,
            lastRecoveryAtMs = 10_000L,
            consecutiveRecoveries = 1,
            recreateRequested = true,
            rendererGone = false,
        )
        assertEquals(WebViewRecoveryHelper.SurfaceRecoveryMode.SKIP, throttledProbe.mode)
        assertFalse(throttledProbe.recreateWebView)
    }

    @Test
    fun liveLoopbackTargetRequiresPositivePortAndNonBlankToken() {
        val valid = WebViewRecoveryHelper.resolveLiveLoopbackTarget(4391, "  tok_live_123  ")
        assertNotNull(valid)
        assertEquals(4391, valid!!.port)
        assertEquals("tok_live_123", valid.token)
        assertEquals("http://127.0.0.1:4391/index.html?osmat_token=tok_live_123", valid.buildBootUrl())

        // Reject null/zero/negative ports and null/blank tokens
        assertNull(WebViewRecoveryHelper.resolveLiveLoopbackTarget(null, "tok_live_123"))
        assertNull(WebViewRecoveryHelper.resolveLiveLoopbackTarget(0, "tok_live_123"))
        assertNull(WebViewRecoveryHelper.resolveLiveLoopbackTarget(-1, "tok_live_123"))
        assertNull(WebViewRecoveryHelper.resolveLiveLoopbackTarget(4391, null))
        assertNull(WebViewRecoveryHelper.resolveLiveLoopbackTarget(4391, ""))
        assertNull(WebViewRecoveryHelper.resolveLiveLoopbackTarget(4391, "   "))
    }

    @Test
    fun loopbackRecoveryDecisionRejectsStalePortAndTriggersRebindOrRestart() {
        // Bound service with live port and non-blank token loads authenticated loopback target
        val live = WebViewRecoveryHelper.resolveLoopbackRecoveryDecision(
            serviceBound = true,
            hasService = true,
            boundPort = 4391,
            loopbackToken = "live-token",
        )
        assertEquals(WebViewRecoveryHelper.LoopbackRecoveryAction.LOAD_LIVE_TARGET, live.action)
        assertEquals(4391, live.target?.port)
        assertEquals("live-token", live.target?.token)

        // Unbound service (service == null) renders fallback immediately and rebinds service
        val unbound = WebViewRecoveryHelper.resolveLoopbackRecoveryDecision(
            serviceBound = false,
            hasService = false,
            boundPort = null,
            loopbackToken = null,
        )
        assertEquals(WebViewRecoveryHelper.LoopbackRecoveryAction.RENDER_FALLBACK_AND_BIND_SERVICE, unbound.action)
        assertNull(unbound.target)

        // Bound service with boundPort == 0 renders fallback and restarts loopback server off UI thread
        val stoppedServer = WebViewRecoveryHelper.resolveLoopbackRecoveryDecision(
            serviceBound = true,
            hasService = true,
            boundPort = 0,
            loopbackToken = "live-token",
        )
        assertEquals(WebViewRecoveryHelper.LoopbackRecoveryAction.RENDER_FALLBACK_AND_RESTART_SERVER, stoppedServer.action)
        assertNull(stoppedServer.target)

        // Bound service with live port but blank token refuses unauthenticated navigation
        val blankToken = WebViewRecoveryHelper.resolveLoopbackRecoveryDecision(
            serviceBound = true,
            hasService = true,
            boundPort = 4391,
            loopbackToken = "   ",
        )
        assertEquals(WebViewRecoveryHelper.LoopbackRecoveryAction.RENDER_FALLBACK_ONLY, blankToken.action)
        assertNull(blankToken.target)
    }

    @Test
    fun packagedWebAssetInterceptionRequiresLiveBoundPortAndBlocksApiOrTraversal() {
        // Never serve assets with 200 OK on DEFAULT_PORT when no live boundPort is active
        assertFalse(
            WebViewRecoveryHelper.shouldInterceptPackagedWebAsset(
                method = "GET",
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = LoopbackControlServer.DEFAULT_PORT,
                rawPath = "/index.html",
                liveBoundPort = 0,
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.shouldInterceptPackagedWebAsset(
                method = "GET",
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = LoopbackControlServer.DEFAULT_PORT,
                rawPath = "/index.html",
                liveBoundPort = null,
            ),
        )

        // Serves GET packaged assets on the live boundPort
        assertTrue(
            WebViewRecoveryHelper.shouldInterceptPackagedWebAsset(
                method = "GET",
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = 45123,
                rawPath = "/index.html",
                liveBoundPort = 45123,
            ),
        )
        assertTrue(
            WebViewRecoveryHelper.shouldInterceptPackagedWebAsset(
                method = "GET",
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = 45123,
                rawPath = "/assets/app.js",
                liveBoundPort = 45123,
            ),
        )

        // Rejects mismatched ports, non-GET, API routes, and path traversal
        assertFalse(
            WebViewRecoveryHelper.shouldInterceptPackagedWebAsset(
                method = "GET",
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = LoopbackControlServer.DEFAULT_PORT,
                rawPath = "/index.html",
                liveBoundPort = 45123,
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.shouldInterceptPackagedWebAsset(
                method = "POST",
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = 45123,
                rawPath = "/index.html",
                liveBoundPort = 45123,
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.shouldInterceptPackagedWebAsset(
                method = "GET",
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = 45123,
                rawPath = "/v1/health",
                liveBoundPort = 45123,
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.shouldInterceptPackagedWebAsset(
                method = "GET",
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = 45123,
                rawPath = "/v3/remote/runners",
                liveBoundPort = 45123,
            ),
        )
        assertFalse(
            WebViewRecoveryHelper.shouldInterceptPackagedWebAsset(
                method = "GET",
                scheme = "http",
                host = LoopbackControlServer.LOOPBACK_HOST,
                port = 45123,
                rawPath = "/../secret.txt",
                liveBoundPort = 45123,
            ),
        )
    }

    private fun fetchHealthStatus(port: Int): Int {
        Socket(LoopbackControlServer.LOOPBACK_HOST, port).use { socket ->
            socket.soTimeout = 3_000
            val req = "GET /v1/health HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nConnection: close\r\n\r\n"
            socket.getOutputStream().write(req.toByteArray(StandardCharsets.UTF_8))
            socket.getOutputStream().flush()
            val statusLine = BufferedReader(InputStreamReader(socket.getInputStream(), StandardCharsets.UTF_8)).readLine()
                ?: error("Empty HTTP response from loopback health endpoint")
            return statusLine.split(" ").getOrNull(1)?.toIntOrNull()
                ?: error("Malformed HTTP status line: $statusLine")
        }
    }
}
