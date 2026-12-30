package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.dovet.DovetGatewayClient
import dev.tanner.osmat.dovet.DovetGuards
import dev.tanner.osmat.dovet.DovetHttpTransport
import dev.tanner.osmat.keepalive.LoopbackDovetRoutes
import dev.tanner.osmat.keepalive.LoopbackHttpCodec
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.InetSocketAddress
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * JVM regression tests for Dovet disabled route gate, workspace pull jail,
 * upload UUID validation, percent-only header decoding, and Relay v2 `msg` parsing.
 * Author: Tanner
 */
class DovetHardeningTest {
    private val json = Json { ignoreUnknownKeys = true }

    private fun parseHttpStatusAndBody(rawResponse: String): Pair<Int, String> {
        val statusLine = rawResponse.substringBefore("\r\n")
        val status = statusLine.split(' ').getOrNull(1)?.toIntOrNull() ?: -1
        val body = rawResponse.substringAfter("\r\n\r\n", "")
        return status to body
    }

    private fun dispatch(
        routes: LoopbackDovetRoutes,
        method: String,
        path: String,
        query: Map<String, String> = emptyMap(),
        headers: Map<String, String> = emptyMap(),
        body: String = "",
        bodyBytes: ByteArray = body.toByteArray(StandardCharsets.UTF_8),
    ): Pair<Int, String> {
        val req = LoopbackHttpCodec.ParsedHttpRequest(
            method = method,
            path = path,
            query = query,
            rawHeaders = headers,
            body = body,
            bodyBytes = bodyBytes,
        )
        val out = ByteArrayOutputStream()
        val handled = routes.tryHandle(req, out, "127.0.0.1", 4391)
        assertTrue("Expected route $method $path to be handled", handled)
        return parseHttpStatusAndBody(out.toString(StandardCharsets.UTF_8.name()))
    }

    @Test
    fun `blocks all operational Dovet routes and client methods with 409 DOVET_PLUGIN_DISABLED and zero outbound requests when disabled`() {
        val outboundHits = AtomicInteger(0)
        val relay = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val wsDir = Files.createTempDirectory("osmat-dovet-disabled-ws-").toFile()
        try {
            relay.createContext("/") { ex ->
                outboundHits.incrementAndGet()
                val body = if (ex.requestURI.path == "/server") {
                    """{"auth":false,"protocolVersion":2,"capabilities":["rooms"]}"""
                } else {
                    """{"code":200,"result":{"rooms":[],"channels":[],"items":[]}}"""
                }.toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            relay.start()

            val baseUrl = "http://127.0.0.1:${relay.address.port}"
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            val client = DovetGatewayClient(store, json)
            client.saveConfig(enabled = false, serverUrl = baseUrl, authCode = "secret-token", defaultRoom = "osmat")
            val routes = LoopbackDovetRoutes(json, client) { wsDir }

            // 1. Operational routes must return 409 DOVET_PLUGIN_DISABLED without touching relay
            val operationalRequests = listOf(
                Triple("GET", "/v1/plugins/dovet/stream", ""),
                Triple("GET", "/v1/plugins/dovet/rooms", ""),
                Triple("GET", "/v1/plugins/dovet/channels", ""),
                Triple("PUT", "/v1/plugins/dovet/channels", """{"room":"work","title":"Work"}"""),
                Triple("POST", "/v1/plugins/dovet/channels/work", """{"title":"Work"}"""),
                Triple("DELETE", "/v1/plugins/dovet/channels/work", ""),
                Triple("GET", "/v1/plugins/dovet/messages", ""),
                Triple("POST", "/v1/plugins/dovet/text", """{"text":"hi"}"""),
                Triple("POST", "/v1/plugins/dovet/upload", "payload"),
                Triple("POST", "/v1/plugins/dovet/deliver", """{"text":"hi"}"""),
                Triple("POST", "/v1/plugins/dovet/pull", """{"messageId":1}"""),
                Triple("DELETE", "/v1/plugins/dovet/revoke/42", ""),
                Triple("DELETE", "/v1/plugins/dovet/messages/42", ""),
                Triple("GET", "/v1/plugins/dovet/file/0123456789abcdef0123456789abcdef/a.txt", ""),
            )
            for ((method, path, body) in operationalRequests) {
                val (status, respBody) = dispatch(routes, method, path, body = body)
                assertEquals("Expected 409 for $method $path", 409, status)
                val obj = json.parseToJsonElement(respBody).jsonObject
                assertEquals("DOVET_PLUGIN_DISABLED", obj["code"]?.jsonPrimitive?.contentOrNull)
            }

            // 2. Direct DovetGatewayClient methods must also return 409 DOVET_PLUGIN_DISABLED with zero outbound calls
            val directResults = listOf(
                "listRooms" to client.listRooms(),
                "listChannels" to client.listChannels(),
                "upsertChannel" to client.upsertChannel("work", "Work", "custom", null, null, false),
                "deleteChannel" to client.deleteChannel("work"),
                "revokeMessage" to client.revokeMessage(42, "osmat"),
            )
            for ((name, res) in directResults) {
                assertFalse("Expected $name to fail when disabled", res.ok)
                assertEquals("Expected 409 from $name", 409, res.status)
                val obj = json.parseToJsonElement(res.bodyJson).jsonObject
                assertEquals("DOVET_PLUGIN_DISABLED", obj["code"]?.jsonPrimitive?.contentOrNull)
            }
            assertEquals("Disabled state must trigger zero outbound requests", 0, outboundHits.get())

            // 3. /config remains accessible; /probe without draft serverUrl returns 403 DOVET_PLUGIN_DISABLED with zero outbound requests
            val (cfgStatus, _) = dispatch(routes, "GET", "/v1/plugins/dovet/config")
            assertEquals(200, cfgStatus)
            for (disabledBody in listOf("{}", """{"serverUrl":"   "}""")) {
                val (probeStatus, probeBody) = dispatch(routes, "POST", "/v1/plugins/dovet/probe", body = disabledBody)
                assertEquals("Expected 403 for disabled probe body=$disabledBody", 403, probeStatus)
                val probeObj = json.parseToJsonElement(probeBody).jsonObject
                assertEquals(false, probeObj["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("DOVET_PLUGIN_DISABLED", probeObj["code"]?.jsonPrimitive?.contentOrNull)
                assertEquals("DOVET_PLUGIN_DISABLED", probeObj["error"]?.jsonPrimitive?.contentOrNull)
                assertEquals(false, probeObj["enabled"]?.jsonPrimitive?.booleanOrNull)
                assertTrue(probeObj["message"]?.jsonPrimitive?.contentOrNull?.isNotBlank() == true)
            }
            assertEquals("Disabled probe without draft serverUrl must trigger zero outbound requests", 0, outboundHits.get())

            // 4. Explicit draft serverUrl probe still works while disabled
            val (draftStatus, _) = dispatch(routes, "POST", "/v1/plugins/dovet/probe", body = """{"serverUrl":"$baseUrl"}""")
            assertEquals(200, draftStatus)
            assertTrue("Explicit draft probe should reach relay", outboundHits.get() > 0)
        } finally {
            relay.stop(0)
            wsDir.deleteRecursively()
        }
    }

    @Test
    fun `pullFile rejects dot, sensitive directories, ADS, 8-3 names, and symlink targets or parents without writing temp files`() {
        val wsDir = Files.createTempDirectory("osmat-dovet-pull-jail-ws-").toFile()
        val outsideDir = Files.createTempDirectory("osmat-dovet-pull-jail-out-").toFile()
        val outsideFile = File(outsideDir, "victim.txt").apply { writeText("ORIGINAL_OUTSIDE", StandardCharsets.UTF_8) }
        val insideSafe = File(wsDir, "safe.txt").apply { writeText("ORIGINAL_INSIDE", StandardCharsets.UTF_8) }

        val targetSymlink = File(wsDir, "link-file.txt")
        val parentSymlink = File(wsDir, "link-dir")
        val danglingParentSymlink = File(wsDir, "dangling-dir")
        Files.createSymbolicLink(targetSymlink.toPath(), outsideFile.toPath())
        Files.createSymbolicLink(parentSymlink.toPath(), outsideDir.toPath())
        Files.createSymbolicLink(danglingParentSymlink.toPath(), File(outsideDir, "nonexistent-sub").toPath())

        val validCache = "0123456789abcdef0123456789abcdef"
        val fileDownloadHits = AtomicInteger(0)
        val relay = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            relay.createContext("/messages") { ex ->
                val body = """{"code":200,"result":{"items":[{"id":7,"type":"file","room":"osmat","name":"payload.txt","size":12,"cache":"$validCache"}]}}"""
                    .toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            relay.createContext("/file/") { ex ->
                fileDownloadHits.incrementAndGet()
                val body = "OVERWRITTEN!".toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            relay.start()

            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            val client = DovetGatewayClient(store, json)
            client.saveConfig(enabled = true, serverUrl = "http://127.0.0.1:${relay.address.port}", defaultRoom = "osmat")

            val blockedCases = listOf(
                "." to 400,
                "./" to 400,
                "a/./b.txt" to 400,
                "../escape.txt" to 400,
                "bad\u0000.txt" to 400,
                ".git/hooks/pre-commit" to 403,
                ".git./hooks/pre-commit" to 403,
                ".ssh/authorized_keys" to 403,
                ".osmat-data/config.json" to 403,
                "notes.txt:ads" to 403,
                "GIT~1/config" to 403,
                "link-file.txt" to 403,
                "link-dir/nested/pwn.txt" to 403,
                "dangling-dir/nested/pwn.txt" to 403,
            )
            for ((destPath, expectedStatus) in blockedCases) {
                val res = client.pullFile(wsDir, messageId = 7, room = "osmat", destPath = destPath)
                assertFalse("Expected pullFile to reject '$destPath'", res.ok)
                assertEquals("Unexpected status for '$destPath': ${res.bodyJson}", expectedStatus, res.status)
            }

            assertEquals("Blocked pulls must fail before downloading file bytes", 0, fileDownloadHits.get())
            assertEquals("ORIGINAL_OUTSIDE", outsideFile.readText(StandardCharsets.UTF_8))
            assertEquals("ORIGINAL_INSIDE", insideSafe.readText(StandardCharsets.UTF_8))
            assertFalse(File(outsideDir, "nested").exists())
            assertFalse(File(outsideDir, "nonexistent-sub").exists())
            val strayTemps = wsDir.walkTopDown().filter { it.name.contains(".dovet.tmp-") }.toList() +
                outsideDir.walkTopDown().filter { it.name.contains(".dovet.tmp-") }.toList()
            assertTrue("Expected zero temp files, found $strayTemps", strayTemps.isEmpty())

            // Valid relative path still succeeds
            val okRes = client.pullFile(wsDir, messageId = 7, room = "osmat", destPath = "downloads/ok.txt")
            assertTrue("Expected valid pull to succeed: ${okRes.bodyJson}", okRes.ok)
            assertEquals("OVERWRITTEN!", File(wsDir, "downloads/ok.txt").readText(StandardCharsets.UTF_8))
            assertEquals(1, fileDownloadHits.get())
        } finally {
            relay.stop(0)
            wsDir.deleteRecursively()
            outsideDir.deleteRecursively()
        }
    }

    @Test
    fun `uploadChunkedStream rejects traversal and query-injected UUIDs before chunk or finish POSTs`() {
        val returnedUuid = AtomicReference("../other")
        val chunkHits = AtomicInteger(0)
        val finishHits = AtomicInteger(0)
        val relay = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            relay.createContext("/upload/chunk") { ex ->
                if (ex.requestURI.path == "/upload/chunk") {
                    ex.requestBody.readBytes()
                    val body = """{"code":200,"result":{"uuid":"${returnedUuid.get()}"}}""".toByteArray(StandardCharsets.UTF_8)
                    ex.sendResponseHeaders(200, body.size.toLong())
                    ex.responseBody.use { it.write(body) }
                } else {
                    chunkHits.incrementAndGet()
                    ex.requestBody.readBytes()
                    val body = """{"code":200}""".toByteArray(StandardCharsets.UTF_8)
                    ex.sendResponseHeaders(200, body.size.toLong())
                    ex.responseBody.use { it.write(body) }
                }
            }
            relay.createContext("/upload/finish/") { ex ->
                finishHits.incrementAndGet()
                val body = """{"code":200,"result":{"id":9,"name":"a.txt","cache":"u1"}}""".toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            relay.start()

            val baseUrl = "http://127.0.0.1:${relay.address.port}"
            for (badUuid in listOf("../other", "abc?x=1", ".", "..", "a/b", "id#frag", "x".repeat(65))) {
                returnedUuid.set(badUuid)
                val (status, body) = DovetHttpTransport.uploadChunkedStream(
                    json = json,
                    baseUrl = baseUrl,
                    authCode = "",
                    targetRoom = "osmat",
                    senderId = "osmat",
                    senderName = "Osma",
                    metaJson = "{}",
                    safeName = "a.txt",
                    totalBytes = 4L,
                ) { consumer -> consumer("test".toByteArray()) }
                assertEquals("Expected 502 for bad uuid '$badUuid'", 502, status)
                assertEquals(
                    "DOVET_UPLOAD_INIT_FAILED",
                    json.parseToJsonElement(body).jsonObject["code"]?.jsonPrimitive?.contentOrNull,
                )
            }
            assertEquals("No chunk POSTs should fire for invalid UUIDs", 0, chunkHits.get())
            assertEquals("No finish POSTs should fire for invalid UUIDs", 0, finishHits.get())

            // Short valid ID "u1" remains accepted
            returnedUuid.set("u1")
            val (okStatus, _) = DovetHttpTransport.uploadChunkedStream(
                json = json,
                baseUrl = baseUrl,
                authCode = "",
                targetRoom = "osmat",
                senderId = "osmat",
                senderName = "Osma",
                metaJson = "{}",
                safeName = "a.txt",
                totalBytes = 4L,
            ) { consumer -> consumer("test".toByteArray()) }
            assertEquals(200, okStatus)
            assertEquals(1, chunkHits.get())
            assertEquals(1, finishHits.get())
        } finally {
            relay.stop(0)
        }
    }

    @Test
    fun `headerDecoded preserves literal plus in X-Dovet-Idempotency-Key and parseEnvelope surfaces Relay v2 msg`() {
        val wsDir = Files.createTempDirectory("osmat-dovet-header-ws-").toFile()
        val capturedMeta = AtomicReference<String?>(null)
        val relay = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            relay.createContext("/text") { ex ->
                capturedMeta.set(ex.requestHeaders.getFirst("X-Dovet-Meta"))
                ex.requestBody.readBytes()
                val body = """{"code":200,"result":{"id":55,"room":"osmat","url":"http://127.0.0.1/text/55"}}"""
                    .toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            relay.start()

            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            val client = DovetGatewayClient(store, json)
            client.saveConfig(enabled = true, serverUrl = "http://127.0.0.1:${relay.address.port}", defaultRoom = "osmat")
            val routes = LoopbackDovetRoutes(json, client) { wsDir }

            assertEquals("abc+123+xyz", routes.headerDecoded(mapOf("X-Dovet-Idempotency-Key" to "abc+123+xyz"), "x-dovet-idempotency-key"))
            assertEquals("a+b c", routes.headerDecoded(mapOf("X-Dovet-Idempotency-Key" to "a+b%20c"), "x-dovet-idempotency-key"))
            assertEquals("raw%ZZ+key", routes.headerDecoded(mapOf("X-Dovet-Idempotency-Key" to "raw%ZZ+key"), "x-dovet-idempotency-key"))

            val (status, _) = dispatch(
                routes = routes,
                method = "POST",
                path = "/v1/plugins/dovet/text",
                headers = mapOf("X-Dovet-Idempotency-Key" to "idem+plus+key"),
                body = """{"text":"hello"}""",
            )
            assertEquals(200, status)
            val metaRaw = capturedMeta.get()
            assertNotNull(metaRaw)
            val metaObj = json.parseToJsonElement(URLDecoder.decode(metaRaw!!, "UTF-8")).jsonObject
            assertEquals("idem+plus+key", metaObj["clientMessageId"]?.jsonPrimitive?.contentOrNull)

            // Relay v2 `msg` parsing (top-level `msg` and nested `error.msg`)
            val topMsgResp = DovetHttpTransport.RawHttpResp(true, 200, """{"code":429,"msg":"rate limit exceeded"}""")
            val (_, topErr) = DovetHttpTransport.parseEnvelope(json, topMsgResp, "fallback")
            assertNotNull(topErr)
            assertEquals(429, topErr!!.first)
            assertEquals("rate limit exceeded", json.parseToJsonElement(topErr.second).jsonObject["message"]?.jsonPrimitive?.contentOrNull)

            val nestedMsgResp = DovetHttpTransport.RawHttpResp(true, 200, """{"code":403,"error":{"msg":"relay v2 auth denied"}}""")
            val (_, nestedErr) = DovetHttpTransport.parseEnvelope(json, nestedMsgResp, "fallback")
            assertNotNull(nestedErr)
            assertEquals(403, nestedErr!!.first)
            assertEquals("DOVET_AUTH_FAILED", json.parseToJsonElement(nestedErr.second).jsonObject["code"]?.jsonPrimitive?.contentOrNull)
            assertEquals("relay v2 auth denied", json.parseToJsonElement(nestedErr.second).jsonObject["message"]?.jsonPrimitive?.contentOrNull)
        } finally {
            relay.stop(0)
            wsDir.deleteRecursively()
        }
    }

    @Test
    fun `validateServerUrl blocks all 19 cloud metadata SSRF vectors plus IPv6 zone-ID variants`() {
        val blockedUrls = listOf(
            "http://169.254.169.254/latest/meta-data/",
            "https://169.254.169.254/latest/meta-data/",
            "https://169.254.0.1/",
            "https://[::ffff:169.254.169.254]/latest/meta-data/",
            "http://[::ffff:169.254.169.254]/latest/meta-data/",
            "https://[0:0:0:0:0:ffff:a9fe:a9fe]/latest/meta-data/",
            "https://[::169.254.169.254]/",
            "https://[::a9fe:a9fe]/",
            "https://[::ffff:0:169.254.169.254]/",
            "https://[::ffff:0:a9fe:a9fe]/",
            "https://[64:ff9b::169.254.169.254]/",
            "https://[64:ff9b::a9fe:a9fe]/",
            "https://[fd00:ec2::254]/latest/meta-data/",
            "https://[fd00:0ec2:0000:0000:0000:0000:0000:0254]/latest/meta-data/",
            "https://metadata.google.internal/computeMetadata/v1/",
            "https://metadata.google.internal./computeMetadata/v1/",
            "https://METADATA.GOOGLE.INTERNAL.../computeMetadata/v1/",
            "https://metadata.goog/",
            "https://metadata.goog./",
            "https://[fd00:ec2::254%25eth0]/latest/meta-data/",
            "https://[fd00:ec2::254%eth0]/latest/meta-data/",
            "https://[::ffff:169.254.169.254%25eth0]/",
            "https://[::ffff:169.254.169.254%eth0]/",
        )
        for (url in blockedUrls) {
            val err = runCatching { DovetGuards.validateServerUrl(url) }.exceptionOrNull()
            assertTrue("Expected DovetUrlException for $url, got $err", err is DovetGuards.DovetUrlException)
            assertEquals("Unexpected error code for $url", "DOVET_METADATA_BLOCKED", (err as DovetGuards.DovetUrlException).code)
        }
    }

    @Test
    fun `validateServerUrl preserves valid local LAN Tailnet and HTTPS relays while rejecting public plaintext HTTP`() {
        assertEquals("http://localhost:8080", DovetGuards.validateServerUrl("http://localhost:8080/"))
        assertEquals("http://localhost:8080", DovetGuards.validateServerUrl("http://localhost.:8080/"))
        assertEquals("http://127.0.0.1:8080/relay", DovetGuards.validateServerUrl("http://127.0.0.1:8080/relay/"))
        assertEquals("http://[::1]:8080", DovetGuards.validateServerUrl("http://[::1]:8080/"))
        assertEquals("http://10.0.0.8:8080", DovetGuards.validateServerUrl("http://10.0.0.8:8080"))
        assertEquals("http://172.16.4.2:8080", DovetGuards.validateServerUrl("http://172.16.4.2:8080"))
        assertEquals("http://192.168.1.25:8080", DovetGuards.validateServerUrl("http://192.168.1.25:8080"))
        assertEquals("http://100.64.12.34:8080", DovetGuards.validateServerUrl("http://100.64.12.34:8080"))
        assertEquals("http://dovet.tailnet.ts.net:8080", DovetGuards.validateServerUrl("http://dovet.tailnet.ts.net:8080"))
        assertEquals("http://nas.local:8080", DovetGuards.validateServerUrl("http://nas.local:8080"))
        assertEquals("https://relay.example.com/v2", DovetGuards.validateServerUrl("https://relay.example.com/v2/"))

        val err = runCatching { DovetGuards.validateServerUrl("http://relay.example.com") }.exceptionOrNull()
        assertTrue("Expected DovetUrlException for public http", err is DovetGuards.DovetUrlException)
        assertEquals("DOVET_HTTPS_REQUIRED", (err as DovetGuards.DovetUrlException).code)
    }

    @Test
    fun `deliver blocks workspace symlinks pointing to sidecar or temp files unless allowSidecar is true`() {
        val wsDir = Files.createTempDirectory("osmat-dovet-symlink-sidecar-ws-").toFile()
        val uploadHits = AtomicInteger(0)
        val relay = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            val shaTarget = File(wsDir, "app.apk.sha256").apply { writeText("deadbeef  app.apk\n", StandardCharsets.UTF_8) }
            val tmpTarget = File(wsDir, "build.tmp").apply { writeText("temp-bytes", StandardCharsets.UTF_8) }
            Files.createSymbolicLink(File(wsDir, "release.apk").toPath(), shaTarget.toPath())
            Files.createSymbolicLink(File(wsDir, "report.pdf").toPath(), tmpTarget.toPath())

            relay.createContext("/upload/chunk") { ex ->
                uploadHits.incrementAndGet()
                ex.requestBody.readBytes()
                val body = if (ex.requestURI.path == "/upload/chunk") {
                    """{"code":200,"result":{"uuid":"u1"}}"""
                } else {
                    """{"code":200}"""
                }.toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            relay.createContext("/upload/finish/") { ex ->
                uploadHits.incrementAndGet()
                val body = """{"code":200,"result":{"id":77,"name":"app.apk.sha256","cache":"u1"}}"""
                    .toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            relay.start()

            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            val client = DovetGatewayClient(store, json)
            client.saveConfig(enabled = true, serverUrl = "http://127.0.0.1:${relay.address.port}", defaultRoom = "osmat")

            for (symlinkName in listOf("release.apk", "report.pdf")) {
                val blocked = client.deliver(workspaceRoot = wsDir, relPath = symlinkName, allowSidecar = false)
                assertFalse("Expected symlink '$symlinkName' to be blocked", blocked.ok)
                assertEquals(400, blocked.status)
                val obj = json.parseToJsonElement(blocked.bodyJson).jsonObject
                assertEquals("DOVET_SIDECAR_BLOCKED", obj["code"]?.jsonPrimitive?.contentOrNull)
            }
            assertEquals("Blocked sidecar symlinks must trigger zero outbound uploads", 0, uploadHits.get())

            val allowed = client.deliver(workspaceRoot = wsDir, relPath = "release.apk", allowSidecar = true)
            assertTrue("Expected allowSidecar=true to succeed: ${allowed.bodyJson}", allowed.ok)
            assertEquals(200, allowed.status)
            assertTrue("Expected upload endpoints to be invoked when allowSidecar=true", uploadHits.get() > 0)
        } finally {
            relay.stop(0)
            wsDir.deleteRecursively()
        }
    }
}
