package dev.tanner.osmat

import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.MobileNodeRelayWorker
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.OnDeviceAgentHelpers
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.keepalive.RemoteWork
import dev.tanner.osmat.keepalive.RemoteWorkMonitor
import dev.tanner.osmat.keepalive.compactPcControlForPersistence
import dev.tanner.osmat.keepalive.sessionContext
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.push.AgentHubFcmPayloadHandler
import dev.tanner.osmat.security.PcSessionContextSupport
import dev.tanner.osmat.security.PcSessionContextSupport.AgentHubAccountScope
import dev.tanner.osmat.security.PcSessionContextSupport.PC_SESSION_AUTH_FP_KEY
import dev.tanner.osmat.security.PcSessionContextSupport.PC_SESSION_ORIGIN_KEY
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SessionStoreSupport
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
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
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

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

    @Test
    fun `MobileNodeRelayWorker drops stale command results when resetForAccountChange increments resetGeneration`() {
        val tempDir = Files.createTempDirectory("osmat-relay-gen-").toFile()
        val postedResults = CopyOnWriteArrayList<String>()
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
                    val bodyBuf = if (contentLen > 0) CharArray(contentLen).also { reader.read(it, 0, contentLen) }.concatToString() else ""
                    if (reqLine.contains("/result")) postedResults.add(bodyBuf)
                    val respBytes = """{"ok":true}""".toByteArray(StandardCharsets.UTF_8)
                    val resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${respBytes.size}\r\nConnection: close\r\n\r\n"
                    sock.getOutputStream().write(resp.toByteArray(StandardCharsets.UTF_8))
                    sock.getOutputStream().write(respBytes)
                    sock.getOutputStream().flush()
                }
            }
        }.apply { isDaemon = true; start() }

        try {
            val store = SecureConfigStore(secretKey = SecureConfigStore.generateJvmTestKey(), storageDir = tempDir)
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:$gwPort", token = "tok-acct-a")
            val client = AgentHubGatewayClient(store)
            val execCount = AtomicInteger(0)
            lateinit var worker: MobileNodeRelayWorker
            worker = MobileNodeRelayWorker(
                nodeId = "phone-gen-test",
                configStore = store,
                agentHubClient = client,
                json = Json { ignoreUnknownKeys = true },
                isRemoteControlAllowed = { true },
                executeCommand = { _, _ ->
                    execCount.incrementAndGet()
                    // Simulate account switch completing while Account A's command is running
                    store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:$gwPort", token = "tok-acct-b")
                    worker.resetForAccountChange()
                    buildJsonObject { put("ok", true); put("secret", "acct-a-output") }
                },
            )

            // 1. Mid-execution account switch must drop postCommandResult()
            val body = """{"command":{"command_id":"cmd-acct-a-1","action":"observe","params":{}}}"""
            assertTrue(worker.handlePollBody(body, inline = true))
            assertEquals(1, execCount.get())
            assertTrue("Stale Account A result must never post after resetForAccountChange", postedResults.isEmpty())

            // 2. Stale expectedGeneration passed to handlePollBody must skip execution and upload
            val oldGen = worker.currentResetGeneration()
            worker.resetForAccountChange()
            assertFalse(worker.handlePollBody("""{"command":{"command_id":"cmd-acct-a-2","action":"observe","params":{}}}""", inline = true, expectedGeneration = oldGen))
            assertEquals(1, execCount.get())
            assertTrue(postedResults.isEmpty())
        } finally {
            runCatching { mockGateway.close() }
            gwThread.interrupt()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun `MobileNodeRelayWorker disconnects active long-poll immediately on resetForAccountChange and deduplicates command_id`() {
        val tempDir = Files.createTempDirectory("osmat-relay-abort-").toFile()
        val firstPollEntered = CountDownLatch(1)
        val secondAccountPollArrived = CountDownLatch(1)
        val pollCount = AtomicInteger(0)
        val postedResults = CopyOnWriteArrayList<String>()
        val mockGateway = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val gwPort = mockGateway.localPort
        val gwThread = Thread {
            while (!mockGateway.isClosed) {
                val client = runCatching { mockGateway.accept() }.getOrNull() ?: break
                Thread {
                    client.use { sock ->
                        val reader = sock.getInputStream().bufferedReader(StandardCharsets.UTF_8)
                        val reqLine = reader.readLine() ?: return@use
                        var contentLen = 0
                        var authHeader = ""
                        while (true) {
                            val h = reader.readLine() ?: break
                            if (h.isEmpty()) break
                            if (h.startsWith("Content-Length:", ignoreCase = true)) {
                                contentLen = h.substringAfter(':').trim().toIntOrNull() ?: 0
                            } else if (h.startsWith("Authorization:", ignoreCase = true)) {
                                authHeader = h.substringAfter(':').trim()
                            }
                        }
                        val bodyBuf = if (contentLen > 0) CharArray(contentLen).also { reader.read(it, 0, contentLen) }.concatToString() else ""
                        if (reqLine.contains("/poll") && pollCount.incrementAndGet() == 1) {
                            firstPollEntered.countDown()
                            // Hold the first long-poll socket open until client disconnects it
                            runCatching { Thread.sleep(15_000L) }
                            return@use
                        }
                        if (reqLine.contains("/poll") && authHeader == "Bearer tok-acct-b") {
                            secondAccountPollArrived.countDown()
                        }
                        if (reqLine.contains("/result")) {
                            postedResults.add(bodyBuf)
                        }
                        val respBytes = """{"ok":true}""".toByteArray(StandardCharsets.UTF_8)
                        val resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${respBytes.size}\r\nConnection: close\r\n\r\n"
                        runCatching {
                            sock.getOutputStream().write(resp.toByteArray(StandardCharsets.UTF_8))
                            sock.getOutputStream().write(respBytes)
                            sock.getOutputStream().flush()
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        try {
            val store = SecureConfigStore(secretKey = SecureConfigStore.generateJvmTestKey(), storageDir = tempDir)
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:$gwPort", token = "tok-acct-a")
            val client = AgentHubGatewayClient(store)
            val execCount = AtomicInteger(0)
            val worker = MobileNodeRelayWorker(
                nodeId = "phone-abort-test",
                configStore = store,
                agentHubClient = client,
                json = Json { ignoreUnknownKeys = true },
                isRemoteControlAllowed = { true },
                executeCommand = { _, _ ->
                    execCount.incrementAndGet()
                    buildJsonObject { put("ok", true) }
                },
            )
            worker.start()
            try {
                assertTrue("First long-poll should start", firstPollEntered.await(3, TimeUnit.SECONDS))
                val switchStartNs = System.nanoTime()
                store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:$gwPort", token = "tok-acct-b")
                worker.resetForAccountChange()
                assertTrue("Account B poll must start quickly after disconnect", secondAccountPollArrived.await(2, TimeUnit.SECONDS))
                val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - switchStartNs)
                assertTrue("Long-poll abort + reconnect should complete under 1000ms (was ${elapsedMs}ms)", elapsedMs < 1_000L)
            } finally {
                worker.stop()
            }

            // Duplicate command_id within the same generation executes at most once
            val dupPayload = """{"command":{"command_id":"cmd-dup-1","action":"observe","params":{}}}"""
            assertTrue(worker.handlePollBody(dupPayload, inline = true))
            assertFalse("Duplicate command_id must be rejected in same generation", worker.handlePollBody(dupPayload, inline = true))
            assertEquals(1, execCount.get())
            assertEquals(1, postedResults.size)

            // Account switch clears dedup cache so new generation can process commands cleanly
            worker.resetForAccountChange()
            assertTrue(worker.handlePollBody(dupPayload, inline = true))
            assertEquals(2, execCount.get())
            assertEquals(2, postedResults.size)
        } finally {
            runCatching { mockGateway.close() }
            gwThread.interrupt()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun `sessionContext and checkpoint replay tag pcSessions and filter mismatched or untagged entries`() {
        val acctA = AgentHubAccountScope.fromConfig(
            SecureConfigStore.AgentHubGatewayConfig(baseUrl = "https://hub.example.com/v3/remote", token = "tok-acct-a"),
        )
        val acctB = AgentHubAccountScope.fromConfig(
            SecureConfigStore.AgentHubGatewayConfig(baseUrl = "https://hub.example.com", token = "tok-acct-b"),
        )
        val acctOtherOrigin = AgentHubAccountScope.fromConfig(
            SecureConfigStore.AgentHubGatewayConfig(baseUrl = "https://other.example.com", token = "tok-acct-a"),
        )
        val loggedOut = AgentHubAccountScope.fromConfig(SecureConfigStore.AgentHubGatewayConfig())

        val taggedToolOutA = PcSessionContextSupport.tagPcControlOutputForAccount(
            """{"runnerId":"pc-a","hubSessionId":"hub-a-1","cursor":12,"state":"running"}""",
            acctA,
        )
        val historyAcctA = listOf(
            SecureConfigStore.StoredSessionMessage("user", "Run build on PC"),
            SecureConfigStore.StoredSessionMessage("tool", taggedToolOutA, toolName = "pc_control"),
        )
        val ctxA = sessionContext(historyAcctA, activeAccount = acctA)
        assertEquals(1, ctxA.pcSessions.size)
        val tagged = ctxA.pcSessions.single()
        assertEquals("https://hub.example.com", tagged[PC_SESSION_ORIGIN_KEY]?.jsonPrimitive?.contentOrNull)
        assertEquals(
            SecureConfigStore.computeAgentHubAuthFingerprint("tok-acct-a", ""),
            tagged[PC_SESSION_AUTH_FP_KEY]?.jsonPrimitive?.contentOrNull,
        )

        val checkpointMsg = SecureConfigStore.StoredSessionMessage(
            role = "compaction",
            content = "Compacted summary",
            keepRecentTurns = 1,
            checkpointContext = ctxA,
        )
        val historyWithCheckpoint = listOf(
            SecureConfigStore.StoredSessionMessage("user", "Run build on PC"),
            checkpointMsg,
            SecureConfigStore.StoredSessionMessage("user", "Follow up"),
        )

        // Same account retains pcSessions during compaction & replay
        assertEquals(1, sessionContext(historyWithCheckpoint, activeAccount = acctA).pcSessions.size)
        val replayedA = OnDeviceAgentHelpers.rehydrateConversation(historyWithCheckpoint, activeAgentHubAccount = acctA)
        val cpTextA = (replayedA.messages.first() as PhoneDirectWireClient.AgentMessage.User).content
        assertTrue(cpTextA.contains("pc_control read_session:"))
        assertTrue(cpTextA.contains("hub-a-1"))

        // Different account on same origin, different origin, or logged out must drop Account A pcSessions
        assertTrue(sessionContext(historyWithCheckpoint, activeAccount = acctB).pcSessions.isEmpty())
        assertTrue(sessionContext(historyWithCheckpoint, activeAccount = acctOtherOrigin).pcSessions.isEmpty())
        assertTrue(sessionContext(historyWithCheckpoint, activeAccount = loggedOut).pcSessions.isEmpty())

        val replayedB = OnDeviceAgentHelpers.rehydrateConversation(historyWithCheckpoint, activeAgentHubAccount = acctB)
        val cpTextB = (replayedB.messages.first() as PhoneDirectWireClient.AgentMessage.User).content
        assertFalse("Account B replay must not include Account A pcSessions", cpTextB.contains("pc_control read_session:"))
        assertFalse(cpTextB.contains("hub-a-1"))
        assertTrue("Local chat summary must remain intact", cpTextB.contains("Compacted summary"))

        // Untagged legacy pcSessions and untagged pc_control tool messages are excluded for both active accounts and logged out
        val legacyUntagged = SecureConfigStore.StoredContext(
            initialRequest = "Legacy task",
            tools = listOf("pc_control"),
            pcSessions = listOf(buildJsonObject {
                put("runnerId", "pc-legacy")
                put("hubSessionId", "hub-legacy")
                put("after", 5)
            }),
        )
        val legacyHistory = listOf(
            SecureConfigStore.StoredSessionMessage("compaction", "Legacy summary", keepRecentTurns = 1, checkpointContext = legacyUntagged),
            SecureConfigStore.StoredSessionMessage(
                "tool",
                """{"runnerId":"pc-legacy","hubSessionId":"hub-legacy-tail","cursor":9,"state":"running"}""",
                toolName = "pc_control",
            ),
        )
        assertTrue(sessionContext(legacyHistory, activeAccount = acctB).pcSessions.isEmpty())
        assertTrue(sessionContext(legacyHistory, activeAccount = loggedOut).pcSessions.isEmpty())
        val replayedLegacyB = OnDeviceAgentHelpers.rehydrateConversation(legacyHistory, activeAgentHubAccount = acctB)
        val legacyTextB = (replayedLegacyB.messages.first() as PhoneDirectWireClient.AgentMessage.User).content
        assertFalse(legacyTextB.contains("hub-legacy"))
        val replayedLegacyOut = OnDeviceAgentHelpers.rehydrateConversation(legacyHistory, activeAgentHubAccount = loggedOut)
        val legacyTextOut = (replayedLegacyOut.messages.first() as PhoneDirectWireClient.AgentMessage.User).content
        assertFalse("Logged-out replay must exclude untagged legacy pcSessions", legacyTextOut.contains("hub-legacy"))
    }

    @Test
    fun `PcSessionContextSupport filters by account before reset cursor folding and 8-session cap during trim`() {
        val acctA = AgentHubAccountScope.fromConfig(
            SecureConfigStore.AgentHubGatewayConfig(baseUrl = "https://hub.example.com", token = "tok-acct-a"),
        )
        val acctB = AgentHubAccountScope.fromConfig(
            SecureConfigStore.AgentHubGatewayConfig(baseUrl = "https://hub.example.com", token = "tok-acct-b"),
        )
        val loggedOut = AgentHubAccountScope.fromConfig(SecureConfigStore.AgentHubGatewayConfig())

        // 1. Account B has 2 idle sessions while Account A has 8 running sessions + 2 untagged legacy running sessions.
        // Filtering BEFORE folding & cap ensures Account A / untagged sessions never evict Account B's sessions.
        val mixedMessages = buildList {
            add(SecureConfigStore.StoredSessionMessage("user", "mixed history"))
            for (i in 1..2) {
                add(
                    SecureConfigStore.StoredSessionMessage(
                        "tool",
                        PcSessionContextSupport.tagPcControlOutputForAccount(
                            """{"runnerId":"pc-b","hubSessionId":"hub-b-$i","cursor":20,"state":"idle"}""",
                            acctB,
                        ),
                        toolName = "pc_control",
                    ),
                )
            }
            for (i in 1..8) {
                add(
                    SecureConfigStore.StoredSessionMessage(
                        "tool",
                        PcSessionContextSupport.tagPcControlOutputForAccount(
                            """{"runnerId":"pc-a","hubSessionId":"hub-a-$i","cursor":30,"state":"running"}""",
                            acctA,
                        ),
                        toolName = "pc_control",
                    ),
                )
            }
            add(
                SecureConfigStore.StoredSessionMessage(
                    "tool",
                    """{"runnerId":"pc-legacy","hubSessionId":"hub-untagged","cursor":50,"state":"running"}""",
                    toolName = "pc_control",
                ),
            )
            // Account B reset: true cursor drops from 20 -> 3; Account A reset: true on same hub must be ignored for B
            add(
                SecureConfigStore.StoredSessionMessage(
                    "tool",
                    PcSessionContextSupport.tagPcControlOutputForAccount(
                        """{"runnerId":"pc-b","hubSessionId":"hub-b-1","cursor":3,"reset":true,"state":"idle"}""",
                        acctB,
                    ),
                    toolName = "pc_control",
                ),
            )
            add(
                SecureConfigStore.StoredSessionMessage(
                    "tool",
                    PcSessionContextSupport.tagPcControlOutputForAccount(
                        """{"runnerId":"pc-b","hubSessionId":"hub-b-1","cursor":99,"reset":true,"state":"running"}""",
                        acctA,
                    ),
                    toolName = "pc_control",
                ),
            )
            // Filler turns to force 160-message trim folding
            for (i in 1..60) {
                add(SecureConfigStore.StoredSessionMessage("user", "u-$i"))
                add(SecureConfigStore.StoredSessionMessage("assistant", "a-$i"))
                add(SecureConfigStore.StoredSessionMessage("assistant", "n-$i"))
            }
        }

        val trimmedB = SessionStoreSupport.trimMessagesAtTurnBoundary(mixedMessages, maxMessages = 160, activeAccount = acctB)
        assertEquals("compaction", trimmedB.first().role)
        val foldedB = sessionContext(trimmedB, activeAccount = acctB).pcSessions
        assertEquals(2, foldedB.size)
        val byHub = foldedB.associateBy { it["hubSessionId"]?.jsonPrimitive?.contentOrNull }
        assertEquals("3", byHub["hub-b-1"]?.get("after")?.jsonPrimitive?.contentOrNull)
        assertEquals("20", byHub["hub-b-2"]?.get("after")?.jsonPrimitive?.contentOrNull)
        assertEquals(acctB.authFingerprint, byHub["hub-b-1"]?.get(PC_SESSION_AUTH_FP_KEY)?.jsonPrimitive?.contentOrNull)

        // When logged out, trim must not fold any old-account or untagged pc_control entries into a compaction anchor
        val trimmedLoggedOut = SessionStoreSupport.trimMessagesAtTurnBoundary(mixedMessages, maxMessages = 160, activeAccount = loggedOut)
        assertTrue(sessionContext(trimmedLoggedOut, activeAccount = loggedOut).pcSessions.isEmpty())

        // Oversized pc_control persistence preserves account tags alongside reset: true
        val giantTagged = PcSessionContextSupport.tagPcControlOutputForAccount(
            buildJsonObject {
                put("ok", true)
                put("runnerId", "pc-b")
                put("hubSessionId", "hub-b-1")
                put("cursor", 3)
                put("reset", true)
                put("replies", JsonArray(listOf(buildJsonObject {
                    put("cursor", 3)
                    put("text", "X".repeat(20_000))
                })))
            }.toString(),
            acctB,
        )
        val compacted = compactPcControlForPersistence(giantTagged, 16_000)
        val parsed = Json.parseToJsonElement(compacted).jsonObject
        assertEquals(true, parsed["reset"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(acctB.origin, parsed[PC_SESSION_ORIGIN_KEY]?.jsonPrimitive?.contentOrNull)
        assertEquals(acctB.authFingerprint, parsed[PC_SESSION_AUTH_FP_KEY]?.jsonPrimitive?.contentOrNull)
    }

    @Test
    fun `logout aborts in-flight long-poll, drops in-flight command results, and stops polling while logged out`() {
        val tempDir = Files.createTempDirectory("osmat-logout-inflight-").toFile()
        val pollEntered = CountDownLatch(1)
        val postLogoutRequests = AtomicInteger(0)
        val loggedOutFlag = AtomicBoolean(false)
        val mockGateway = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val gwPort = mockGateway.localPort
        val gwThread = Thread {
            while (!mockGateway.isClosed) {
                val client = runCatching { mockGateway.accept() }.getOrNull() ?: break
                Thread {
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
                        if (loggedOutFlag.get()) {
                            postLogoutRequests.incrementAndGet()
                        }
                        if (reqLine.contains("/poll")) {
                            pollEntered.countDown()
                            runCatching { Thread.sleep(15_000L) }
                            return@use
                        }
                        val respBytes = """{"ok":true}""".toByteArray(StandardCharsets.UTF_8)
                        val resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${respBytes.size}\r\nConnection: close\r\n\r\n"
                        runCatching {
                            sock.getOutputStream().write(resp.toByteArray(StandardCharsets.UTF_8))
                            sock.getOutputStream().write(respBytes)
                            sock.getOutputStream().flush()
                        }
                    }
                }.apply { isDaemon = true; start() }
            }
        }.apply { isDaemon = true; start() }

        try {
            val store = SecureConfigStore(secretKey = SecureConfigStore.generateJvmTestKey(), storageDir = tempDir)
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:$gwPort", token = "tok-acct-a")
            val client = AgentHubGatewayClient(store)
            lateinit var worker: MobileNodeRelayWorker
            worker = MobileNodeRelayWorker(
                nodeId = "phone-logout-test",
                configStore = store,
                agentHubClient = client,
                json = Json { ignoreUnknownKeys = true },
                isRemoteControlAllowed = { true },
                executeCommand = { _, _ ->
                    // Logout completes while command is executing in-flight
                    client.logout()
                    loggedOutFlag.set(true)
                    worker.resetForAccountChange()
                    buildJsonObject { put("ok", true); put("leaked", "must-not-post") }
                },
            )
            worker.start()
            try {
                assertTrue("In-flight long-poll should connect", pollEntered.await(3, TimeUnit.SECONDS))
                // Execute an in-flight command whose completion happens after logout + resetForAccountChange
                assertTrue(worker.handlePollBody("""{"command":{"command_id":"cmd-logout-1","action":"observe","params":{}}}""", inline = true))
                // Allow worker loop time to wake and observe cleared auth
                Thread.sleep(300L)
                assertEquals("No heartbeat, poll, or result may be sent after logout", 0, postLogoutRequests.get())
            } finally {
                worker.stop()
            }

            // In-flight pc_control output tagged with pre-logout Account A is excluded once logged out
            val preLogoutScope = AgentHubAccountScope.fromConfig(
                SecureConfigStore.AgentHubGatewayConfig(baseUrl = "http://127.0.0.1:$gwPort", token = "tok-acct-a"),
            )
            val postLogoutScope = AgentHubAccountScope.fromConfig(store.getAgentHubConfig())
            assertFalse(postLogoutScope.isConfigured)
            val inFlightPcOut = PcSessionContextSupport.tagPcControlOutputForAccount(
                """{"runnerId":"pc-a","hubSessionId":"hub-inflight","cursor":7,"state":"running"}""",
                preLogoutScope,
            )
            val afterLogoutHistory = listOf(
                SecureConfigStore.StoredSessionMessage("user", "check pc"),
                SecureConfigStore.StoredSessionMessage("tool", inFlightPcOut, toolName = "pc_control"),
            )
            assertTrue(sessionContext(afterLogoutHistory, activeAccount = postLogoutScope).pcSessions.isEmpty())
        } finally {
            runCatching { mockGateway.close() }
            gwThread.interrupt()
            tempDir.deleteRecursively()
        }
    }
}
