package dev.tanner.osmat

import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.OsmatKeepAliveService
import dev.tanner.osmat.keepalive.OsmatNotificationHelper
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.push.AgentHubFcmPayloadHandler
import dev.tanner.osmat.security.SecureConfigStore
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Unit and loopback integration tests verifying that AgentHub account switch and logout
 * cancel all AgentHub notifications (interventions, FCM reply/desktop_idle/error, and
 * locally polled `ah:` alerts) while sparing standalone local and keep-alive notifications.
 *
 * Author: Tanner
 */
class AgentHubAccountSwitchNotificationCleanupTest {

    @Before
    fun setUp() {
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
    }

    @After
    fun tearDown() {
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
    }

    @Test
    fun `shouldCancelAgentHubAccountNotification matches ah prefix and interventions and rejects keepalive or local sessions`() {
        val fcmId = AgentHubFcmPayloadHandler.NOTIF_ID_BASE + 111
        val localAlertId = OsmatNotificationHelper.LOCAL_ALERT_NOTIF_ID_BASE + 333

        // Intervention alerts (with or without ah: session ID)
        assertTrue(AgentHubFcmPayloadHandler.shouldCancelAgentHubAccountNotification(fcmId, "ah:pc-1::hub-1", true))
        assertTrue(AgentHubFcmPayloadHandler.shouldCancelAgentHubAccountNotification(fcmId, null, true))

        // Non-intervention AgentHub alerts (reply, desktop_idle, error, local ah: completion)
        assertTrue(AgentHubFcmPayloadHandler.shouldCancelAgentHubAccountNotification(fcmId, "ah:pc-1::hub-1", false))
        assertTrue(AgentHubFcmPayloadHandler.shouldCancelAgentHubAccountNotification(fcmId, "ah::hub-2", false))
        assertTrue(AgentHubFcmPayloadHandler.shouldCancelAgentHubAccountNotification(localAlertId, "  ah:pc-2::hub-3  ", false))

        // Keep-alive foreground service notification must never be canceled
        assertFalse(
            AgentHubFcmPayloadHandler.shouldCancelAgentHubAccountNotification(
                OsmatKeepAliveService.NOTIFICATION_ID,
                "ah:pc-1::hub-1",
                true,
            ),
        )
        assertFalse(
            AgentHubFcmPayloadHandler.shouldCancelAgentHubAccountNotification(
                OsmatKeepAliveService.NOTIFICATION_ID,
                "ah:pc-1::hub-1",
                false,
            ),
        )

        // Standalone local Osmat notifications, native non-ah: pushes, blank, and null session IDs are preserved
        assertFalse(AgentHubFcmPayloadHandler.shouldCancelAgentHubAccountNotification(localAlertId, "sess_local_1", false))
        assertFalse(AgentHubFcmPayloadHandler.shouldCancelAgentHubAccountNotification(fcmId, "native_session_9", false))
        assertFalse(AgentHubFcmPayloadHandler.shouldCancelAgentHubAccountNotification(localAlertId, "", false))
        assertFalse(AgentHubFcmPayloadHandler.shouldCancelAgentHubAccountNotification(localAlertId, "   ", false))
        assertFalse(AgentHubFcmPayloadHandler.shouldCancelAgentHubAccountNotification(localAlertId, null, false))
    }

    @Test
    fun `cancelActiveAgentHubNotifications clears intervention, FCM reply-idle-error, and local ah alerts while preserving local and keepalive notifications`() {
        val approvalId = AgentHubFcmPayloadHandler.approvalNotificationId("ap-acct-a")
        val replyId = AgentHubFcmPayloadHandler.notificationIdForKey("evt:reply-a")
        val idleId = AgentHubFcmPayloadHandler.notificationIdForKey("evt:idle-a")
        val errorId = AgentHubFcmPayloadHandler.notificationIdForKey("evt:error-a")
        val localAhId = OsmatNotificationHelper.LOCAL_ALERT_NOTIF_ID_BASE + 333
        val localStandaloneId = OsmatNotificationHelper.LOCAL_ALERT_NOTIF_ID_BASE + 444
        val nativePushId = AgentHubFcmPayloadHandler.NOTIF_ID_BASE + 555

        // Track in-memory IDs as posted by FCM and OsmatNotificationHelper
        AgentHubFcmPayloadHandler.trackActiveInterventionNotification(approvalId)
        AgentHubFcmPayloadHandler.trackActiveAgentHubNotification(approvalId)
        AgentHubFcmPayloadHandler.trackActiveAgentHubNotification(replyId)
        AgentHubFcmPayloadHandler.trackActiveAgentHubNotification(idleId)
        AgentHubFcmPayloadHandler.trackActiveAgentHubNotification(errorId)
        AgentHubFcmPayloadHandler.trackActiveAgentHubNotification(localAhId)
        // Guard: keepalive ID must be ignored even if passed directly
        AgentHubFcmPayloadHandler.trackActiveAgentHubNotification(OsmatKeepAliveService.NOTIFICATION_ID)

        val activeShade = listOf(
            AgentHubFcmPayloadHandler.ActiveNotificationEntry(approvalId, null, "ah:pc-1::hub-1", isIntervention = true),
            AgentHubFcmPayloadHandler.ActiveNotificationEntry(replyId, null, "ah:pc-1::hub-1", isIntervention = false),
            AgentHubFcmPayloadHandler.ActiveNotificationEntry(idleId, null, "ah:pc-1::hub-1", isIntervention = false),
            AgentHubFcmPayloadHandler.ActiveNotificationEntry(errorId, null, "ah::hub-2", isIntervention = false),
            AgentHubFcmPayloadHandler.ActiveNotificationEntry(localAhId, null, "ah:pc-1::hub-1", isIntervention = false),
            AgentHubFcmPayloadHandler.ActiveNotificationEntry(localStandaloneId, null, "sess_local_1", isIntervention = false),
            AgentHubFcmPayloadHandler.ActiveNotificationEntry(nativePushId, null, "native_session_9", isIntervention = false),
            AgentHubFcmPayloadHandler.ActiveNotificationEntry(
                OsmatKeepAliveService.NOTIFICATION_ID,
                null,
                null,
                isIntervention = false,
            ),
        )

        val canceledIds = LinkedHashSet<Int>()
        val canceledCount = AgentHubFcmPayloadHandler.cancelActiveAgentHubNotifications(
            cancelById = { canceledIds.add(it) },
            cancelByTagAndId = { _, id -> canceledIds.add(id) },
            activeNotifications = { activeShade },
        )

        assertEquals(5, canceledCount)
        assertEquals(setOf(approvalId, replyId, idleId, errorId, localAhId), canceledIds)
        assertFalse(canceledIds.contains(localStandaloneId))
        assertFalse(canceledIds.contains(nativePushId))
        assertFalse(canceledIds.contains(OsmatKeepAliveService.NOTIFICATION_ID))

        // Both tracked sets are now empty
        assertEquals(0, AgentHubFcmPayloadHandler.cancelActiveInterventionNotifications { })
        assertEquals(0, AgentHubFcmPayloadHandler.cancelActiveAgentHubNotifications(cancelById = { }))
    }

    @Test
    fun `activeNotifications scan clears surviving AgentHub alerts after process restart when tracked sets are empty`() {
        val survivingApprovalId = 200_111
        val survivingReplyId = 200_222
        val survivingLocalAhId = 100_333
        val survivingLocalId = 100_444

        // Simulate cold process restart: in-memory tracked sets are completely empty
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()

        val activeShade = listOf(
            AgentHubFcmPayloadHandler.ActiveNotificationEntry(survivingApprovalId, "tag-ap", "ah:pc-1::hub-1", isIntervention = true),
            AgentHubFcmPayloadHandler.ActiveNotificationEntry(survivingReplyId, null, "ah:pc-1::hub-1", isIntervention = false),
            AgentHubFcmPayloadHandler.ActiveNotificationEntry(survivingLocalAhId, null, "ah:pc-1::hub-1", isIntervention = false),
            AgentHubFcmPayloadHandler.ActiveNotificationEntry(survivingLocalId, null, "sess_standalone", isIntervention = false),
            AgentHubFcmPayloadHandler.ActiveNotificationEntry(
                OsmatKeepAliveService.NOTIFICATION_ID,
                null,
                "ah:pc-1::hub-1",
                isIntervention = true,
            ),
        )

        val canceledTagPairs = mutableListOf<Pair<String?, Int>>()
        val count = AgentHubFcmPayloadHandler.cancelActiveAgentHubNotifications(
            cancelById = { error("No in-memory tracked IDs should be canceled after restart") },
            cancelByTagAndId = { tag, id -> canceledTagPairs.add(tag to id) },
            activeNotifications = { activeShade },
        )

        assertEquals(3, count)
        assertEquals(
            listOf("tag-ap" to survivingApprovalId, null to survivingReplyId, null to survivingLocalAhId),
            canceledTagPairs,
        )
    }

    @Test
    fun `tracked AgentHub notification set is bounded and resetForAccountSwitch clears all tracked alerts`() {
        for (i in 1..200) {
            AgentHubFcmPayloadHandler.trackActiveAgentHubNotification(200_000 + i)
        }
        val drained = mutableListOf<Int>()
        val count = AgentHubFcmPayloadHandler.cancelActiveAgentHubNotifications(cancelById = { drained.add(it) })
        assertEquals(128, count)
        assertEquals(200_073, drained.first())
        assertEquals(200_200, drained.last())

        // resetForAccountSwitch(null) clears both tracked intervention and tracked AgentHub sets
        AgentHubFcmPayloadHandler.trackActiveInterventionNotification(200_111)
        AgentHubFcmPayloadHandler.trackActiveAgentHubNotification(200_222)
        AgentHubFcmPayloadHandler.trackActiveAgentHubNotification(100_333)
        AgentHubFcmPayloadHandler.resetForAccountSwitch(null)

        assertEquals(0, AgentHubFcmPayloadHandler.cancelActiveInterventionNotifications { })
        assertEquals(0, AgentHubFcmPayloadHandler.cancelActiveAgentHubNotifications(cancelById = { }))
    }

    @Test
    fun `LoopbackV2Routes clears all AgentHub notifications on account switch and logout while preserving them on CF-only updates and failed logins`() {
        val tempRoot = Files.createTempDirectory("osmat-loopback-notif-cleanup-").toFile()
        val failNextLogin = AtomicBoolean(false)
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
                    val (status, extraHdr, body) = when {
                        reqLine.startsWith("POST /v1/auth/login ") && failNextLogin.get() ->
                            Triple("401 Unauthorized", "", """{"ok":false,"error":"invalid_credentials"}""")
                        reqLine.startsWith("POST /v1/auth/login ") ->
                            Triple(
                                "200 OK",
                                "Set-Cookie: agent_pulse_session=cookie_acct_b; Path=/; HttpOnly\r\n",
                                """{"ok":true}""",
                            )
                        else -> Triple("404 Not Found", "", """{"ok":false}""")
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

                fun seedAllAgentHubAlerts() {
                    AgentHubFcmPayloadHandler.trackActiveInterventionNotification(200_111)
                    AgentHubFcmPayloadHandler.trackActiveAgentHubNotification(200_111)
                    AgentHubFcmPayloadHandler.trackActiveAgentHubNotification(200_222)
                    AgentHubFcmPayloadHandler.trackActiveAgentHubNotification(100_333)
                }

                // 1. /v1/config auth change clears intervention, FCM reply, and local ah: alerts
                seedAllAgentHubAlerts()
                assertEquals(200, post("/v1/config", """{"agentHubBaseUrl":"http://127.0.0.1:$gwPort","agentHubToken":"tok-a"}"""))
                assertEquals(0, AgentHubFcmPayloadHandler.cancelActiveAgentHubNotifications(cancelById = { }))

                // 2. CF-only /v1/config update preserves all tracked AgentHub alerts
                seedAllAgentHubAlerts()
                assertEquals(200, post("/v1/config", """{"agentHubCfClientId":"cf-id","agentHubCfClientSecret":"cf-sec"}"""))
                val keptAfterCf = mutableSetOf<Int>()
                assertEquals(3, AgentHubFcmPayloadHandler.cancelActiveAgentHubNotifications(cancelById = { keptAfterCf.add(it) }))
                assertEquals(setOf(200_111, 200_222, 100_333), keptAfterCf)

                // 3. Failed /v1/agenthub/login (401) must NOT clear tracked AgentHub alerts
                seedAllAgentHubAlerts()
                failNextLogin.set(true)
                assertEquals(401, post("/v1/agenthub/login", """{"baseUrl":"http://127.0.0.1:$gwPort","email":"bad@example.com","password":"wrong"}"""))
                val keptAfterFailedLogin = mutableSetOf<Int>()
                assertEquals(3, AgentHubFcmPayloadHandler.cancelActiveAgentHubNotifications(cancelById = { keptAfterFailedLogin.add(it) }))
                assertEquals(setOf(200_111, 200_222, 100_333), keptAfterFailedLogin)

                // 4. Successful /v1/agenthub/login clears all tracked AgentHub alerts
                seedAllAgentHubAlerts()
                failNextLogin.set(false)
                assertEquals(200, post("/v1/agenthub/login", """{"baseUrl":"http://127.0.0.1:$gwPort","email":"b@example.com","password":"pw"}"""))
                assertEquals(0, AgentHubFcmPayloadHandler.cancelActiveAgentHubNotifications(cancelById = { }))

                // 5. /v1/agenthub/logout clears all tracked AgentHub alerts
                seedAllAgentHubAlerts()
                assertEquals(200, post("/v1/agenthub/logout", "{}"))
                assertEquals(0, AgentHubFcmPayloadHandler.cancelActiveAgentHubNotifications(cancelById = { }))
            }
        } finally {
            runCatching { mockGateway.close() }
            gwThread.interrupt()
            tempRoot.deleteRecursively()
        }
    }
}
