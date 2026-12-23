package dev.tanner.osmat

import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.RemoteWork
import dev.tanner.osmat.keepalive.RemoteWorkMonitor
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.push.AgentHubFcmPayloadHandler
import dev.tanner.osmat.security.SecureConfigStore
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.URI
import java.nio.charset.StandardCharsets
import java.nio.file.Files

/**
 * Unit & loopback integration tests for Android AgentHub auth mutual exclusion,
 * relay reset generation, and account-switch cleanup across SecureConfigStore,
 * RemoteWorkMonitor, AgentHubFcmPayloadHandler, and LoopbackV2Routes.
 * Author: Tanner
 */
class AuthAccountIsolationTest {

    @Before
    fun setUp() {
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
    }

    @After
    fun tearDown() {
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
    }

    @Test
    fun `SecureConfigStore clears complementary credential even when origin is unchanged`() {
        val tempDir = Files.createTempDirectory("osmat-sec-mutex-").toFile()
        try {
            val store = SecureConfigStore(
                secretKey = SecureConfigStore.generateJvmTestKey(),
                storageDir = tempDir,
            )

            // Save Account A with cookie
            val afterCookie = store.saveAgentHubConfig(
                baseUrl = "https://hub.example.com",
                cookie = "agent_pulse_session=acct_a_cookie",
                cfClientId = "cf-id",
                cfClientSecret = "cf-secret",
            )
            assertEquals("agent_pulse_session=acct_a_cookie", afterCookie.cookie)
            assertEquals("", afterCookie.token)

            // Save Account B with Bearer token on the SAME origin (originChanged == false) -> cookie must be cleared
            val afterToken = store.saveAgentHubConfig(
                baseUrl = "https://hub.example.com",
                token = "acct_b_token",
            )
            assertEquals("acct_b_token", afterToken.token)
            assertEquals("", afterToken.cookie)
            assertEquals("cf-id", afterToken.cfClientId)
            assertEquals("cf-secret", afterToken.cfClientSecret)

            // Save Account C with cookie on the SAME origin (originChanged == false) -> token must be cleared
            val afterSecondCookie = store.saveAgentHubConfig(
                baseUrl = "https://hub.example.com",
                cookie = "agent_pulse_session=acct_c_cookie",
            )
            assertEquals("agent_pulse_session=acct_c_cookie", afterSecondCookie.cookie)
            assertEquals("", afterSecondCookie.token)

            // Standalone CF Access update without auth fields preserves existing cookie
            val afterCfOnly = store.saveAgentHubConfig(
                cfClientId = "cf-id-2",
                cfClientSecret = "cf-secret-2",
            )
            assertEquals("agent_pulse_session=acct_c_cookie", afterCfOnly.cookie)
            assertEquals("", afterCfOnly.token)
            assertEquals("cf-id-2", afterCfOnly.cfClientId)
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun `RemoteWorkMonitor resetForAccountSwitch clears watched work and notifies listener`() {
        var lastVisible: RemoteWork? = null
        val monitor = RemoteWorkMonitor(
            onChange = { lastVisible = it },
            onFinish = { error("Account switch reset must not emit completion alert") },
        )
        val task = RemoteWork(
            runnerId = "pc-1",
            hubSessionId = "hub-1",
            turnId = "turn-1",
            startedAtMs = 100L,
            state = "running",
            start = true,
        )
        monitor.update(task)
        assertTrue(monitor.isWatching(task.overlayId))
        assertEquals(task, lastVisible)

        monitor.resetForAccountSwitch()
        assertFalse(monitor.isWatching(task.overlayId))
        assertTrue(monitor.visibleWork().isEmpty())
        assertNull(lastVisible)
    }

    @Test
    fun `AgentHubFcmPayloadHandler clears dedup cache and tracked intervention notifications on reset`() {
        assertFalse(AgentHubFcmPayloadHandler.shouldDropDuplicate("evt-acct-a", nowMs = 1_000L))
        assertTrue(AgentHubFcmPayloadHandler.shouldDropDuplicate("evt-acct-a", nowMs = 2_000L))

        val approvalId = AgentHubFcmPayloadHandler.approvalNotificationId("ap-1")
        val questionId = AgentHubFcmPayloadHandler.questionNotificationId("q-1")
        AgentHubFcmPayloadHandler.trackActiveInterventionNotification(approvalId)
        AgentHubFcmPayloadHandler.trackActiveInterventionNotification(questionId)

        val cancelled = mutableListOf<Int>()
        val count = AgentHubFcmPayloadHandler.cancelActiveInterventionNotifications { cancelled.add(it) }
        assertEquals(2, count)
        assertEquals(listOf(approvalId, questionId), cancelled)

        AgentHubFcmPayloadHandler.trackActiveInterventionNotification(approvalId)
        AgentHubFcmPayloadHandler.resetForAccountSwitch(null)

        // Dedup cache cleared -> same event_id is no longer dropped
        assertFalse(AgentHubFcmPayloadHandler.shouldDropDuplicate("evt-acct-a", nowMs = 2_500L))
        // Tracked intervention notification IDs cleared
        assertEquals(0, AgentHubFcmPayloadHandler.cancelActiveInterventionNotifications { })
    }

    @Test
    fun `LoopbackV2Routes runs account-switch cleanup on auth change, login, logout, and skips cleanup on CF-only config update`() {
        val tempRoot = Files.createTempDirectory("osmat-loopback-cleanup-").toFile()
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
                        if (h.startsWith("Content-Length:", ignoreCase = true)) {
                            contentLen = h.substringAfter(':').trim().toIntOrNull() ?: 0
                        }
                    }
                    if (contentLen > 0) reader.read(CharArray(contentLen), 0, contentLen)
                    val (status, extraHdr, body) = if (reqLine.startsWith("POST /v1/auth/login ")) {
                        Triple("200 OK", "Set-Cookie: agent_pulse_session=cookie_login_b; Path=/; HttpOnly\r\n", """{"ok":true,"token":"ignored_when_cookie_present"}""")
                    } else {
                        Triple("404 Not Found", "", """{"ok":false}""")
                    }
                    val bytes = body.toByteArray(StandardCharsets.UTF_8)
                    val resp = "HTTP/1.1 $status\r\nContent-Type: application/json\r\n${extraHdr}Content-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
                    sock.getOutputStream().write(resp.toByteArray(StandardCharsets.UTF_8))
                    sock.getOutputStream().write(bytes)
                    sock.getOutputStream().flush()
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

                fun post(path: String, jsonBody: String): Int {
                    val conn = (URI("${server.baseUrl}$path").toURL().openConnection() as HttpURLConnection).apply {
                        requestMethod = "POST"
                        doOutput = true
                        setRequestProperty("Content-Type", "application/json")
                        server.authToken?.let { setRequestProperty("X-Osmat-Token", it) }
                    }
                    conn.outputStream.use { it.write(jsonBody.toByteArray(StandardCharsets.UTF_8)) }
                    return conn.responseCode
                }

                // 1. /v1/config AgentHub auth update clears dedup cache, tracked intervention IDs, and advances relay reset generation
                val gen0 = server.crossDeviceBridge.relayResetGeneration()
                AgentHubFcmPayloadHandler.shouldDropDuplicate("evt-1", nowMs = 1_000L)
                AgentHubFcmPayloadHandler.trackActiveInterventionNotification(20_101)
                assertEquals(200, post("/v1/config", """{"agentHubBaseUrl":"http://127.0.0.1:$gwPort","agentHubToken":"tok-a"}"""))
                assertFalse(AgentHubFcmPayloadHandler.shouldDropDuplicate("evt-1", nowMs = 1_500L))
                assertEquals(0, AgentHubFcmPayloadHandler.cancelActiveInterventionNotifications { })
                val gen1 = server.crossDeviceBridge.relayResetGeneration()
                assertTrue(gen1 > gen0)

                // 1b. /v1/config CF-only update (authOrOriginChanged == false) must NOT clear notifications, dedup, or reset relay
                AgentHubFcmPayloadHandler.shouldDropDuplicate("evt-cf", nowMs = 2_000L)
                AgentHubFcmPayloadHandler.trackActiveInterventionNotification(20_155)
                assertEquals(200, post("/v1/config", """{"agentHubCfClientId":"cf-id-only","agentHubCfClientSecret":"cf-sec-only"}"""))
                assertTrue(AgentHubFcmPayloadHandler.shouldDropDuplicate("evt-cf", nowMs = 2_500L))
                assertEquals(gen1, server.crossDeviceBridge.relayResetGeneration())
                assertEquals(1, AgentHubFcmPayloadHandler.cancelActiveInterventionNotifications { })

                // 2. /v1/agenthub/login clears prior token, dedup cache, tracked intervention IDs, and advances relay generation
                AgentHubFcmPayloadHandler.shouldDropDuplicate("evt-2", nowMs = 1_000L)
                AgentHubFcmPayloadHandler.trackActiveInterventionNotification(20_102)
                assertEquals(200, post("/v1/agenthub/login", """{"baseUrl":"http://127.0.0.1:$gwPort","email":"b@example.com","password":"pw"}"""))
                assertEquals("", store.getAgentHubConfig().token)
                assertEquals("agent_pulse_session=cookie_login_b", store.getAgentHubConfig().cookie)
                assertFalse(AgentHubFcmPayloadHandler.shouldDropDuplicate("evt-2", nowMs = 1_500L))
                assertEquals(0, AgentHubFcmPayloadHandler.cancelActiveInterventionNotifications { })
                val gen2 = server.crossDeviceBridge.relayResetGeneration()
                assertTrue(gen2 > gen1)

                // 3. /v1/agenthub/logout clears credentials, dedup cache, tracked intervention IDs, and advances relay generation
                AgentHubFcmPayloadHandler.shouldDropDuplicate("evt-3", nowMs = 1_000L)
                AgentHubFcmPayloadHandler.trackActiveInterventionNotification(20_103)
                assertEquals(200, post("/v1/agenthub/logout", "{}"))
                assertEquals("", store.getAgentHubConfig().token)
                assertEquals("", store.getAgentHubConfig().cookie)
                assertFalse(AgentHubFcmPayloadHandler.shouldDropDuplicate("evt-3", nowMs = 1_500L))
                assertEquals(0, AgentHubFcmPayloadHandler.cancelActiveInterventionNotifications { })
                assertTrue(server.crossDeviceBridge.relayResetGeneration() > gen2)
            }
        } finally {
            runCatching { mockGateway.close() }
            gwThread.interrupt()
            tempRoot.deleteRecursively()
        }
    }
}
