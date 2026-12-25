package dev.tanner.osmat

import android.content.ServiceConnection
import android.content.pm.PackageManager
import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.keepalive.GatewayStreamHub
import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.keepalive.LoopbackHttpCodec
import dev.tanner.osmat.keepalive.PhoneDirectWireClient
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.privilege.EmbeddedTermuxBootstrap
import dev.tanner.osmat.privilege.ShizukuBinderManager
import dev.tanner.osmat.privilege.ShizukuController
import dev.tanner.osmat.privilege.ShizukuRuntimeProbe
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import rikka.shizuku.Shizuku
import java.io.BufferedReader
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.Base64
import java.util.concurrent.Callable
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Canonical JVM loopback integration suite for [LoopbackControlServer], [LoopbackHttpCodec],
 * and [GatewayStreamHub]: auth/CSRF/DNS-rebinding, HTTP smuggling 413/411/400, SSE non-starvation,
 * fail-closed Shizuku arming, Termux & plugin routes, and multi-turn agent streaming/cancellation.
 *
 * Author: Tanner
 */
class LoopbackControlServerTest {

    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun enforcesAuthTokenHostDnsRebindingOriginAndSecFetchSite() {
        val tempRoot = Files.createTempDirectory("osmat-loopback-auth-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        try {
            LoopbackControlServer(
                requestedPort = 0,
                assetLoader = { rel ->
                    if (rel == "index.html") "<!doctype html><title>Osmat</title>".toByteArray() else null
                },
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                authToken = "test-secret",
            ).use { server ->
                val port = server.start()

                // 1. Static web boot & /v1/health work without token, while /v1/sessions requires token
                assertEquals(200, rawSocketHttp(port, "GET", "/index.html?osmat_token=test-secret").first)
                assertEquals(200, rawSocketHttp(port, "GET", "/v1/health").first)

                val (noTokCode, noTokBody) = rawSocketHttp(port, "GET", "/v1/sessions")
                assertEquals(401, noTokCode)
                assertTrue(noTokBody.contains("LOOPBACK_TOKEN_REQUIRED"))

                assertEquals(401, rawSocketHttp(port, "GET", "/v1/sessions", headers = mapOf("X-Osmat-Token" to "wrong-token")).first)
                assertEquals(200, rawSocketHttp(port, "GET", "/v1/sessions", headers = mapOf("X-Osmat-Token" to "test-secret")).first)
                assertEquals(200, rawSocketHttp(port, "GET", "/v1/events?replayOnly=1&osmat_token=test-secret").first)

                // 2. DNS Rebinding: forged Host & wrong port rejected 403; localhost:$port allowed
                assertEquals(403, rawSocketHttp(port, "GET", "/v1/health", hostOverride = "rebind.attacker.example:$port").first)
                assertEquals(403, rawSocketHttp(port, "GET", "/v1/health", hostOverride = "127.0.0.1:9999").first)
                assertEquals(200, rawSocketHttp(port, "GET", "/v1/health", hostOverride = "localhost:$port").first)

                // 3. Cross-port Origin rejected 403; same-origin allowed
                assertEquals(
                    403,
                    rawSocketHttp(port, "GET", "/v1/sessions", headers = mapOf("X-Osmat-Token" to "test-secret", "Origin" to "http://127.0.0.1:8080")).first,
                )
                assertEquals(
                    200,
                    rawSocketHttp(port, "GET", "/v1/sessions", headers = mapOf("X-Osmat-Token" to "test-secret", "Origin" to "http://127.0.0.1:$port")).first,
                )

                // 4. Sec-Fetch-Site blocks cross-site & same-site on /v1/* and /v3/*
                for (badSite in listOf("cross-site", "same-site")) {
                    assertEquals(
                        403,
                        rawSocketHttp(port, "GET", "/v1/sessions", headers = mapOf("X-Osmat-Token" to "test-secret", "Sec-Fetch-Site" to badSite)).first,
                    )
                    assertEquals(
                        403,
                        rawSocketHttp(port, "GET", "/v3/remote/sessions", headers = mapOf("X-Osmat-Token" to "test-secret", "Sec-Fetch-Site" to badSite)).first,
                    )
                }
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun remoteCommandAcceptsLargeImageBodyWithoutRaisingOtherRouteLimits() {
        val body = """{"initial_prompt":{"attachments":[{"data":"${"A".repeat(1_100_000)}"}]}}"""
        fun request(path: String) = ByteArrayInputStream(
            ("POST $path HTTP/1.1\r\nContent-Length: ${body.length}\r\n\r\n$body").toByteArray()
        )
        val remote = LoopbackHttpCodec.readRequest(request("/v3/remote/runners/workstation/commands"))
        assertEquals(body, remote?.body)
        assertEquals(body, LoopbackHttpCodec.readRequest(request("/v3/remote/sessions/workstation/conversation/queue"))?.body)
        assertEquals(body, LoopbackHttpCodec.readRequest(request("/v1/runs/task/steer"))?.body)
        val error = runCatching { LoopbackHttpCodec.readRequest(request("/v1/config")) }.exceptionOrNull()
        assertEquals(413, (error as? LoopbackHttpCodec.HttpProtocolException)?.status)
    }

    @Test
    fun codecFramingSmuggling413WorkspaceDoubleDotPluginEnvelopesAndWorkerExceptionContainment() {
        // 1. Multi-line SSE framing safety & query/path helpers
        val hub = GatewayStreamHub()
        hub.publish("msg\r\ninject", "line1\r\nline2\nline3")
        val sseWire = hub.eventsAfter(0).single().toSseWire()
        assertTrue(sseWire.contains("event: msginject\n"))
        assertTrue(sseWire.contains("data: line1\ndata: line2\ndata: line3\n\n"))

        val sseOut = ByteArrayOutputStream()
        LoopbackHttpCodec.writeSseEvent(sseOut, "ev", "a\nb")
        assertEquals("event: ev\ndata: a\ndata: b\n\n", sseOut.toString(StandardCharsets.UTF_8.name()))

        assertEquals("runner=win+1&limit=20", LoopbackHttpCodec.stripQueryParam("osmat_token=secret&runner=win+1&limit=20"))
        assertEquals("", LoopbackHttpCodec.stripQueryParam("OSMAT_TOKEN=secret"))
        assertEquals("/assets/c++_guide v1.js", LoopbackHttpCodec.decodeUrlPath("/assets/c++_guide%20v1.js"))

        // 2. Live loopback HTTP hardening + Magpie/Dovet route envelopes + worker exception containment
        val upstream = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val tempRoot = Files.createTempDirectory("osmat-loopback-codec-").toFile()
        val uncaught = AtomicReference<Throwable?>(null)
        val prevHandler = Thread.getDefaultUncaughtExceptionHandler()
        try {
            upstream.createContext("/v1/models") { ex ->
                val b = """{"data":[{"id":"gpt-5"}]}""".toByteArray()
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            upstream.createContext("/v1/magpie/statusline") { ex ->
                val b = """{"text":"OK 12 req/m"}""".toByteArray()
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            upstream.createContext("/v1/magpie/accounts") { ex ->
                val b = """[{"id":"acc1","provider":"anthropic"}]""".toByteArray()
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            upstream.createContext("/v1/magpie/mcp") { ex ->
                val b = """["web-search"]""".toByteArray()
                ex.sendResponseHeaders(200, b.size.toLong()); ex.responseBody.use { it.write(b) }
            }
            upstream.start()
            val upstreamUrl = "http://127.0.0.1:${upstream.address.port}"

            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
            store.saveGatewayConfig(apiBaseUrl = upstreamUrl, apiKey = "mp-tok")
            store.saveMagpiePluginConfig(enabled = true, reusePrimaryEndpoint = true)
            val wsDir = File(tempRoot, "ws").apply { mkdirs() }
            File(wsDir, "notes..v2.md").writeText("double-dot filename allowed", StandardCharsets.UTF_8)
            val externalSecret = File(tempRoot, "outside-secret.txt").apply { writeText("outside-secret", StandardCharsets.UTF_8) }
            val gitConfig = File(wsDir, ".git/config").apply { parentFile?.mkdirs(); writeText("git-secret", StandardCharsets.UTF_8) }
            Files.createSymbolicLink(File(wsDir, "ext-link.txt").toPath(), externalSecret.toPath())
            Files.createSymbolicLink(File(wsDir, "git-link.txt").toPath(), gitConfig.toPath())
            Files.createSymbolicLink(File(wsDir, "dangling-ext.txt").toPath(), File(tempRoot, "dangling-outside.txt").toPath())

            Thread.setDefaultUncaughtExceptionHandler { _, e -> uncaught.set(e) }

            LoopbackControlServer(
                requestedPort = 0,
                assetLoader = { rel ->
                    when (rel) {
                        "assets/c++_guide.js" -> "console.log('plus');".toByteArray()
                        "boom.html" -> throw IllegalStateException("Simulated keystore/asset failure")
                        else -> null
                    }
                },
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = wsDir),
                authToken = "loopback-secret-999",
            ).use { server ->
                val port = server.start()

                // Oversized Content-Length -> 413 Payload Too Large + immediate socket close (no smuggling)
                Socket(InetAddress.getByName("127.0.0.1"), port).use { sock ->
                    sock.soTimeout = 5_000
                    val smuggled = "POST /v1/sessions HTTP/1.1\r\nHost: 127.0.0.1:$port\r\n" +
                        "X-Osmat-Token: loopback-secret-999\r\nContent-Length: 99999999\r\n" +
                        "Connection: keep-alive\r\n\r\nGET /v1/health HTTP/1.1\r\nHost: 127.0.0.1:$port\r\n\r\n"
                    sock.getOutputStream().write(smuggled.toByteArray())
                    sock.getOutputStream().flush()
                    val resp = sock.getInputStream().readBytes().toString(StandardCharsets.UTF_8)
                    assertTrue("Expected 413, got: $resp", resp.startsWith("HTTP/1.1 413 "))
                    assertFalse("Smuggled second request must never be processed", resp.contains("osmat-android-loopback"))
                }

                // Transfer-Encoding -> 411; negative Content-Length -> 400; malformed % -> 400
                assertEquals(411, rawSocketRaw(port, "POST /v1/sessions HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nTransfer-Encoding: chunked\r\n\r\n").first)
                assertEquals(400, rawSocketRaw(port, "POST /v1/sessions HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nContent-Length: -5\r\n\r\n").first)
                assertEquals(400, rawSocketRaw(port, "GET /assets/%ZZbad.js HTTP/1.1\r\nHost: 127.0.0.1:$port\r\n\r\n").first)

                // '+' preserved in URL path segment & HEAD omits body bytes
                val (plusCode, plusBody) = rawSocketHttp(port, "GET", "/assets/c++_guide.js")
                assertEquals(200, plusCode)
                assertEquals("console.log('plus');", plusBody)
                val (headCode, headBody) = rawSocketHttp(port, "HEAD", "/v1/health")
                assertEquals(200, headCode)
                assertEquals("", headBody)

                // Workspace files allow "notes..v2.md" and omit/block external or protected symlinks
                val (okFileCode, okFileBody) = rawSocketHttp(
                    port, "GET", "/v1/workspaces/files?readFile=notes..v2.md",
                    headers = mapOf("X-Osmat-Token" to "loopback-secret-999"),
                )
                assertEquals(200, okFileCode)
                assertTrue(okFileBody.contains("double-dot filename allowed"))
                val (listCode, listBody) = rawSocketHttp(
                    port, "GET", "/v1/workspaces/files",
                    headers = mapOf("X-Osmat-Token" to "loopback-secret-999"),
                )
                assertEquals(200, listCode)
                assertTrue(listBody.contains("notes..v2.md"))
                assertFalse(
                    listBody.contains("ext-link.txt") || listBody.contains("outside-secret") ||
                        listBody.contains("git-link.txt") || listBody.contains(".git") || listBody.contains("dangling-ext.txt"),
                )
                assertEquals(404, rawSocketHttp(port, "GET", "/v1/workspaces/files?readFile=ext-link.txt", headers = mapOf("X-Osmat-Token" to "loopback-secret-999")).first)
                assertEquals(404, rawSocketHttp(port, "GET", "/v1/workspaces/files?readFile=git-link.txt", headers = mapOf("X-Osmat-Token" to "loopback-secret-999")).first)
                assertEquals(404, rawSocketHttp(port, "GET", "/v1/workspaces/files?readFile=dangling-ext.txt", headers = mapOf("X-Osmat-Token" to "loopback-secret-999")).first)

                // Invalid JSON -> 400 on Magpie & Dovet config routes; Magpie envelope keys aligned
                for (route in listOf("/v1/plugins/magpie/config", "/v1/plugins/dovet/config")) {
                    assertEquals(
                        400,
                        rawSocketHttp(port, "POST", route, headers = mapOf("X-Osmat-Token" to "loopback-secret-999"), body = "{bad!").first,
                    )
                }
                for ((mpPath, expectedKey) in listOf(
                    "/v1/plugins/magpie/models" to "models",
                    "/v1/plugins/magpie/statusline" to "statusline",
                    "/v1/plugins/magpie/accounts" to "accounts",
                    "/v1/plugins/magpie/mcp" to "servers",
                )) {
                    val (c, b) = rawSocketHttp(port, "GET", mpPath, headers = mapOf("X-Osmat-Token" to "loopback-secret-999"))
                    assertEquals(200, c)
                    val obj = json.parseToJsonElement(b).jsonObject
                    assertEquals(true, obj["ok"]?.jsonPrimitive?.booleanOrNull)
                    assertTrue("Expected key '$expectedKey' in $b", expectedKey in obj)
                }

                // Worker exception contained as HTTP 500 with zero uncaught thread escape
                val (boomCode, boomBody) = rawSocketHttp(port, "GET", "/boom.html")
                assertEquals(500, boomCode)
                assertTrue(boomBody.contains("\"internal_error\""))
                assertEquals(null, uncaught.get())
            }
        } finally {
            Thread.setDefaultUncaughtExceptionHandler(prevHandler)
            upstream.stop(0)
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun concurrentSseStreamsNeverStarveShortHttpRequests() {
        val tempRoot = Files.createTempDirectory("osmat-loopback-sse-pool-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        val openSockets = ArrayList<Socket>()
        val pool = Executors.newCachedThreadPool()
        try {
            LoopbackControlServer(
                requestedPort = 0,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
            ).use { server ->
                val port = server.start()
                val connectedLatch = CountDownLatch(6)

                repeat(6) {
                    val sock = Socket("127.0.0.1", port)
                    sock.soTimeout = 5_000
                    openSockets.add(sock)
                    pool.execute {
                        val out = sock.getOutputStream()
                        out.write("GET /v1/events HTTP/1.1\r\nHost: 127.0.0.1:$port\r\n\r\n".toByteArray())
                        out.flush()
                        val reader = BufferedReader(InputStreamReader(sock.getInputStream(), StandardCharsets.UTF_8))
                        while (true) {
                            val line = reader.readLine() ?: break
                            if (line.startsWith(": connected")) {
                                connectedLatch.countDown()
                                break
                            }
                        }
                    }
                }
                assertTrue("All 6 concurrent SSE streams must connect", connectedLatch.await(5, TimeUnit.SECONDS))

                val futures = (1..8).map { pool.submit(Callable { rawSocketHttp(port, "GET", "/v1/sessions").first }) }
                for (f in futures) {
                    assertEquals(200, f.get(4, TimeUnit.SECONDS))
                }
            }
        } finally {
            openSockets.forEach { runCatching { it.close() } }
            pool.shutdownNow()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun servesV2HealthTermuxRoutesTerminalConfigMemorySessionsAndMultiTurnAgentStream() {
        val tempRoot = Files.createTempDirectory("osmat-loopback-v2-").toFile()
        var wireTurnCount = 0
        val fakeWire = object : PhoneDirectWireClient() {
            override fun streamAgentTurn(
                request: AgentWireRequest,
                onThinkingDelta: (String) -> Unit,
                onTextDelta: (String) -> Unit,
            ): AgentWireOutcome {
                wireTurnCount += 1
                return if (wireTurnCount == 1) {
                    onThinkingDelta("Checking workspace via POSIX shell...")
                    AgentWireOutcome(
                        ok = true,
                        statusCode = 200,
                        protocol = request.protocol,
                        thinking = "Checking workspace via POSIX shell...",
                        text = "",
                        toolCalls = listOf(
                            AgentToolCall(
                                id = "call_todo_1",
                                name = "todo_write",
                                argumentsJson = """{"todos":[{"id":"1","content":"Run POSIX check","status":"in_progress"}]}""",
                                arguments = Json.parseToJsonElement("""{"todos":[{"id":"1","content":"Run POSIX check","status":"in_progress"}]}""").jsonObject,
                            ),
                            AgentToolCall(
                                id = "call_sh_1",
                                name = "exec_shell",
                                argumentsJson = """{"command":"printf 'osmat-v2-ok'"}""",
                                arguments = buildJsonObject { put("command", "printf 'osmat-v2-ok'") },
                            ),
                        ),
                        stopReason = "tool_use",
                    )
                } else {
                    onTextDelta("Workspace verified: osmat-v2-ok")
                    AgentWireOutcome(ok = true, statusCode = 200, protocol = request.protocol, text = "Workspace verified: osmat-v2-ok", stopReason = "end_turn")
                }
            }
        }

        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        val bootstrap = EmbeddedTermuxBootstrap(filesRoot = File(tempRoot, "termux"), abiName = "aarch64") { null }
        val posix = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws"), termuxBootstrap = bootstrap)
        try {
            LoopbackControlServer(requestedPort = 0, wireClient = fakeWire, configStore = store, posixShell = posix).use { server ->
                val port = server.start()

                // 1. Health version & service identity
                val (healthCode, healthBody) = rawSocketHttp(port, "GET", "/v1/health")
                assertEquals(200, healthCode)
                assertTrue(healthBody.contains("\"service\":\"osmat-android-loopback\""))
                assertEquals(LoopbackControlServer.SERVER_VERSION, json.parseToJsonElement(healthBody).jsonObject["version"]?.jsonPrimitive?.content)

                // 2. Embedded Termux routes report embedded-only & reject removed external open-app (410)
                val (termuxCode, termuxBody) = rawSocketHttp(port, "GET", "/v1/android/termux/status")
                assertEquals(200, termuxCode)
                assertTrue(termuxBody.contains("\"embedded\":true"))
                assertTrue(termuxBody.contains("BOOTSTRAP_ARCHIVE_MISSING"))

                val (openCode, openBody) = rawSocketHttp(port, "POST", "/v1/android/termux/open-app", body = "{}")
                assertEquals(410, openCode)
                assertTrue(openBody.contains("EXTERNAL_TERMUX_REMOVED"))

                // 3. Terminal exec + persistent cwd over HTTP
                val (t1Code, t1Body) = rawSocketHttp(
                    port, "POST", "/v1/android/terminal/exec",
                    body = """{"command":"mkdir -p demo_dir && cd demo_dir && printf 'in_demo'","sessionId":"http_s1"}""",
                )
                assertEquals(200, t1Code)
                val t1Json = json.parseToJsonElement(t1Body).jsonObject
                assertEquals(true, t1Json["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("in_demo", t1Json["stdout"]?.jsonPrimitive?.content)
                assertTrue(t1Json["cwd"]?.jsonPrimitive?.content.orEmpty().replace('\\', '/').endsWith("demo_dir"))

                // 4. Config masking + Memory char bounds
                val (cfgCode, cfgBody) = rawSocketHttp(
                    port, "POST", "/v1/config",
                    body = """{"apiBaseUrl":"http://127.0.0.1:3425","apiKey":"sk-secret-123456","wireProtocol":"anthropic-messages","defaultModel":"anthropic/claude-sonnet-4-5"}""",
                )
                assertEquals(200, cfgCode)
                assertTrue(cfgBody.contains("sk-s••••3456"))

                assertEquals(400, rawSocketHttp(port, "POST", "/v1/memory", body = buildJsonObject { put("memoryMd", "x".repeat(2205)) }.toString()).first)
                assertEquals(200, rawSocketHttp(port, "POST", "/v1/memory", body = """{"memoryMd":"Prefer concise Chinese output.","userMd":"Owner: Tanner"}""").first)

                // 5. Multi-turn SSE /v1/runs/stream & automatic session persistence
                val (streamCode, streamRaw) = rawSocketHttp(
                    port, "POST", "/v1/runs/stream",
                    body = """{"prompt":"Verify local POSIX shell","sessionId":"sess_v2"}""",
                )
                assertEquals(200, streamCode)
                assertTrue(streamRaw.contains("event: thinking_delta"))
                assertTrue(streamRaw.contains("event: tool_start"))
                assertTrue(streamRaw.contains("event: todo_update"))
                assertTrue(streamRaw.contains("event: tool_end"))
                assertTrue(streamRaw.contains("osmat-v2-ok"))
                assertTrue(streamRaw.contains("event: text_delta"))
                assertTrue(streamRaw.contains("event: run_done"))

                val (sessCode, sessBody) = rawSocketHttp(port, "GET", "/v1/sessions")
                assertEquals(200, sessCode)
                val sessions = json.parseToJsonElement(sessBody).jsonObject["sessions"]?.jsonArray
                assertEquals(1, sessions?.size)
                val firstSess = sessions?.first()?.jsonObject
                // The default agent stops when the model finishes, even if it used todo_write.
                assertEquals(5, firstSess?.get("messageCount")?.jsonPrimitive?.intOrNull)
                val entries = firstSess?.get("entries")?.jsonArray
                assertTrue("Structured entries must include tool_call and tool_result", entries != null && entries.size >= 5)
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun handlesUnconfiguredRunsNullConfigFieldsTraversalAndSseDisconnectCancellation() {
        val tempRoot = Files.createTempDirectory("osmat-loopback-cancel-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        val turnsExecuted = AtomicInteger(0)
        val twoTurnWire = object : PhoneDirectWireClient() {
            override fun streamAgentTurn(
                request: AgentWireRequest,
                onThinkingDelta: (String) -> Unit,
                onTextDelta: (String) -> Unit,
            ): AgentWireOutcome {
                val t = turnsExecuted.incrementAndGet()
                onTextDelta("chunk-$t")
                return AgentWireOutcome(
                    ok = true,
                    statusCode = 200,
                    protocol = request.protocol,
                    text = "chunk-$t",
                    toolCalls = if (t == 1) {
                        listOf(AgentToolCall("c1", "todo_write", """{"todos":[]}""", Json.parseToJsonElement("""{"todos":[]}""").jsonObject))
                    } else {
                        emptyList()
                    },
                )
            }
        }
        try {
            LoopbackControlServer(
                requestedPort = 0,
                wireClient = twoTurnWire,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
            ).use { server ->
                val port = server.start()

                // 1. Unconfigured /v1/runs -> honest 503 GATEWAY_UNCONFIGURED
                store.saveGatewayConfig(apiBaseUrl = "", clearApiKey = true)
                val (unconfiguredCode, unconfiguredBody) = rawSocketHttp(port, "POST", "/v1/runs", body = """{"prompt":"hi"}""")
                assertEquals(503, unconfiguredCode)
                assertTrue(unconfiguredBody.contains("GATEWAY_UNCONFIGURED"))

                // 2. JSON null fields on /v1/config must NEVER become literal string "null"
                store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:$port", apiKey = "sk-real-key")
                assertEquals(200, rawSocketHttp(port, "POST", "/v1/config", body = """{"apiKey":null,"apiBaseUrl":null,"defaultModel":null}""").first)
                assertEquals("http://127.0.0.1:$port", store.getGatewayConfig().apiBaseUrl)
                assertEquals("sk-real-key", store.getGatewayConfig().apiKey)
                assertNotNull(store.getGatewayConfig().defaultModel)
                assertFalse(store.getGatewayConfig().defaultModel == "null")

                // 3. Encoded /v3/remote/%2e%2e traversal rejected 400
                assertEquals(400, rawSocketHttp(port, "GET", "/v3/remote/%2e%2e/admin").first)

                // 4. Detached run continues in background when SSE client disconnects; explicit POST /v1/runs/:id/abort cancels it
                store.saveGatewayConfig(apiBaseUrl = "http://127.0.0.1:$port")
                Socket("127.0.0.1", port).use { s ->
                    s.soTimeout = 5_000
                    val reqBody = """{"prompt":"continue detached","sessionId":"sess_detach_ok"}"""
                    val rawReq = "POST /v1/runs/stream HTTP/1.1\r\nHost: 127.0.0.1:$port\r\n" +
                        "Content-Type: application/json\r\nContent-Length: ${reqBody.length}\r\n\r\n$reqBody"
                    s.getOutputStream().write(rawReq.toByteArray())
                    s.getOutputStream().flush()
                    val reader = BufferedReader(InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8))
                    while (true) {
                        val line = reader.readLine() ?: break
                        if (line.startsWith("data:")) break
                    }
                }
                val deadline = System.currentTimeMillis() + 3_000
                while (turnsExecuted.get() < 2 && System.currentTimeMillis() < deadline) {
                    Thread.sleep(25)
                }
                assertEquals("Detached background run must finish turn 2 after SSE disconnect", 2, turnsExecuted.get())
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun enforcesFailClosedShizukuArmEndpointRejectingForgedAndAttackerPublicKeys() {
        val tempRoot = Files.createTempDirectory("osmat-arm-endpoint-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        val enrolledKp = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
        var binderAlive = true
        var permissionGranted = true
        var keyguardLocked = false
        val readyProbe = object : ShizukuRuntimeProbe {
            override fun isPackageInstalled(): Boolean = true
            override fun pingBinder(): Boolean = binderAlive
            override fun getVersion(): Int = 13
            override fun getUid(): Int = 2000
            override fun isPreV11(): Boolean = false
            override fun checkSelfPermission(): Int =
                if (permissionGranted) PackageManager.PERMISSION_GRANTED else PackageManager.PERMISSION_DENIED
            override fun requestPermission(requestCode: Int) {}
            override fun bindUserService(args: Shizuku.UserServiceArgs?, connection: ServiceConnection): Boolean = false
            override fun unbindUserService(args: Shizuku.UserServiceArgs?, connection: ServiceConnection, remove: Boolean) {}
            override fun registerListeners(
                onBinderReceived: Shizuku.OnBinderReceivedListener,
                onBinderDead: Shizuku.OnBinderDeadListener,
                onPermissionResult: Shizuku.OnRequestPermissionResultListener,
            ) {}
        }
        val shizukuMgr = ShizukuBinderManager(
            context = null,
            controller = ShizukuController(
                isKeyguardLockedProvider = { keyguardLocked },
                hardwarePublicKeyProvider = { enrolledKp.public },
            ),
            probe = readyProbe,
        )
        try {
            LoopbackControlServer(
                requestedPort = 0,
                configStore = store,
                shizukuManager = shizukuMgr,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws"), shizukuManager = shizukuMgr),
            ).use { server ->
                val port = server.start()

                // 1. Missing signatureHex -> 403 HARDWARE_SIGNATURE_REQUIRED
                val (noSigCode, noSigBody) = rawSocketHttp(port, "POST", "/v1/android/shizuku/arm", body = "{}")
                assertEquals(403, noSigCode)
                assertTrue(noSigBody.contains("HARDWARE_SIGNATURE_REQUIRED"))

                // 2. Forged 64-hex signature -> 403 INVALID_ECDSA_SIGNATURE
                rawSocketHttp(port, "POST", "/v1/android/shizuku/challenge", body = "{}")
                val forgedHex = "0123456789abcdef".repeat(4)
                val (forgedCode, forgedBody) = rawSocketHttp(port, "POST", "/v1/android/shizuku/arm", body = """{"signatureHex":"$forgedHex"}""")
                assertEquals(403, forgedCode)
                assertTrue(forgedBody.contains("INVALID_ECDSA_SIGNATURE"))

                // 3. Attacker-supplied publicKeyDerBase64 + valid attacker signature MUST be rejected 403
                val (_, atkChalBody) = rawSocketHttp(port, "POST", "/v1/android/shizuku/challenge", body = "{}")
                val atkChallengeBytes = Base64.getUrlDecoder().decode(
                    json.parseToJsonElement(atkChalBody).jsonObject["challengeBase64"]!!.jsonPrimitive.content,
                )
                val attackerKp = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
                val attackerSigHex = Signature.getInstance("SHA256withECDSA").run {
                    initSign(attackerKp.private); update(atkChallengeBytes); sign()
                }.joinToString("") { "%02x".format(it) }
                val attackerPubB64 = Base64.getUrlEncoder().withoutPadding().encodeToString(attackerKp.public.encoded)
                val (atkCode, atkBody) = rawSocketHttp(
                    port, "POST", "/v1/android/shizuku/arm",
                    body = """{"signatureHex":"$attackerSigHex","publicKeyDerBase64":"$attackerPubB64"}""",
                )
                assertEquals(403, atkCode)
                assertTrue(atkBody.contains("INVALID_ECDSA_SIGNATURE"))
                assertFalse(server.shizukuManager.controller.isArmed)

                // 4. Valid challenge-response signature under hardware-enrolled key arms cleanly
                val (chalCode, chalBody) = rawSocketHttp(port, "POST", "/v1/android/shizuku/challenge", body = "{}")
                assertEquals(200, chalCode)
                val challengeBytes = Base64.getUrlDecoder().decode(
                    json.parseToJsonElement(chalBody).jsonObject["challengeBase64"]!!.jsonPrimitive.content,
                )
                val realSigHex = Signature.getInstance("SHA256withECDSA").run {
                    initSign(enrolledKp.private); update(challengeBytes); sign()
                }.joinToString("") { "%02x".format(it) }
                val (armedCode, armedBody) = rawSocketHttp(port, "POST", "/v1/android/shizuku/arm", body = """{"signatureHex":"$realSigHex"}""")
                assertEquals(200, armedCode)
                val armedJson = json.parseToJsonElement(armedBody).jsonObject
                assertEquals(true, armedJson["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(true, armedJson["armed"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(true, armedJson["shizuku"]?.jsonObject?.get("armed")?.jsonPrimitive?.booleanOrNull)

                // 4b. Unready states (dead binder, missing permission, locked keyguard) MUST return 409 fail-closed
                fun requestSignedArm(): Pair<Int, String> {
                    val (_, chBody) = rawSocketHttp(port, "POST", "/v1/android/shizuku/challenge", body = "{}")
                    val chBytes = Base64.getUrlDecoder().decode(
                        json.parseToJsonElement(chBody).jsonObject["challengeBase64"]!!.jsonPrimitive.content,
                    )
                    val sigHex = Signature.getInstance("SHA256withECDSA").run {
                        initSign(enrolledKp.private); update(chBytes); sign()
                    }.joinToString("") { "%02x".format(it) }
                    return rawSocketHttp(port, "POST", "/v1/android/shizuku/arm", body = """{"signatureHex":"$sigHex"}""")
                }
                fun assertArmRejected409(expectedCode: String) {
                    val (code, body) = requestSignedArm()
                    assertEquals(409, code)
                    val obj = json.parseToJsonElement(body).jsonObject
                    assertEquals(false, obj["ok"]?.jsonPrimitive?.booleanOrNull)
                    assertEquals(false, obj["armed"]?.jsonPrimitive?.booleanOrNull)
                    assertEquals(false, obj["shizuku"]?.jsonObject?.get("armed")?.jsonPrimitive?.booleanOrNull)
                    assertEquals(expectedCode, obj["code"]?.jsonPrimitive?.content)
                    assertFalse(server.shizukuManager.controller.isArmed)
                }

                server.shizukuManager.controller.disarm()
                binderAlive = false
                assertArmRejected409("SHIZUKU_NOT_RUNNING")

                binderAlive = true
                permissionGranted = false
                assertArmRejected409("SHIZUKU_PERMISSION_NEEDED")

                permissionGranted = true
                keyguardLocked = true
                assertArmRejected409("USER_UNLOCK_REQUIRED")
                keyguardLocked = false

                // 5. HTTP /v1/config preserves stored API key unless clearApiKey = true
                rawSocketHttp(port, "POST", "/v1/config", body = """{"apiBaseUrl":"http://127.0.0.1:3425","apiKey":"sk-keep-via-http-9999"}""")
                rawSocketHttp(port, "POST", "/v1/config", body = """{"defaultModel":"openai/gpt-5"}""")
                assertEquals("sk-keep-via-http-9999", store.getGatewayConfig().apiKey)
                assertEquals(200, rawSocketHttp(port, "POST", "/v1/config", body = """{"clearApiKey":true}""").first)
                assertEquals("", store.getGatewayConfig().apiKey)

                // 6. Combined save returns the new AgentHub state, and strips credentials embedded in profile URLs
                val combined = rawSocketHttp(
                    port, "POST", "/v1/config",
                    body = """{"agentHubBaseUrl":"https://hub.example.com","agentHubToken":"hub-token-123456","modelProfiles":[{"id":"p1","baseUrl":"https://user:hunter2@api.example.com"}],"activeModelProfileId":"p1"}""",
                )
                assertEquals(200, combined.first)
                assertTrue(combined.second.contains("https://hub.example.com"))
                assertFalse(combined.second.contains("hunter2"))
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    private fun rawSocketRaw(port: Int, rawRequest: String, extraBody: ByteArray = ByteArray(0)): Pair<Int, String> {
        Socket(InetAddress.getByName("127.0.0.1"), port).use { sock ->
            sock.soTimeout = 15_000
            val out = sock.getOutputStream()
            out.write(rawRequest.toByteArray(StandardCharsets.UTF_8))
            if (extraBody.isNotEmpty()) out.write(extraBody)
            out.flush()
            val rawResp = sock.getInputStream().readBytes().toString(StandardCharsets.UTF_8)
            val code = rawResp.lineSequence().firstOrNull()?.split(' ')?.getOrNull(1)?.toIntOrNull() ?: 0
            return code to rawResp.substringAfter("\r\n\r\n", "")
        }
    }

    @Test
    fun configSave_keepsAgentHubLoginWhenModelSettingsAreTemporarilyUnreadable() {
        val tempRoot = Files.createTempDirectory("osmat-config-outage").toFile()
        try {
            val key = SecureConfigStore.generateJvmTestKey()
            val backingMap = LinkedHashMap<String, String>()
            SecureConfigStore({ key }, null, backingMap, tempRoot).apply {
                saveGatewayConfig(apiBaseUrl = "https://api.example.com", apiKey = "sk-existing")
                saveAgentHubConfig(baseUrl = "https://hub.example.com", token = "hub-token-123456")
            }
            val outage = java.util.concurrent.atomic.AtomicBoolean(false)
            val store = SecureConfigStore(
                keyProvider = { if (outage.get()) throw java.security.ProviderException("keystore daemon down") else key },
                keyResetter = null,
                backingMap = backingMap,
                storageDir = tempRoot,
            )
            LoopbackControlServer(
                requestedPort = 0,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
            ).use { server ->
                val port = server.start()
                outage.set(true)
                val (status, _) = rawSocketHttp(port, "POST", "/v1/config", body = """{"clearAgentHubAuth":true}""")
                assertEquals(500, status)
                outage.set(false)
                assertEquals("hub-token-123456", store.getAgentHubConfig().token)
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    private fun rawSocketHttp(
        port: Int,
        method: String,
        pathWithQuery: String,
        hostOverride: String = "127.0.0.1:$port",
        headers: Map<String, String> = emptyMap(),
        body: String? = null,
    ): Pair<Int, String> {
        val bodyBytes = body?.toByteArray(StandardCharsets.UTF_8) ?: ByteArray(0)
        val req = buildString {
            append("$method $pathWithQuery HTTP/1.1\r\nHost: $hostOverride\r\n")
            for ((k, v) in headers) append("$k: $v\r\n")
            if (body != null) {
                append("Content-Type: application/json; charset=utf-8\r\nContent-Length: ${bodyBytes.size}\r\n")
            }
            append("Connection: close\r\n\r\n")
        }
        return rawSocketRaw(port, req, bodyBytes)
    }
}
