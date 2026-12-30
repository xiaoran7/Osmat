package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.agenthub.AgentHubGatewayClient
import dev.tanner.osmat.agenthub.AndroidCrossDeviceBridge
import dev.tanner.osmat.agenthub.AndroidCrossDeviceWorkspaceResolver
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.URI
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import javax.crypto.spec.SecretKeySpec

/**
 * Focused JVM unit tests for:
 * 1. `POST`/`PUT`/`DELETE` pre-send and post-response `accountGeneration` fencing.
 * 2. Multi-step `accountGeneration` pinning in `dispatch_session`, `cancel_session`,
 *    `buildPeersResponseJson`, and `resolveRemoteControlSessionOutcome`.
 * 3. Strict `REMOTE_WORKSPACE_ID_RE` validation (HTTP 400 `INVALID_WORKSPACE_ID`) and
 *    `workspaceId` attachment on new-session dispatch receipts.
 *
 * Author: Tanner
 */
class AndroidCrossDeviceAccountFenceTest {

    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun mutatingRequestsAbortPreSendOnAccountSwitchBeforeOpenConnectionAndBeforeWrite() {
        val root = Files.createTempDirectory("osmat-post-presend-fence-").toFile()
        val pool = Executors.newCachedThreadPool()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            val serverHits = AtomicInteger(0)
            server.executor = pool
            server.createContext("/v3/remote/runners/pc-1/commands") { ex ->
                serverHits.incrementAndGet()
                val body = """{"ok":true,"status":"accepted"}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            server.start()
            val baseUrl = "http://127.0.0.1:${server.address.port}"
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = root)
            store.saveAgentHubConfig(baseUrl = baseUrl, token = "tok-a")

            // 1. Account switch before openConnection() via stale expectedAccountGen -> aborts pre-send
            val openCount = AtomicInteger(0)
            val clientBeforeOpen = AgentHubGatewayClient(
                configStore = store,
                json = json,
                openConnection = { url ->
                    openCount.incrementAndGet()
                    URI(url).toURL().openConnection() as HttpURLConnection
                },
            )
            val staleGen = clientBeforeOpen.currentAccountGeneration()
            store.saveAgentHubConfig(baseUrl = baseUrl, token = "tok-b")
            clientBeforeOpen.invalidateActiveTransport(accountSwitch = true)

            for (method in listOf("POST", "PUT", "DELETE")) {
                val res = clientBeforeOpen.proxyJson(
                    method,
                    "/v3/remote/runners/pc-1/commands",
                    if (method == "DELETE") null else """{"cmd":"stale"}""",
                    expectedAccountGen = staleGen,
                )
                assertFalse("$method must abort on stale expectedAccountGen", res.ok)
                assertEquals(499, res.status)
                assertTrue(res.bodyJson.contains(""""pre_send_abort":true"""))
            }
            assertEquals("openConnection must never be called when generation already changed", 0, openCount.get())
            assertEquals("Server must never receive stale credentials", 0, serverHits.get())

            // 2. Account switch after openConnection() and right before outputStream.write() -> aborts pre-send
            val writeAttempted = AtomicBoolean(false)
            val disconnected = AtomicBoolean(false)
            lateinit var clientBeforeWrite: AgentHubGatewayClient
            clientBeforeWrite = AgentHubGatewayClient(
                configStore = store,
                json = json,
                openConnection = { url ->
                    object : HttpURLConnection(URI(url).toURL()) {
                        private val buf = ByteArrayOutputStream()
                        override fun connect() {}
                        override fun disconnect() { disconnected.set(true) }
                        override fun usingProxy(): Boolean = false
                        override fun getOutputStream(): OutputStream {
                            writeAttempted.set(true)
                            return buf
                        }
                        override fun getResponseCode(): Int = 200
                    }
                },
            )
            val preWriteRes = clientBeforeWrite.proxyJson(
                "POST",
                "/v3/remote/runners/pc-1/commands",
                """{"cmd":"should-not-write"}""",
                onAbortableConnection = { hook ->
                    if (hook != null) {
                        clientBeforeWrite.invalidateActiveTransport(accountSwitch = true)
                    }
                },
            )
            assertFalse("POST must abort before outputStream.write() when account switches", preWriteRes.ok)
            assertEquals(499, preWriteRes.status)
            assertTrue(preWriteRes.bodyJson.contains(""""pre_send_abort":true"""))
            assertFalse("outputStream.write() must never be reached after account switch", writeAttempted.get())
            assertTrue("Connection must be disconnected on pre-write abort", disconnected.get())
            assertEquals(0, serverHits.get())
        } finally {
            server.stop(0)
            pool.shutdownNow()
            root.deleteRecursively()
        }
    }

    @Test
    fun multiStepCrossDeviceFlowsFailCleanlyWhenAccountSwitchesBetweenSteps() {
        val root = Files.createTempDirectory("osmat-multistep-fence-").toFile()
        val pool = Executors.newCachedThreadPool()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            val step2Calls = AtomicInteger(0)
            lateinit var client: AgentHubGatewayClient
            val switchAfterStep1 = AtomicBoolean(false)

            server.executor = pool
            server.createContext("/v3/remote/sessions") { ex ->
                if (switchAfterStep1.compareAndSet(true, false)) {
                    client.invalidateActiveTransport(accountSwitch = true)
                }
                val body = """
                    {
                      "cursor": 9,
                      "runners": [
                        {
                          "runner_id": "pc-1",
                          "online": true,
                          "hello": {
                            "device_name": "Workstation-A",
                            "host_generation": "hg-a",
                            "workspaces": ["ws-proj-0123456789abcdef"]
                          }
                        }
                      ],
                      "sessions": []
                    }
                """.trimIndent().toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            server.createContext("/v3/remote/runners/pc-1/commands") { ex ->
                step2Calls.incrementAndGet()
                val body = """{"status":"accepted"}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            server.createContext("/v3/remote/mobile-nodes") { ex ->
                step2Calls.incrementAndGet()
                val body = """{"nodes":[{"node_id":"phone-1","device_name":"Phone-B","online":true}]}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            server.createContext("/v3/remote/runners/pc-1/remote-control/session") { ex ->
                if (switchAfterStep1.compareAndSet(true, false)) {
                    client.invalidateActiveTransport(accountSwitch = true)
                }
                val body = """{"ok":false,"error":"not_found"}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(404, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            server.createContext("/v3/remote/runners/pc-1/system") { ex ->
                step2Calls.incrementAndGet()
                val body = """{"system":{"remoteDesktop":{"openuu":{"running":true,"deviceCode":"123456789"}}}}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            server.start()

            val store = SecureConfigStore(SecretKeySpec(ByteArray(32) { 0x45 }, "AES"), storageDir = root)
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.address.port}", token = "tok-a")
            client = AgentHubGatewayClient(configStore = store, json = json)
            val bridge = AndroidCrossDeviceBridge(
                context = null,
                configStore = store,
                agentHubClient = client,
                posixShell = EmbeddedPosixShell(workspaceRoot = root),
                shizukuExecutor = null,
                nowPlayingController = null,
            )

            // 1. dispatch_session aborts cleanly when account switches during Step 1
            switchAfterStep1.set(true)
            val (okDispatch, rawDispatch) = bridge.executePcTool(
                "pc_control",
                buildJsonObject {
                    put("runnerId", "pc-1")
                    put("action", "dispatch_session")
                    put("prompt", "run tests")
                },
            )!!
            assertFalse(okDispatch)
            assertEquals("ACCOUNT_SWITCHED", json.parseToJsonElement(rawDispatch).jsonObject["code"]?.jsonPrimitive?.contentOrNull)

            // 2. cancel_session aborts cleanly when account switches during Step 1
            switchAfterStep1.set(true)
            val (okCancel, rawCancel) = bridge.executePcTool(
                "pc_control",
                buildJsonObject {
                    put("runnerId", "pc-1")
                    put("action", "cancel_session")
                    put("hubSessionId", "hub-1")
                },
            )!!
            assertFalse(okCancel)
            assertEquals("ACCOUNT_SWITCHED", json.parseToJsonElement(rawCancel).jsonObject["code"]?.jsonPrimitive?.contentOrNull)

            // 3. buildPeersResponseJson (/v1/cross-device/peers) aborts cleanly without calling /mobile-nodes
            switchAfterStep1.set(true)
            var peersStatus = 0
            var peersBody = ""
            assertTrue(bridge.tryHandleLoopbackRoute("GET", "/v1/cross-device/peers", "") { st, body ->
                peersStatus = st
                peersBody = body
            })
            assertEquals(409, peersStatus)
            assertEquals("ACCOUNT_SWITCHED", json.parseToJsonElement(peersBody).jsonObject["code"]?.jsonPrimitive?.contentOrNull)

            // 4. resolveRemoteControlSessionOutcome aborts cleanly without falling back to /system
            switchAfterStep1.set(true)
            val (okRc, rawRc) = bridge.executePcTool(
                "pc_control",
                buildJsonObject {
                    put("runnerId", "pc-1")
                    put("action", "remote_control_info")
                },
            )!!
            assertFalse(okRc)
            assertEquals("ACCOUNT_SWITCHED", json.parseToJsonElement(rawRc).jsonObject["code"]?.jsonPrimitive?.contentOrNull)

            assertEquals("Step 2 must never execute after an account switch", 0, step2Calls.get())
        } finally {
            server.stop(0)
            pool.shutdownNow()
            root.deleteRecursively()
        }
    }

    @Test
    fun strictWorkspaceValidationReturns400InvalidWorkspaceIdAndDispatchReceiptIncludesWorkspaceId() {
        assertTrue(AndroidCrossDeviceWorkspaceResolver.isValidRemoteWorkspaceId("ws-proj_1-0123456789abcdef"))
        assertFalse(AndroidCrossDeviceWorkspaceResolver.isValidRemoteWorkspaceId("ws-invalid"))
        assertFalse(AndroidCrossDeviceWorkspaceResolver.isValidRemoteWorkspaceId("ws-short-1234"))
        assertFalse(AndroidCrossDeviceWorkspaceResolver.isValidRemoteWorkspaceId("ws-upper-0123456789ABCDEF"))
        assertFalse(AndroidCrossDeviceWorkspaceResolver.isValidRemoteWorkspaceId("ws-${"a".repeat(25)}-0123456789abcdef"))

        val root = Files.createTempDirectory("osmat-ws-strict-").toFile()
        val pool = Executors.newCachedThreadPool()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            val validWs = "ws-osmat_main-0123456789abcdef"
            server.executor = pool
            server.createContext("/v3/remote/sessions") { ex ->
                val body = """
                    {
                      "cursor": 14,
                      "runners": [
                        {
                          "runner_id": "pc-valid",
                          "online": true,
                          "hello": {
                            "host_generation": "hg-v1",
                            "workspaces": ["ws-invalid", "$validWs"],
                            "workspace_labels": {"$validWs": "D:/Projects/Osmat"}
                          }
                        },
                        {
                          "runner_id": "pc-malformed-only",
                          "online": true,
                          "hello": {
                            "host_generation": "hg-m1",
                            "workspaces": ["ws-invalid", "ws-short-1234"]
                          }
                        }
                      ],
                      "sessions": []
                    }
                """.trimIndent().toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            server.createContext("/v3/remote/runners/pc-valid/commands") { ex ->
                val reqBody = ex.requestBody.bufferedReader(StandardCharsets.UTF_8).use { it.readText() }
                val cmdId = json.parseToJsonElement(reqBody).jsonObject["client_cmd_id"]?.jsonPrimitive?.contentOrNull.orEmpty()
                val resp = """{"status":"queued","client_cmd_id":"$cmdId"}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(202, resp.size.toLong())
                ex.responseBody.use { it.write(resp) }
            }
            server.start()

            val store = SecureConfigStore(SecretKeySpec(ByteArray(32) { 0x46 }, "AES"), storageDir = root)
            store.saveAgentHubConfig(baseUrl = "http://127.0.0.1:${server.address.port}", token = "tok-ws")
            val bridge = AndroidCrossDeviceBridge(
                context = null,
                configStore = store,
                agentHubClient = AgentHubGatewayClient(configStore = store, json = json),
                posixShell = EmbeddedPosixShell(workspaceRoot = root),
                shizukuExecutor = null,
                nowPlayingController = null,
            )

            fun invoke(input: String): Pair<Int, String> {
                var status = 0
                var body = ""
                assertTrue(
                    bridge.tryHandleLoopbackRoute("POST", "/v1/cross-device/invoke", """{"tool":"pc_control","input":$input}""") { st, b ->
                        status = st
                        body = b
                    },
                )
                return status to body
            }

            // 1. Malformed requested workspacePath -> HTTP 400 INVALID_WORKSPACE_ID
            val (badReqStatus, badReqBody) = invoke("""{"runnerId":"pc-valid","action":"dispatch_session","prompt":"hi","workspacePath":"ws-invalid"}""")
            assertEquals(400, badReqStatus)
            assertEquals("INVALID_WORKSPACE_ID", json.parseToJsonElement(badReqBody).jsonObject["code"]?.jsonPrimitive?.contentOrNull)

            // 2. Runner with only malformed ws-* entries -> HTTP 400 INVALID_WORKSPACE_ID
            val (malformedOnlyStatus, malformedOnlyBody) = invoke("""{"runnerId":"pc-malformed-only","action":"dispatch_session","prompt":"hi"}""")
            assertEquals(400, malformedOnlyStatus)
            assertEquals("INVALID_WORKSPACE_ID", json.parseToJsonElement(malformedOnlyBody).jsonObject["code"]?.jsonPrimitive?.contentOrNull)

            // 3. New session with valid workspace -> HTTP 200 receipt includes workspaceId
            val (okNewStatus, okNewBody) = invoke("""{"runnerId":"pc-valid","action":"dispatch_session","prompt":"hi"}""")
            assertEquals(200, okNewStatus)
            val newReceipt = json.parseToJsonElement(okNewBody).jsonObject
            assertEquals(true, newReceipt["ok"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(validWs, newReceipt["workspaceId"]?.jsonPrimitive?.contentOrNull)

            // 4. Continuing existing hubSessionId -> receipt omits workspaceId
            val (okContStatus, okContBody) = invoke("""{"runnerId":"pc-valid","action":"dispatch_session","hubSessionId":"hub-existing","prompt":"continue"}""")
            assertEquals(200, okContStatus)
            val contReceipt = json.parseToJsonElement(okContBody).jsonObject
            assertEquals(true, contReceipt["ok"]?.jsonPrimitive?.booleanOrNull)
            assertNull(contReceipt["workspaceId"])
        } finally {
            server.stop(0)
            pool.shutdownNow()
            root.deleteRecursively()
        }
    }
}
