package dev.tanner.osmat

import android.content.ContextWrapper
import android.content.SharedPreferences
import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.privilege.ShizukuBinderManager
import dev.tanner.osmat.privilege.ShizukuController
import dev.tanner.osmat.privilege.ShizukuStepExecutor
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.File
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.URI
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Dual-endpoint JVM tests for post-read GET account fencing, coalesced GET leader/follower abort
 * guards, write-once POST/PUT/DELETE preservation, and POST /v1/config post-save invalidation.
 *
 * Author: Tanner
 */
class AgentHubGetAccountFenceTest {

    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun midGetAccountSwitchDiscardsBufferedAccountAResponseAs499() {
        val root = Files.createTempDirectory("osmat-get-fence-").toFile()
        val pool = Executors.newCachedThreadPool()
        val serverA = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val serverB = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = root)
            serverA.executor = pool
            serverB.executor = pool
            serverA.createContext("/v3/remote/sessions") { ex ->
                val body = """{"ok":true,"account":"A","secret":"ACCT_A_ONLY"}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            serverB.createContext("/v3/remote/sessions") { ex ->
                val body = """{"ok":true,"account":"B","sessions":[]}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            serverA.start()
            serverB.start()
            val urlA = "http://127.0.0.1:${serverA.address.port}"
            val urlB = "http://127.0.0.1:${serverB.address.port}"
            store.saveAgentHubConfig(baseUrl = urlA, token = "tok-a")

            lateinit var client: AgentHubGatewayClient
            val switchTriggered = AtomicBoolean(false)
            client = AgentHubGatewayClient(
                configStore = store,
                json = json,
                openConnection = { targetUrl ->
                    val real = URI(targetUrl).toURL().openConnection() as HttpURLConnection
                    if (targetUrl.startsWith(urlA) && switchTriggered.compareAndSet(false, true)) {
                        PostReadHookConnection(real) {
                            // Simulate account switch completing right after readText() buffered HTTP 200 from Account A.
                            store.saveAgentHubConfig(baseUrl = urlB, token = "tok-b")
                            client.invalidateActiveTransport(accountSwitch = true)
                        }
                    } else {
                        real
                    }
                },
            )

            // Use non-coalesced GET (custom readTimeoutMs) to exercise executeProxyJson directly.
            val staleRes = client.proxyJson("GET", "/v3/remote/sessions", null, readTimeoutMs = 15_000)
            assertFalse("Stale Account A GET must be fenced after readText()", staleRes.ok)
            assertEquals(499, staleRes.status)
            assertTrue(staleRes.bodyJson.contains("CLIENT_ABORTED"))
            assertFalse("Account A payload must never leak", staleRes.bodyJson.contains("ACCT_A_ONLY"))

            // Subsequent GET uses Account B cleanly.
            val freshRes = client.proxyJson("GET", "/v3/remote/sessions", null)
            assertTrue(freshRes.ok)
            assertEquals(200, freshRes.status)
            assertTrue(freshRes.bodyJson.contains(""""account":"B""""))
        } finally {
            serverA.stop(0)
            serverB.stop(0)
            pool.shutdownNow()
            root.deleteRecursively()
        }
    }

    @Test
    fun coalescedGetLeaderAndFollowerBothReturn499OnAccountSwitchAbort() {
        val root = Files.createTempDirectory("osmat-coalesce-abort-").toFile()
        val pool = Executors.newCachedThreadPool()
        val serverA = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val serverB = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = root)
            val serverAEntered = CountDownLatch(1)
            val releaseServerA = CountDownLatch(1)
            val serverACount = AtomicInteger(0)
            serverA.executor = pool
            serverB.executor = pool
            serverA.createContext("/v3/remote/sessions") { ex ->
                serverACount.incrementAndGet()
                serverAEntered.countDown()
                releaseServerA.await(5, TimeUnit.SECONDS)
                val body = """{"ok":true,"account":"A","secret":"LEAK_COALESCED"}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            serverB.createContext("/v3/remote/sessions") { ex ->
                val body = """{"ok":true,"account":"B"}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            serverA.start()
            serverB.start()
            val urlA = "http://127.0.0.1:${serverA.address.port}"
            val urlB = "http://127.0.0.1:${serverB.address.port}"
            store.saveAgentHubConfig(baseUrl = urlA, token = "tok-a")

            val client = AgentHubGatewayClient(configStore = store, json = json)
            val leaderFuture = pool.submit<AgentHubGatewayClient.GatewayCallResult> {
                client.proxyJson("GET", "/v3/remote/sessions", null)
            }
            assertTrue("Leader GET must reach Account A", serverAEntered.await(3, TimeUnit.SECONDS))

            val followerFuture = pool.submit<AgentHubGatewayClient.GatewayCallResult> {
                client.proxyJson("GET", "/v3/remote/sessions", null)
            }
            // Give follower a moment to attach to inFlightGets.
            Thread.sleep(80L)

            // Switch to Account B and invalidate active transport while leader is in flight.
            store.saveAgentHubConfig(baseUrl = urlB, token = "tok-b")
            client.invalidateActiveTransport(accountSwitch = true)
            releaseServerA.countDown()

            val leaderRes = leaderFuture.get(5, TimeUnit.SECONDS)
            val followerRes = followerFuture.get(5, TimeUnit.SECONDS)

            assertEquals("Coalesced leader must return 499 CLIENT_ABORTED", 499, leaderRes.status)
            assertEquals("Coalesced follower must return 499 CLIENT_ABORTED", 499, followerRes.status)
            assertFalse(leaderRes.bodyJson.contains("LEAK_COALESCED"))
            assertFalse(followerRes.bodyJson.contains("LEAK_COALESCED"))
            assertEquals("Coalesced GET must not issue duplicate requests", 1, serverACount.get())
        } finally {
            serverA.stop(0)
            serverB.stop(0)
            pool.shutdownNow()
            root.deleteRecursively()
        }
    }

    @Test
    fun coalescedFollowerFallbackAbortsInsteadOfReissuingStaleGetWhenLeaderThrows() {
        val root = Files.createTempDirectory("osmat-coalesce-fallback-").toFile()
        val pool = Executors.newCachedThreadPool()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = root)
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:19999", token = "tok-a")
            val openCount = AtomicInteger(0)
            val leaderEntered = CountDownLatch(1)
            val releaseLeader = CountDownLatch(1)

            lateinit var client: AgentHubGatewayClient
            client = AgentHubGatewayClient(
                configStore = store,
                json = json,
                openConnection = { _ ->
                    openCount.incrementAndGet()
                    leaderEntered.countDown()
                    releaseLeader.await(5, TimeUnit.SECONDS)
                    throw AssertionError("simulated-leader-crash")
                },
            )

            val leaderFuture = pool.submit<Result<AgentHubGatewayClient.GatewayCallResult>> {
                runCatching { client.proxyJson("GET", "/v3/remote/sessions", null) }
            }
            assertTrue(leaderEntered.await(3, TimeUnit.SECONDS))

            val followerFuture = pool.submit<AgentHubGatewayClient.GatewayCallResult> {
                client.proxyJson("GET", "/v3/remote/sessions", null)
            }
            Thread.sleep(80L)

            // Advance transport generation without completing the future first; when leader throws,
            // follower enters getOrElse and must return 499 instead of re-issuing a stale GET.
            client.invalidateActiveTransport(accountSwitch = true)
            releaseLeader.countDown()

            val followerRes = followerFuture.get(5, TimeUnit.SECONDS)
            leaderFuture.get(5, TimeUnit.SECONDS)
            assertEquals(499, followerRes.status)
            assertTrue(followerRes.bodyJson.contains("CLIENT_ABORTED"))
            assertEquals("Follower must not re-issue stale GET after generation change", 1, openCount.get())
        } finally {
            pool.shutdownNow()
            root.deleteRecursively()
        }
    }

    @Test
    fun nonIdempotentWritesStayWriteOnceAndSkipStaleFcmCallbackOnAccountSwitch() {
        val root = Files.createTempDirectory("osmat-write-once-").toFile()
        val pool = Executors.newCachedThreadPool()
        val serverA = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = root)
            val writeCount = AtomicInteger(0)
            val writeEntered = CountDownLatch(1)
            val releaseWrite = CountDownLatch(1)
            val fcmCallbackCount = AtomicInteger(0)

            serverA.executor = pool
            serverA.createContext("/v3/remote/push/fcm/register") { ex ->
                writeCount.incrementAndGet()
                writeEntered.countDown()
                releaseWrite.await(5, TimeUnit.SECONDS)
                val body = """{"ok":true,"registered":true}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            serverA.start()
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${serverA.address.port}", token = "tok-a")

            val client = AgentHubGatewayClient(
                configStore = store,
                json = json,
                onFcmSyncStateChanged = { fcmCallbackCount.incrementAndGet() },
            )
            val postFuture = pool.submit<AgentHubGatewayClient.GatewayCallResult> {
                client.proxyJson("POST", "/v3/remote/push/fcm/register", """{"token":"fcm-1"}""")
            }
            assertTrue(writeEntered.await(3, TimeUnit.SECONDS))

            client.invalidateActiveTransport(accountSwitch = true)
            releaseWrite.countDown()

            val postRes = postFuture.get(5, TimeUnit.SECONDS)
            assertFalse("Stale Account A POST must be fenced on account switch", postRes.ok)
            assertEquals(499, postRes.status)
            assertTrue(postRes.bodyJson.contains("CLIENT_ABORTED"))
            assertEquals("Non-idempotent POST must execute exactly once", 1, writeCount.get())
            assertEquals("Stale FCM sync callback must be skipped after account switch", 0, fcmCallbackCount.get())
        } finally {
            serverA.stop(0)
            pool.shutdownNow()
            root.deleteRecursively()
        }
    }

    @Test
    fun postConfigSwitchInvalidatesConcurrentGetBetweenPreSaveAndPostSave() {
        val tempRoot = Files.createTempDirectory("osmat-config-switch-race-").toFile()
        val pool = Executors.newCachedThreadPool()
        val serverA = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val serverB = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            val getAEntered = CountDownLatch(1)
            val releaseGetA = CountDownLatch(1)
            val eventsStarted = CountDownLatch(1)
            val releaseEvents = CountDownLatch(1)
            val detailAttempts = AtomicInteger()
            serverA.executor = pool
            serverB.executor = pool
            serverA.createContext("/v3/remote/events") { exchange ->
                eventsStarted.countDown()
                releaseEvents.await(5, TimeUnit.SECONDS)
                exchange.sendResponseHeaders(200, -1)
                exchange.close()
            }
            serverA.createContext("/v3/remote/sessions/runner/session") { exchange ->
                detailAttempts.incrementAndGet()
                exchange.sendResponseHeaders(503, -1)
                exchange.close()
            }
            serverA.createContext("/v3/remote/sessions") { ex ->
                getAEntered.countDown()
                releaseGetA.await(5, TimeUnit.SECONDS)
                val body = """{"ok":true,"account":"A","secret":"ACCT_A_LEAK"}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            serverB.createContext("/v3/remote/sessions") { ex ->
                val body = """{"ok":true,"account":"B","sessions":[]}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            serverA.start()
            serverB.start()
            val urlA = "http://127.0.0.1:${serverA.address.port}"
            val urlB = "http://127.0.0.1:${serverB.address.port}"

            val testCtx = object : ContextWrapper(null) {
                override fun getApplicationContext() = this
                override fun getSharedPreferences(name: String?, mode: Int): SharedPreferences = EmptyPrefs()
            }
            val store = SecureConfigStore(
                secretKey = SecureConfigStore.generateJvmTestKey(),
                storageDir = File(tempRoot, "store"),
            )
            store.saveAgentHubConfig(baseUrl = urlA, token = "tok-a")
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
            ).use { loopback ->
                loopback.start()

                fun httpCall(method: String, path: String, body: String? = null, historyId: String? = null): Pair<Int, String> {
                    val conn = (URI("${loopback.baseUrl}$path").toURL().openConnection() as HttpURLConnection).apply {
                        requestMethod = method
                        historyId?.let { setRequestProperty("X-Osmat-History-Id", it) }
                        loopback.authToken?.let { setRequestProperty("X-Osmat-Token", it) }
                        if (body != null) {
                            doOutput = true
                            setRequestProperty("Content-Type", "application/json")
                        }
                    }
                    if (body != null) {
                        conn.outputStream.use { it.write(body.toByteArray(StandardCharsets.UTF_8)) }
                    }
                    val status = conn.responseCode
                    val stream = if (status in 200..299) conn.inputStream else conn.errorStream
                    val text = stream?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() }.orEmpty()
                    return status to text
                }

                val events = pool.submit<Pair<Int, String>> {
                    httpCall("GET", "/v3/remote/events?runner=pc&hub=test", historyId = "read-1")
                }
                assertTrue(eventsStarted.await(3, TimeUnit.SECONDS))
                assertEquals(200, httpCall("POST", "/v1/agenthub/history/cancel", historyId = "read-2").first)
                assertFalse(events.isDone)
                assertEquals(200, httpCall("POST", "/v1/agenthub/history/cancel", historyId = "read-1").first)
                assertEquals(499, events.get(3, TimeUnit.SECONDS).first)
                releaseEvents.countDown()
                assertEquals(503, httpCall("GET", "/v3/remote/sessions/runner/session", historyId = "read-1").first)
                assertEquals(1, detailAttempts.get())

                val inFlightGet = pool.submit<Pair<Int, String>> {
                    httpCall("GET", "/v3/remote/sessions")
                }
                assertTrue("GET /v3/remote/sessions must reach Account A", getAEntered.await(3, TimeUnit.SECONDS))

                val (cfgStatus, _) = httpCall(
                    "POST",
                    "/v1/config",
                    """{"agentHubBaseUrl":"$urlB","agentHubToken":"tok-b"}""",
                )
                assertEquals(200, cfgStatus)
                releaseGetA.countDown()

                val (staleStatus, staleBody) = inFlightGet.get(5, TimeUnit.SECONDS)
                assertEquals("In-flight Account A GET must be aborted as 499", 499, staleStatus)
                assertFalse("Account A payload must not leak after POST /v1/config switch", staleBody.contains("ACCT_A_LEAK"))

                val (freshStatus, freshBody) = httpCall("GET", "/v3/remote/sessions")
                assertEquals(200, freshStatus)
                assertTrue(freshBody.contains(""""account":"B""""))
            }
        } finally {
            serverA.stop(0)
            serverB.stop(0)
            pool.shutdownNow()
            tempRoot.deleteRecursively()
        }
    }

    /**
     * Wraps a real [HttpURLConnection], buffers the real HTTP 200 response body, and invokes
     * [onAfterBodyRead] right before returning EOF so we deterministically exercise the
     * post-`readText()` generation fence without mocking HTTP transport.
     */
    private class PostReadHookConnection(
        private val delegate: HttpURLConnection,
        private val onAfterBodyRead: () -> Unit,
    ) : HttpURLConnection(delegate.url) {
        override fun setRequestMethod(method: String?) { delegate.requestMethod = method }
        override fun getRequestMethod(): String = delegate.requestMethod
        override fun setInstanceFollowRedirects(followRedirects: Boolean) { delegate.instanceFollowRedirects = followRedirects }
        override fun setConnectTimeout(timeout: Int) { delegate.connectTimeout = timeout }
        override fun setReadTimeout(timeout: Int) { delegate.readTimeout = timeout }
        override fun setRequestProperty(key: String?, value: String?) { delegate.setRequestProperty(key, value) }
        override fun setDoOutput(dooutput: Boolean) { delegate.doOutput = dooutput }
        override fun getDoOutput(): Boolean = delegate.doOutput
        override fun getResponseCode(): Int = delegate.responseCode
        override fun getContentType(): String? = delegate.contentType
        override fun getHeaderField(name: String?): String? = delegate.getHeaderField(name)
        override fun getErrorStream(): InputStream? = delegate.errorStream
        override fun getInputStream(): InputStream {
            val bytes = delegate.inputStream.use { it.readBytes() }
            val inner = ByteArrayInputStream(bytes)
            val fired = AtomicBoolean(false)
            return object : InputStream() {
                override fun read(): Int {
                    val v = inner.read()
                    if (v == -1 && fired.compareAndSet(false, true)) onAfterBodyRead()
                    return v
                }
                override fun read(b: ByteArray, off: Int, len: Int): Int {
                    val n = inner.read(b, off, len)
                    if (n == -1 && fired.compareAndSet(false, true)) onAfterBodyRead()
                    return n
                }
                override fun close() {
                    inner.close()
                    if (fired.compareAndSet(false, true)) onAfterBodyRead()
                }
            }
        }
        override fun connect() = delegate.connect()
        override fun disconnect() = delegate.disconnect()
        override fun usingProxy(): Boolean = delegate.usingProxy()
    }

    private class EmptyPrefs : SharedPreferences {
        override fun getAll(): MutableMap<String, *> = mutableMapOf<String, Any?>()
        override fun getString(key: String?, defValue: String?): String? = defValue
        override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? = defValues
        override fun getInt(key: String?, defValue: Int): Int = defValue
        override fun getLong(key: String?, defValue: Long): Long = defValue
        override fun getFloat(key: String?, defValue: Float): Float = defValue
        override fun getBoolean(key: String?, defValue: Boolean): Boolean = defValue
        override fun contains(key: String?): Boolean = false
        override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}
        override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}
        override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
            override fun putString(key: String?, value: String?) = this
            override fun putStringSet(key: String?, values: MutableSet<String>?) = this
            override fun putInt(key: String?, value: Int) = this
            override fun putLong(key: String?, value: Long) = this
            override fun putFloat(key: String?, value: Float) = this
            override fun putBoolean(key: String?, value: Boolean) = this
            override fun remove(key: String?) = this
            override fun clear() = this
            override fun commit(): Boolean = true
            override fun apply() {}
        }
    }
}
