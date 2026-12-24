package dev.tanner.osmat

import android.content.Context
import android.content.ContextWrapper
import android.content.SharedPreferences
import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.RemoteWork
import dev.tanner.osmat.keepalive.RemoteWorkMonitor
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.privilege.ShizukuBinderManager
import dev.tanner.osmat.privilege.ShizukuController
import dev.tanner.osmat.privilege.ShizukuStepExecutor
import dev.tanner.osmat.push.AgentHubFcmPayloadHandler
import dev.tanner.osmat.push.OsmatPushManager
import dev.tanner.osmat.security.SecureConfigStore
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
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
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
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
        OsmatPushManager.resetAgentHubSyncState()
    }

    @After
    fun tearDown() {
        AgentHubFcmPayloadHandler.clearDedupCacheForTest()
        OsmatPushManager.resetAgentHubSyncState()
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
    fun `LoopbackV2Routes unregisters prior FCM token on config swap, login switch, and logout, skips on failed login, and re-registers on return to Account A`() {
        data class UnregisterCall(val authHeader: String?, val cookieHeader: String?, val body: String)
        val unregisters = Collections.synchronizedList(mutableListOf<UnregisterCall>())
        val tempRoot = Files.createTempDirectory("osmat-fcm-switch-").toFile()
        val mockGateway = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val gwPort = mockGateway.localPort
        val gwThread = Thread {
            while (!mockGateway.isClosed) {
                val client = runCatching { mockGateway.accept() }.getOrNull() ?: break
                client.use { sock ->
                    val reader = sock.getInputStream().bufferedReader(StandardCharsets.UTF_8)
                    val reqLine = reader.readLine() ?: return@use
                    val headers = LinkedHashMap<String, String>()
                    var contentLen = 0
                    while (true) {
                        val h = reader.readLine() ?: break
                        if (h.isEmpty()) break
                        val idx = h.indexOf(':')
                        if (idx > 0) {
                            val k = h.substring(0, idx).trim().lowercase()
                            val v = h.substring(idx + 1).trim()
                            headers[k] = v
                            if (k == "content-length") contentLen = v.toIntOrNull() ?: 0
                        }
                    }
                    val reqBody = if (contentLen > 0) {
                        val buf = CharArray(contentLen)
                        var read = 0
                        while (read < contentLen) {
                            val n = reader.read(buf, read, contentLen - read)
                            if (n <= 0) break
                            read += n
                        }
                        String(buf, 0, read)
                    } else {
                        ""
                    }
                    val (status, extraHdr, body) = when {
                        reqLine.startsWith("POST /v3/remote/push/fcm/unregister ") -> {
                            unregisters.add(UnregisterCall(headers["authorization"], headers["cookie"], reqBody))
                            Triple("200 OK", "", """{"ok":true,"removed":true,"registered_devices":0}""")
                        }
                        reqLine.startsWith("POST /v1/auth/login ") && reqBody.contains("bad-pw") -> {
                            Triple("401 Unauthorized", "", """{"ok":false,"error":"invalid_credentials"}""")
                        }
                        reqLine.startsWith("POST /v1/auth/login ") && reqBody.contains("b@example.com") -> {
                            Triple("200 OK", "Set-Cookie: agent_pulse_session=cookie_acct_b; Path=/; HttpOnly\r\n", """{"ok":true}""")
                        }
                        reqLine.startsWith("POST /v1/auth/login ") && reqBody.contains("a@example.com") -> {
                            Triple("200 OK", "Set-Cookie: agent_pulse_session=cookie_acct_a; Path=/; HttpOnly\r\n", """{"ok":true}""")
                        }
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

        val prefs = InMemorySharedPreferences()
        prefs.edit()
            .putString("fcm_token", "fcm-device-token-1")
            .putBoolean("agenthub_fcm_sync_enabled", true)
            .apply()
        val testCtx = TestPrefsContext(prefs)
        val store = SecureConfigStore(
            secretKey = SecureConfigStore.generateJvmTestKey(),
            storageDir = File(tempRoot, "store"),
        )
        try {
            val shizukuManager = ShizukuBinderManager(context = null, controller = ShizukuController())
            val posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws"), shizukuManager = shizukuManager)
            val shizukuExecutor = ShizukuStepExecutor(testCtx, shizukuManager)
            LoopbackControlServer(
                context = testCtx,
                requestedPort = 0,
                configStore = store,
                shizukuManager = shizukuManager,
                posixShell = posixShell,
                shizukuExecutor = shizukuExecutor,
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

                // 1. Seed Account A via /v1/config (no prior credentials -> 0 unregister calls)
                assertEquals(200, post("/v1/config", """{"agentHubBaseUrl":"http://127.0.0.1:$gwPort","agentHubToken":"tok-acct-a"}"""))
                assertEquals(0, unregisters.size)

                // Simulate native FCM registration on Account A
                val regCalls = AtomicInteger(0)
                assertTrue(
                    OsmatPushManager.syncTokenToAgentHubNow(
                        enabled = true,
                        cfg = store.getAgentHubConfig(),
                        token = "fcm-device-token-1",
                        force = false,
                    ) {
                        regCalls.incrementAndGet()
                        AgentHubGatewayClient.GatewayCallResult(true, 200, """{"ok":true}""")
                    },
                )
                assertEquals(1, regCalls.get())
                assertNotNull(OsmatPushManager.lastSyncedAgentHubFingerprintForTest())

                // 2. /v1/config auth swap -> unregisters prior Account A token, resets sync state, preserves agentHubFcmSyncEnabled
                assertEquals(200, post("/v1/config", """{"agentHubBaseUrl":"http://127.0.0.1:$gwPort","agentHubToken":"tok-acct-a2"}"""))
                assertEquals(1, unregisters.size)
                assertEquals("Bearer tok-acct-a", unregisters[0].authHeader)
                assertTrue(unregisters[0].body.contains("fcm-device-token-1"))
                assertTrue(OsmatPushManager.isAgentHubFcmSyncEnabled(testCtx))
                assertNull(OsmatPushManager.lastSyncedAgentHubFingerprintForTest())

                // 3. Failed /v1/agenthub/login -> must NOT unregister active account and must keep tok-acct-a2 intact
                assertEquals(401, post("/v1/agenthub/login", """{"baseUrl":"http://127.0.0.1:$gwPort","email":"b@example.com","password":"bad-pw"}"""))
                assertEquals(1, unregisters.size)
                assertEquals("tok-acct-a2", store.getAgentHubConfig().token)

                // 4. Successful /v1/agenthub/login to Account B -> unregisters prior tok-acct-a2, preserves sync enabled
                assertEquals(200, post("/v1/agenthub/login", """{"baseUrl":"http://127.0.0.1:$gwPort","email":"b@example.com","password":"ok"}"""))
                assertEquals(2, unregisters.size)
                assertEquals("Bearer tok-acct-a2", unregisters[1].authHeader)
                assertEquals("agent_pulse_session=cookie_acct_b", store.getAgentHubConfig().cookie)
                assertTrue(OsmatPushManager.isAgentHubFcmSyncEnabled(testCtx))

                // 5. /v1/agenthub/logout -> unregisters Account B cookie, preserves agentHubFcmSyncEnabled
                assertEquals(200, post("/v1/agenthub/logout", "{}"))
                assertEquals(3, unregisters.size)
                assertNull(unregisters[2].authHeader)
                assertEquals("agent_pulse_session=cookie_acct_b", unregisters[2].cookieHeader)
                assertEquals("", store.getAgentHubConfig().cookie)
                assertTrue(OsmatPushManager.isAgentHubFcmSyncEnabled(testCtx))

                // 6. Return to Account A (same original credentials) -> re-registers immediately without stale fingerprint skip
                assertEquals(200, post("/v1/config", """{"agentHubBaseUrl":"http://127.0.0.1:$gwPort","agentHubToken":"tok-acct-a"}"""))
                assertTrue(
                    OsmatPushManager.syncTokenToAgentHubNow(
                        enabled = true,
                        cfg = store.getAgentHubConfig(),
                        token = "fcm-device-token-1",
                        force = false,
                    ) {
                        regCalls.incrementAndGet()
                        AgentHubGatewayClient.GatewayCallResult(true, 200, """{"ok":true}""")
                    },
                )
                assertEquals(2, regCalls.get())
            }
        } finally {
            runCatching { mockGateway.close() }
            gwThread.interrupt()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun `best-effort unregister completes within bounded timeout when gateway stalls or is unreachable`() {
        val stalledGateway = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))
        val accepted = CountDownLatch(1)
        val release = CountDownLatch(1)
        val stallThread = Thread {
            runCatching {
                stalledGateway.accept().use {
                    accepted.countDown()
                    release.await(10, TimeUnit.SECONDS)
                }
            }
        }.apply { isDaemon = true; start() }

        try {
            val stalledCfg = SecureConfigStore.AgentHubGatewayConfig(
                baseUrl = "http://127.0.0.1:${stalledGateway.localPort}",
                token = "tok-stalled",
            )
            val startMs = System.currentTimeMillis()
            val ok = OsmatPushManager.unregisterTokenFromAgentHubBestEffort(
                previousConfig = stalledCfg,
                fcmToken = "fcm-token-timeout",
                connectTimeoutMs = 400,
                readTimeoutMs = 400,
            )
            val elapsedMs = System.currentTimeMillis() - startMs
            assertFalse(ok)
            assertTrue("Expected stalled unregister to connect", accepted.await(1, TimeUnit.SECONDS))
            assertTrue("Unregister must complete within bounded timeout (was ${elapsedMs}ms)", elapsedMs < 2_000L)
        } finally {
            release.countDown()
            runCatching { stalledGateway.close() }
            stallThread.interrupt()
        }
    }

    @Test
    fun `OsmatPushManager generation guard blocks stale in-flight sync from overwriting fingerprint after reset and deduplicates concurrent identical syncs`() {
        val cfgA = SecureConfigStore.AgentHubGatewayConfig(
            baseUrl = "http://127.0.0.1:4391",
            token = "tok-a",
        )
        val entered = CountDownLatch(1)
        val proceed = CountDownLatch(1)
        val calls = AtomicInteger(0)

        val staleThread = Thread {
            OsmatPushManager.syncTokenToAgentHubNow(
                enabled = true,
                cfg = cfgA,
                token = "fcm-tok-1",
                force = false,
            ) {
                calls.incrementAndGet()
                entered.countDown()
                proceed.await(5, TimeUnit.SECONDS)
                AgentHubGatewayClient.GatewayCallResult(true, 200, """{"ok":true}""")
            }
        }
        staleThread.start()
        assertTrue(entered.await(2, TimeUnit.SECONDS))

        // Concurrent non-forced call with identical fingerprint in same generation is deduplicated by single-flight guard
        assertFalse(
            OsmatPushManager.syncTokenToAgentHubNow(
                enabled = true,
                cfg = cfgA,
                token = "fcm-tok-1",
                force = false,
            ) {
                calls.incrementAndGet()
                AgentHubGatewayClient.GatewayCallResult(true, 200, """{"ok":true}""")
            },
        )
        assertEquals(1, calls.get())

        // Account switch resets sync state and increments generation while staleThread is still in flight
        val genBefore = OsmatPushManager.agentHubSyncGenerationForTest()
        val genAfter = OsmatPushManager.resetAgentHubSyncState()
        assertTrue(genAfter > genBefore)

        // Release staleThread -> its 200 OK must NOT write lastSyncedAgentHubFingerprint
        proceed.countDown()
        staleThread.join(2_000L)
        assertNull(OsmatPushManager.lastSyncedAgentHubFingerprintForTest())

        // Subsequent sync for Account A in the new generation succeeds and records fingerprint
        assertTrue(
            OsmatPushManager.syncTokenToAgentHubNow(
                enabled = true,
                cfg = cfgA,
                token = "fcm-tok-1",
                force = false,
            ) {
                calls.incrementAndGet()
                AgentHubGatewayClient.GatewayCallResult(true, 200, """{"ok":true}""")
            },
        )
        assertEquals(2, calls.get())
        assertNotNull(OsmatPushManager.lastSyncedAgentHubFingerprintForTest())
    }

    private class TestPrefsContext(
        private val prefs: SharedPreferences,
    ) : ContextWrapper(null) {
        override fun getApplicationContext(): Context = this
        override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences = prefs
    }

    private class InMemorySharedPreferences : SharedPreferences {
        private val data = LinkedHashMap<String, Any?>()

        override fun getAll(): MutableMap<String, *> = LinkedHashMap(data)
        override fun getString(key: String?, defValue: String?): String? = data[key] as? String ?: defValue
        @Suppress("UNCHECKED_CAST")
        override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? =
            (data[key] as? Set<String>)?.toMutableSet() ?: defValues
        override fun getInt(key: String?, defValue: Int): Int = data[key] as? Int ?: defValue
        override fun getLong(key: String?, defValue: Long): Long = data[key] as? Long ?: defValue
        override fun getFloat(key: String?, defValue: Float): Float = data[key] as? Float ?: defValue
        override fun getBoolean(key: String?, defValue: Boolean): Boolean = data[key] as? Boolean ?: defValue
        override fun contains(key: String?): Boolean = data.containsKey(key)
        override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) = Unit
        override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) = Unit

        override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
            private val pending = LinkedHashMap<String, Any?>()
            private var clearAll = false

            override fun putString(key: String?, value: String?) = apply { if (key != null) pending[key] = value }
            override fun putStringSet(key: String?, values: MutableSet<String>?) = apply {
                if (key != null) pending[key] = values?.toSet()
            }
            override fun putInt(key: String?, value: Int) = apply { if (key != null) pending[key] = value }
            override fun putLong(key: String?, value: Long) = apply { if (key != null) pending[key] = value }
            override fun putFloat(key: String?, value: Float) = apply { if (key != null) pending[key] = value }
            override fun putBoolean(key: String?, value: Boolean) = apply { if (key != null) pending[key] = value }
            override fun remove(key: String?) = apply { if (key != null) pending[key] = null }
            override fun clear() = apply { clearAll = true }
            override fun commit(): Boolean {
                apply()
                return true
            }
            override fun apply() {
                if (clearAll) data.clear()
                pending.forEach { (k, v) -> if (v == null) data.remove(k) else data[k] = v }
            }
        }
    }
}
