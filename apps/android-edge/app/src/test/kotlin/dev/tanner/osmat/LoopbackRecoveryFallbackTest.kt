package dev.tanner.osmat

import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.OsmatKeepAliveService
import dev.tanner.osmat.keepalive.WebViewRecoveryHelper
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
