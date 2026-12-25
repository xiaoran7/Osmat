package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.security.SecureConfigStore
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import kotlin.concurrent.thread
import kotlinx.serialization.json.Json
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Author: Tanner */
class DesktopStreamProxyTest {
    private val path = "/v3/remote/runners/desk/desktop/stream"

    /** Proxies one response and returns the upstream request head with the bytes the WebView gets. */
    private fun relay(contentType: String, body: ByteArray): Pair<String, ByteArray> {
        val root = Files.createTempDirectory("osmat-desktop-stream-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(root, "store"))
        val server = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        val head = StringBuilder()
        val upstream = thread(isDaemon = true) {
            server.accept().use { sock ->
                val reader = sock.getInputStream().bufferedReader(StandardCharsets.UTF_8)
                generateSequence { reader.readLine() }.takeWhile { it.isNotEmpty() }.forEach { head.appendLine(it) }
                sock.getOutputStream().apply {
                    write("HTTP/1.1 200 OK\r\nContent-Type: $contentType\r\nConnection: close\r\n\r\n".toByteArray())
                    write(body)
                    flush()
                }
            }
        }
        try {
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.localPort}", token = "ah-tok")
            val out = ByteArrayOutputStream()
            AgentHubGatewayClient(store, Json).proxySseStream("fps=60&osmat_token=x", null, out, "127.0.0.1", 4391, path)
            upstream.join(2_000)
            return head.toString() to out.toByteArray()
        } finally {
            server.close()
            root.deleteRecursively()
        }
    }

    @Test
    fun relaysBinaryVideoUnchanged() {
        val video = ByteArray(200_000) { it.toByte() }
        val (head, response) = relay("application/octet-stream", video)
        assertTrue(head, head.startsWith("GET $path?fps=60 HTTP/1.1"))
        assertTrue(head, head.contains("Accept: application/octet-stream"))
        val status = String(response, 0, response.size - video.size, StandardCharsets.UTF_8)
        assertTrue(status, status.startsWith("HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\n"))
        assertArrayEquals(video, response.copyOfRange(response.size - video.size, response.size))
    }

    @Test
    fun reportsAGatewayWithoutVideoAsUnsupported() {
        val (_, response) = relay("text/html", "<html></html>".toByteArray())
        val text = String(response, StandardCharsets.UTF_8)
        assertTrue(text, text.startsWith("HTTP/1.1 501 "))
        assertTrue(text, text.contains("\"desktop_stream_unsupported\""))
    }

    @Test
    fun onlyTheStreamRouteIsLongLived() {
        assertTrue(AgentHubGatewayClient.isDesktopStream("GET", path))
        assertFalse(AgentHubGatewayClient.isDesktopStream("POST", "$path/dst_1"))
        assertFalse(AgentHubGatewayClient.isDesktopStream("GET", "$path/dst_1"))
        assertEquals(path, AgentHubGatewayClient.normalizeRemoteV3Path(path))
    }
}
