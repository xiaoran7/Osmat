package dev.tanner.osmat

import com.sun.net.httpserver.HttpServer
import dev.tanner.osmat.dovet.DovetGatewayClient
import dev.tanner.osmat.dovet.DovetGuards
import dev.tanner.osmat.dovet.DovetSendDeduplicator
import dev.tanner.osmat.keepalive.OnDeviceAgentRunner
import dev.tanner.osmat.security.SecureConfigStore
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.InetSocketAddress
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicReference

/**
 * JVM unit & loopback integration tests for Android Edge [DovetGatewayClient] & opt-in tool specs.
 * Author: Tanner
 */
class DovetGatewayClientTest {
    private val json = Json { ignoreUnknownKeys = true }

    @Test
    fun `blocks sensitive outbound file paths and masks authCode with origin-change wipe`() {
        assertNotNull(DovetGatewayClient.checkOutboundPathSafety(".env"))
        assertNotNull(DovetGatewayClient.checkOutboundPathSafety("keys/release.keystore"))
        assertNotNull(DovetGatewayClient.checkOutboundPathSafety("../escape.txt"))
        assertNull(DovetGatewayClient.checkOutboundPathSafety("out/build-v2.apk"))
        assertNotNull(DovetGatewayClient.checkDeliverableQuality("SHA256SUMS.txt"))
        assertNotNull(DovetGatewayClient.checkDeliverableQuality("app-release.apk.sha256"))
        assertNull(DovetGatewayClient.checkDeliverableQuality("out/build-v2.apk"))

        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
        val client = DovetGatewayClient(store, json)
        client.saveConfig(
            enabled = true,
            serverUrl = "https://clip.example.com",
            authCode = "my-dovet-secret-token",
            defaultRoom = "osmat",
            senderName = "Osma",
        )
        val pub = client.publicConfigJson()
        assertEquals(true, pub["enabled"]?.jsonPrimitive?.booleanOrNull)
        assertEquals(true, pub["hasAuthCode"]?.jsonPrimitive?.booleanOrNull)
        assertEquals("https://clip.example.com", pub["effectiveServerUrl"]?.jsonPrimitive?.contentOrNull)
        assertEquals(true, pub["enableAgentTools"]?.jsonPrimitive?.booleanOrNull)
        assertFalse(pub.toString().contains("my-dovet-secret-token"))

        // Origin change without new authCode wipes stored secret
        client.saveConfig(serverUrl = "https://clip-other.example.com")
        assertEquals(false, client.publicConfigJson()["hasAuthCode"]?.jsonPrimitive?.booleanOrNull)
    }

    @Test
    fun `injects dovet agent tools ONLY when enabled`() {
        val disabledNames = OnDeviceAgentRunner.buildToolSpecs(dovetEnabled = false).map { it.name }
        assertFalse("dovet_deliver" in disabledNames)
        assertFalse("dovet_inbox" in disabledNames)
        assertFalse("dovet_pull" in disabledNames)
        assertFalse("dovet_rooms" in disabledNames)

        val enabledNames = OnDeviceAgentRunner.buildToolSpecs(dovetEnabled = true).map { it.name }
        assertTrue("dovet_deliver" in enabledNames)
        assertTrue("dovet_inbox" in enabledNames)
        assertTrue("dovet_pull" in enabledNames)
        assertTrue("dovet_rooms" in enabledNames)
    }

    @Test
    fun `executes live Relay v2 probe, chunked file upload, inbox list and pull into workspace`() {
        val wsDir = Files.createTempDirectory("osmat-dovet-android-ws").toFile()
        File(wsDir, "summary.txt").writeText("Hello Android Dovet!", StandardCharsets.UTF_8)
        File(wsDir, ".env").writeText("SECRET=1", StandardCharsets.UTF_8)

        val uploaded = LinkedHashMap<String, Pair<String, ByteArrayOutputStream>>()
        val storedFiles = LinkedHashMap<String, Pair<String, ByteArray>>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            server.createContext("/server") { ex ->
                val body = """{"server":"ws://127.0.0.1/push","auth":true,"protocolVersion":2,"capabilities":["rooms"]}"""
                    .toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            server.createContext("/rooms") { ex ->
                val auth = ex.requestHeaders.getFirst("Authorization")
                if (auth != "Bearer pass-123456") {
                    ex.sendResponseHeaders(401, -1)
                    ex.close()
                    return@createContext
                }
                val body = """{"code":200,"result":{"rooms":[{"room":"osmat","count":1}]}}""".toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            server.createContext("/upload/chunk") { ex ->
                val path = ex.requestURI.path
                val payload = ex.requestBody.readBytes()
                if (path == "/upload/chunk") {
                    val name = String(payload, StandardCharsets.UTF_8)
                    uploaded["u1"] = name to ByteArrayOutputStream()
                    val body = """{"code":200,"result":{"uuid":"u1"}}""".toByteArray(StandardCharsets.UTF_8)
                    ex.sendResponseHeaders(200, body.size.toLong())
                    ex.responseBody.use { it.write(body) }
                } else {
                    val uuid = path.substringAfterLast('/')
                    uploaded[uuid]?.second?.write(payload)
                    val body = """{"code":200}""".toByteArray(StandardCharsets.UTF_8)
                    ex.sendResponseHeaders(200, body.size.toLong())
                    ex.responseBody.use { it.write(body) }
                }
            }
            server.createContext("/upload/finish/") { ex ->
                val uuid = ex.requestURI.path.substringAfterLast('/')
                val pair = uploaded[uuid]!!
                val bytes = pair.second.toByteArray()
                storedFiles[uuid] = pair.first to bytes
                val body = """{"code":200,"result":{"id":77,"room":"osmat","name":"${pair.first}","size":${bytes.size},"cache":"$uuid"}}"""
                    .toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            server.createContext("/messages") { ex ->
                val pair = storedFiles["u1"]
                val items = if (pair != null) {
                    """[{"id":77,"type":"file","room":"osmat","name":"${pair.first}","size":${pair.second.size},"cache":"u1","sender":"osmat","time":1700000000}]"""
                } else {
                    "[]"
                }
                val body = """{"code":200,"result":{"room":"osmat","items":$items}}""".toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            server.createContext("/file/") { ex ->
                val bytes = storedFiles["u1"]?.second ?: ByteArray(0)
                ex.sendResponseHeaders(200, bytes.size.toLong())
                ex.responseBody.use { it.write(bytes) }
            }
            server.start()

            val baseUrl = "http://127.0.0.1:${server.address.port}"
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            val client = DovetGatewayClient(store, json)
            client.saveConfig(enabled = true, serverUrl = baseUrl, authCode = "pass-123456", defaultRoom = "osmat")

            val probeRes = client.probe()
            assertTrue(probeRes.ok)
            val probeJson = json.parseToJsonElement(probeRes.bodyJson).jsonObject
            assertEquals(2, probeJson["protocolVersion"]?.jsonPrimitive?.intOrNull)

            val blocked = client.deliver(wsDir, relPath = ".env")
            assertFalse(blocked.ok)
            assertEquals(403, blocked.status)

            val delivered = client.deliver(wsDir, relPath = "summary.txt", summary = "Test")
            assertTrue(delivered.ok)
            val delJson = json.parseToJsonElement(delivered.bodyJson).jsonObject
            assertEquals(77, delJson["fileMessageId"]?.jsonPrimitive?.intOrNull)

            val inbox = client.listMessages(room = "osmat", limit = 10, includeRooms = false)
            assertTrue(inbox.ok)
            val inboxItems = json.parseToJsonElement(inbox.bodyJson).jsonObject["items"]!!.jsonArray
            assertEquals(1, inboxItems.size)

            val pulled = client.pullFile(wsDir, messageId = 77, room = "osmat")
            assertTrue(pulled.ok)
            val pulledJson = json.parseToJsonElement(pulled.bodyJson).jsonObject
            assertEquals(".dovet-inbox/summary.txt", pulledJson["relativePath"]?.jsonPrimitive?.contentOrNull)
            assertEquals("Hello Android Dovet!", pulledJson["textPreview"]?.jsonPrimitive?.contentOrNull)
            val pulledFile = File(wsDir, ".dovet-inbox/summary.txt")
            assertTrue(pulledFile.isFile)
            assertEquals("Hello Android Dovet!", pulledFile.readText(StandardCharsets.UTF_8))
        } finally {
            server.stop(0)
            wsDir.deleteRecursively()
        }
    }

    @Test
    fun `blocks public HTTP, IMDS, NTFS ADS, cloud secret dirs, and streams 150KB downloads with local proxy rewrite`() {
        // 1. URL transport policy: block public http://, userInfo, and cloud metadata IPs
        assertTrue(runCatching { DovetGuards.validateServerUrl("http://clip.public.example.com") }.isFailure)
        assertTrue(runCatching { DovetGuards.validateServerUrl("https://user:pass@clip.example.com") }.isFailure)
        assertTrue(runCatching { DovetGuards.validateServerUrl("http://169.254.169.254") }.isFailure)
        assertEquals("https://clip.example.com", DovetGuards.validateServerUrl("clip.example.com/"))
        assertEquals("http://100.64.0.42:8090", DovetGuards.validateServerUrl("http://100.64.0.42:8090/"))

        // 2. Sensitive file patterns: *.env, NTFS ADS ':', trailing dots, .aws/.kube/.gnupg/.codex/.claude, data/config.json
        for (blockedPath in listOf(
            "production.env",
            ".env...",
            "auth.json::\$DATA",
            "secret.txt:ads",
            ".aws/credentials",
            ".kube/config",
            ".gnupg/secring.gpg",
            ".codex/auth.json",
            ".claude/settings.json",
            "data/config.json",
        )) {
            assertNotNull("Expected Dovet fence to block $blockedPath", DovetGuards.checkOutboundPathSafety(blockedPath))
        }

        // 3. Envelope code >= 400 error check, fileUrl local proxy rewrite, beforeId = messageId + 1, and 64 KB streaming pull
        val wsDir = Files.createTempDirectory("osmat-dovet-stream-").toFile()
        val validCache = "0123456789abcdef0123456789abcdef"
        val largePayload = ByteArray(150 * 1024) { (it % 251).toByte() }
        val capturedMessagesQuery = AtomicReference("")
        var returnEnvelopeError = false
        val relay = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            relay.createContext("/rooms") { ex ->
                val body = if (returnEnvelopeError) {
                    """{"code":403,"message":"Envelope denied"}"""
                } else {
                    """{"code":200,"result":{"rooms":[]}}"""
                }.toByteArray()
                ex.sendResponseHeaders(200, body.size.toLong()); ex.responseBody.use { it.write(body) }
            }
            relay.createContext("/messages") { ex ->
                capturedMessagesQuery.set(ex.requestURI.rawQuery.orEmpty())
                val body = """{"code":200,"result":{"items":[{"id":42,"type":"file","room":"osmat","name":"pkg.bin","size":${largePayload.size},"cache":"$validCache"}]}}"""
                    .toByteArray()
                ex.sendResponseHeaders(200, body.size.toLong()); ex.responseBody.use { it.write(body) }
            }
            relay.createContext("/file/") { ex ->
                ex.sendResponseHeaders(200, largePayload.size.toLong())
                ex.responseBody.use { it.write(largePayload) }
            }
            relay.start()

            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            val client = DovetGatewayClient(store, json)
            client.saveConfig(enabled = true, serverUrl = "http://127.0.0.1:${relay.address.port}", defaultRoom = "osmat")

            returnEnvelopeError = true
            val envDenied = client.listRooms()
            assertFalse(envDenied.ok)
            assertEquals(403, envDenied.status)
            returnEnvelopeError = false

            val listRes = client.listMessages("osmat", limit = 10)
            assertTrue(listRes.ok)
            val firstItem = json.parseToJsonElement(listRes.bodyJson).jsonObject["items"]!!.jsonArray[0].jsonObject
            assertEquals("/v1/plugins/dovet/file/$validCache/pkg.bin", firstItem["fileUrl"]?.jsonPrimitive?.contentOrNull)

            val pullRes = client.pullFile(wsDir, messageId = 42, room = "osmat")
            assertTrue(pullRes.ok)
            assertTrue("Expected beforeId=43 in query, got ${capturedMessagesQuery.get()}", capturedMessagesQuery.get().contains("beforeId=43"))
            val savedBytes = File(wsDir, ".dovet-inbox/pkg.bin").readBytes()
            assertEquals(largePayload.size, savedBytes.size)
            assertTrue(largePayload.contentEquals(savedBytes))
        } finally {
            relay.stop(0)
            wsDir.deleteRecursively()
        }
    }

    @Test
    fun `handles nested JSON errors, 401 without WWW-Authenticate, masked placeholders, and clearAuthCode probe`() {
        val lastRoomsAuth = AtomicReference<String?>(null)
        val serverHits = java.util.concurrent.atomic.AtomicInteger(0)
        val relay = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            // First GET /server returns transient 503, second returns 200 -> verifies idempotent GET retry
            relay.createContext("/server") { ex ->
                val hit = serverHits.incrementAndGet()
                val (code, body) = if (hit == 1) {
                    503 to """{"code":503,"error":{"code":null,"message":"warming up"}}"""
                } else {
                    200 to """{"auth":true,"protocolVersion":2,"capabilities":["rooms"]}"""
                }
                val bytes = body.toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(code, bytes.size.toLong())
                ex.responseBody.use { it.write(bytes) }
            }
            relay.createContext("/rooms") { ex ->
                val auth = ex.requestHeaders.getFirst("Authorization")
                lastRoomsAuth.set(auth)
                if (auth != "Bearer real-dovet-secret-99") {
                    // HTTP 401 without WWW-Authenticate + nested error object
                    val body = """{"code":401,"error":{"code":null,"message":"invalid dovet auth"}}""".toByteArray(StandardCharsets.UTF_8)
                    ex.responseHeaders.add("Content-Type", "application/json")
                    ex.sendResponseHeaders(401, body.size.toLong())
                    ex.responseBody.use { it.write(body) }
                    return@createContext
                }
                val body = """{"code":200,"result":{"rooms":[{"room":"osmat"}]}}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            relay.createContext("/channels") { ex ->
                // HTTP 200 envelope with nested error object (previously crashed parseEnvelope on .jsonPrimitive!)
                val body = """{"code":403,"error":{"code":"FORBIDDEN","message":"nested envelope denied"}}""".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            relay.start()

            val baseUrl = "http://127.0.0.1:${relay.address.port}"
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            val client = DovetGatewayClient(store, json)
            client.saveConfig(enabled = true, serverUrl = baseUrl, authCode = "real-dovet-secret-99")

            // Masked placeholder never overwrites saved authCode
            client.saveConfig(serverUrl = baseUrl, authCode = "real••••t-99")
            assertEquals("real-dovet-secret-99", client.getConfig().authCode)

            // Probe with masked placeholder falls back to saved authCode and retries transient 503 on /server
            val maskedProbe = client.probe(serverUrlOverride = baseUrl, authCodeOverride = "real••••t-99")
            assertTrue(maskedProbe.ok)
            assertEquals(200, maskedProbe.status)
            assertEquals(2, serverHits.get())
            assertEquals("Bearer real-dovet-secret-99", lastRoomsAuth.get())

            // Probe with clearAuthCode=true omits saved authCode -> 401 cleanly
            lastRoomsAuth.set("stale")
            val clearedProbe = client.probe(serverUrlOverride = baseUrl, clearAuthCode = true)
            assertFalse(clearedProbe.ok)
            assertEquals(401, clearedProbe.status)

            // Nested error object in envelope returns 403 without crashing
            val chRes = client.listChannels()
            assertFalse(chRes.ok)
            assertEquals(403, chRes.status)
            assertTrue(chRes.bodyJson.contains("nested envelope denied"))
        } finally {
            relay.stop(0)
        }
    }

    @Test
    fun `deduplicates retries, reconciles dropped receipts by clientMessageId, and returns textMessageId on partial upload failure`() {
        val wsDir = Files.createTempDirectory("osmat-dovet-dedup-android-").toFile()
        File(wsDir, "note.txt").writeText("companion-payload", StandardCharsets.UTF_8)

        val storedMessages = mutableListOf<String>()
        var nextId = 100
        var textPosts = 0
        var uploadFinishes = 0
        var dropNextText = false
        var failNextUploadInit = false
        val relay = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            relay.createContext("/text") { ex ->
                textPosts += 1
                val metaRaw = ex.requestHeaders.getFirst("X-Dovet-Meta")
                val metaJson = metaRaw?.let { java.net.URLDecoder.decode(it, "UTF-8") } ?: "{}"
                val id = nextId++
                val textBody = String(ex.requestBody.readBytes(), StandardCharsets.UTF_8)
                storedMessages.add("""{"id":$id,"type":"text","room":"osmat","sender":"osmat","senderName":"Osma","text":"$textBody","time":1700000100,"meta":$metaJson}""")
                if (dropNextText) {
                    dropNextText = false
                    ex.sendResponseHeaders(502, -1)
                    ex.close()
                    return@createContext
                }
                val body = """{"code":200,"result":{"id":$id,"room":"osmat","url":"http://127.0.0.1/text/$id"}}""".toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            relay.createContext("/upload/chunk") { ex ->
                if (ex.requestURI.path == "/upload/chunk") {
                    if (failNextUploadInit) {
                        failNextUploadInit = false
                        ex.sendResponseHeaders(502, -1)
                        ex.close()
                        return@createContext
                    }
                    val body = """{"code":200,"result":{"uuid":"0123456789abcdef0123456789abcdef"}}""".toByteArray(StandardCharsets.UTF_8)
                    ex.sendResponseHeaders(200, body.size.toLong())
                    ex.responseBody.use { it.write(body) }
                } else {
                    ex.requestBody.readBytes()
                    val body = """{"code":200}""".toByteArray(StandardCharsets.UTF_8)
                    ex.sendResponseHeaders(200, body.size.toLong())
                    ex.responseBody.use { it.write(body) }
                }
            }
            relay.createContext("/upload/finish/") { ex ->
                uploadFinishes += 1
                val metaRaw = ex.requestHeaders.getFirst("X-Dovet-Meta")
                val metaJson = metaRaw?.let { java.net.URLDecoder.decode(it, "UTF-8") } ?: "{}"
                val id = nextId++
                storedMessages.add("""{"id":$id,"type":"file","room":"osmat","sender":"osmat","senderName":"Osma","name":"note.txt","size":17,"cache":"0123456789abcdef0123456789abcdef","time":1700000101,"meta":$metaJson}""")
                val body = """{"code":200,"result":{"id":$id,"room":"osmat","name":"note.txt","size":17,"cache":"0123456789abcdef0123456789abcdef"}}""".toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            relay.createContext("/messages") { ex ->
                val body = """{"code":200,"result":{"room":"osmat","items":[${storedMessages.joinToString(",")}]}}""".toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            relay.start()

            val baseUrl = "http://127.0.0.1:${relay.address.port}"
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            val client = DovetGatewayClient(store, json)
            client.saveConfig(enabled = true, serverUrl = baseUrl, defaultRoom = "osmat")

            // 1. Cached dedup on repeat text deliver with same clientMessageId
            val t1 = client.deliver(wsDir, text = "once", clientMessageId = "android-t-1")
            val t2 = client.deliver(wsDir, text = "once", clientMessageId = "android-t-1")
            assertTrue(t1.ok && t2.ok)
            assertEquals(1, textPosts)
            assertEquals(
                json.parseToJsonElement(t1.bodyJson).jsonObject["textMessageId"]?.jsonPrimitive?.intOrNull,
                json.parseToJsonElement(t2.bodyJson).jsonObject["textMessageId"]?.jsonPrimitive?.intOrNull,
            )

            // 2. Dropped upstream receipt on text reconciles via /messages on retry
            dropNextText = true
            val dr1 = client.deliver(wsDir, text = "dropped", clientMessageId = "android-drop-1")
            assertFalse(dr1.ok)
            assertEquals(2, textPosts)
            val dr2 = client.deliver(wsDir, text = "dropped", clientMessageId = "android-drop-1")
            assertTrue(dr2.ok)
            assertEquals(2, textPosts)

            // 3. Partial upload failure returns textMessageId, and retry reuses cached text without duplicating it
            failNextUploadInit = true
            val partial = client.deliver(wsDir, relPath = "note.txt", text = "with-file", clientMessageId = "android-combo-1")
            assertFalse(partial.ok)
            val partialObj = json.parseToJsonElement(partial.bodyJson).jsonObject
            val committedTextId = partialObj["textMessageId"]?.jsonPrimitive?.intOrNull
            assertNotNull(committedTextId)
            assertEquals(3, textPosts)

            val retriedCombo = client.deliver(wsDir, relPath = "note.txt", text = "with-file", clientMessageId = "android-combo-1")
            assertTrue(retriedCombo.ok)
            assertEquals(3, textPosts)
            assertEquals(1, uploadFinishes)
            val comboObj = json.parseToJsonElement(retriedCombo.bodyJson).jsonObject
            assertEquals(committedTextId, comboObj["textMessageId"]?.jsonPrimitive?.intOrNull)
            assertNotNull(comboObj["fileMessageId"]?.jsonPrimitive?.intOrNull)

            // 4. Max-length (128-char) clientMessageId preserves :text/:file discriminators without exceeding 128 chars
            val maxId = "k".repeat(128)
            val longCombo1 = client.deliver(wsDir, relPath = "note.txt", text = "long-id", clientMessageId = maxId)
            val longCombo2 = client.deliver(wsDir, relPath = "note.txt", text = "long-id", clientMessageId = maxId)
            assertTrue(longCombo1.ok && longCombo2.ok)
            assertEquals(4, textPosts)
            assertEquals(2, uploadFinishes)
            val textMetaId = json.parseToJsonElement(storedMessages[storedMessages.size - 2]).jsonObject["meta"]?.jsonObject?.get("clientMessageId")?.jsonPrimitive?.contentOrNull
            val fileMetaId = json.parseToJsonElement(storedMessages.last()).jsonObject["meta"]?.jsonObject?.get("clientMessageId")?.jsonPrimitive?.contentOrNull
            assertNotNull(textMetaId)
            assertNotNull(fileMetaId)
            assertTrue(textMetaId!!.length <= 128 && textMetaId.endsWith(":text"))
            assertTrue(fileMetaId!!.length <= 128 && fileMetaId.endsWith(":file"))
        } finally {
            relay.stop(0)
            wsDir.deleteRecursively()
        }
    }

    @Test
    fun `clears stale authCode when serverUrl is cleared back to default origin unless new authCode is provided`() {
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
        val client = DovetGatewayClient(store, json)

        // 1. Configure custom relay with authCode
        client.saveConfig(
            enabled = true,
            serverUrl = "https://relay-a.example.com",
            authCode = "relay-a-secret",
        )
        assertEquals("https://relay-a.example.com", client.getConfig().effectiveServerUrl())
        assertEquals("relay-a-secret", client.getConfig().authCode)

        // 2. Clearing serverUrl to "" resets to DEFAULT_SERVER_URL and MUST wipe stale authCode
        client.saveConfig(serverUrl = "")
        assertEquals(DovetGatewayClient.DEFAULT_SERVER_URL, client.getConfig().effectiveServerUrl())
        assertEquals("", client.getConfig().authCode)
        assertEquals(false, client.publicConfigJson()["hasAuthCode"]?.jsonPrimitive?.booleanOrNull)

        // 3. Clearing serverUrl to "" WITH a new authCode stores the new authCode for default origin
        client.saveConfig(serverUrl = "https://relay-b.example.com", authCode = "relay-b-secret")
        client.saveConfig(serverUrl = "", authCode = "default-origin-secret")
        assertEquals(DovetGatewayClient.DEFAULT_SERVER_URL, client.getConfig().effectiveServerUrl())
        assertEquals("default-origin-secret", client.getConfig().authCode)

        // 4. Switching from default origin to a custom relay without new authCode wipes default-origin authCode
        client.saveConfig(serverUrl = "https://relay-c.example.com")
        assertEquals("https://relay-c.example.com", client.getConfig().effectiveServerUrl())
        assertEquals("", client.getConfig().authCode)
    }

    @Test
    fun `downloadFileBytes rejects over-32MiB declared and chunked responses with 413 and surfaces mid-stream IO and openHttpSink failures`() {
        val declaredCache = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        val chunkedCache = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        val sinkErrCache = "cccccccccccccccccccccccccccccccc"
        val okCache = "dddddddddddddddddddddddddddddddd"
        val relay = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            relay.createContext("/file/$declaredCache") { ex ->
                ex.responseHeaders.add("Content-Type", "application/octet-stream")
                ex.sendResponseHeaders(200, 33L * 1024L * 1024L)
                runCatching {
                    val buf = ByteArray(64 * 1024)
                    ex.responseBody.use { out ->
                        repeat(16) { out.write(buf) }
                    }
                }
            }
            relay.createContext("/file/$chunkedCache") { ex ->
                ex.responseHeaders.add("Content-Type", "application/octet-stream")
                // responseLength == 0 enables chunked transfer encoding (Content-Length == -1 on client)
                ex.sendResponseHeaders(200, 0)
                runCatching {
                    val buf = ByteArray(64 * 1024) { 0x2A }
                    ex.responseBody.use { out ->
                        // Stream 33 MiB in 64 KiB chunks until client disconnects at >32 MiB
                        repeat(528) {
                            out.write(buf)
                        }
                    }
                }
            }
            relay.createContext("/file/$sinkErrCache") { ex ->
                val body = "hello-sink".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "text/plain")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            relay.createContext("/file/$okCache") { ex ->
                val body = "small-ok-payload".toByteArray(StandardCharsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "text/plain")
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            relay.start()

            val baseUrl = "http://127.0.0.1:${relay.address.port}"
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            val client = DovetGatewayClient(store, json)
            client.saveConfig(enabled = true, serverUrl = baseUrl, defaultRoom = "osmat")

            // 1. Small valid download still succeeds with 200
            val okDl = client.downloadFileBytes(okCache, "small.txt")
            assertTrue(okDl.ok)
            assertEquals(200, okDl.status)
            assertEquals("small-ok-payload", String(okDl.bytes, StandardCharsets.UTF_8))

            // 2. Declared Content-Length > 32 MiB returns HTTP 413 DOVET_FILE_TOO_LARGE
            val declaredTooLarge = client.downloadFileBytes(declaredCache, "huge-declared.bin")
            assertFalse(declaredTooLarge.ok)
            assertEquals(413, declaredTooLarge.status)
            assertTrue(declaredTooLarge.errorJson.orEmpty().contains("DOVET_FILE_TOO_LARGE"))

            // 3. Chunked (len == -1) response > 32 MiB returns HTTP 413 DOVET_FILE_TOO_LARGE
            val chunkedTooLarge = client.downloadFileBytes(chunkedCache, "huge-chunked.bin")
            assertFalse(chunkedTooLarge.ok)
            assertEquals(413, chunkedTooLarge.status)
            assertTrue(chunkedTooLarge.errorJson.orEmpty().contains("DOVET_FILE_TOO_LARGE"))

            // 4. streamProxyFile does NOT mask openHttpSink exceptions as null (HTTP 200)
            val sinkErr = client.streamProxyFile(sinkErrCache, "sink-fail.txt") { _, _, _ ->
                throw IllegalStateException("sink open boom")
            }
            assertNotNull("Expected streamProxyFile to return error when openHttpSink throws", sinkErr)
            assertFalse(sinkErr!!.ok)
            assertEquals(502, sinkErr.status)
        } finally {
            relay.stop(0)
        }

        // 5. Mid-stream IO failure (truncated chunked stream) returns HTTP 502 instead of 200
        val truncatedCache = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
        val rawServer = java.net.ServerSocket(0, 1, java.net.InetAddress.getByName("127.0.0.1"))
        val serverThread = Thread {
            runCatching {
                rawServer.accept().use { sock ->
                    val input = sock.getInputStream().bufferedReader()
                    while (true) {
                        val line = input.readLine() ?: break
                        if (line.isEmpty()) break
                    }
                    val out = sock.getOutputStream()
                    val partial = "HTTP/1.1 200 OK\r\n" +
                        "Content-Type: application/octet-stream\r\n" +
                        "Transfer-Encoding: chunked\r\n" +
                        "Connection: close\r\n\r\n" +
                        "4\r\nPART\r\n"
                    out.write(partial.toByteArray(StandardCharsets.US_ASCII))
                    out.flush()
                }
            }
        }
        serverThread.isDaemon = true
        serverThread.start()
        try {
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            val client = DovetGatewayClient(store, json)
            client.saveConfig(enabled = true, serverUrl = "http://127.0.0.1:${rawServer.localPort}", defaultRoom = "osmat")

            val midFail = client.downloadFileBytes(truncatedCache, "truncated.bin")
            assertFalse("Expected truncated stream to fail", midFail.ok)
            assertEquals(502, midFail.status)
        } finally {
            runCatching { rawServer.close() }
            serverThread.join(2000)
        }
    }

    @Test
    fun `fails closed with DOVET_RECONCILE_FAILED when messages endpoint returns 503 after dropped receipt and recovers with single copy`() {
        val wsDir = Files.createTempDirectory("osmat-dovet-failclosed-android-").toFile()
        File(wsDir, "note.txt").writeText("synthetic-payload", StandardCharsets.UTF_8)

        val storedMessages = mutableListOf<String>()
        var nextId = 200
        var textPosts = 0
        var uploadFinishes = 0
        var dropNextText = false
        var dropNextFinish = false
        var failMessagesStatus = 0
        val relay = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        try {
            relay.createContext("/text") { ex ->
                textPosts += 1
                val metaRaw = ex.requestHeaders.getFirst("X-Dovet-Meta")
                val metaJson = metaRaw?.let { java.net.URLDecoder.decode(it, "UTF-8") } ?: "{}"
                val id = nextId++
                val textBody = String(ex.requestBody.readBytes(), StandardCharsets.UTF_8)
                storedMessages.add("""{"id":$id,"type":"text","room":"osmat","sender":"osmat","senderName":"Osma","text":"$textBody","time":1700000200,"meta":$metaJson}""")
                if (dropNextText) {
                    dropNextText = false
                    ex.sendResponseHeaders(502, -1)
                    ex.close()
                    return@createContext
                }
                val body = """{"code":200,"result":{"id":$id,"room":"osmat","url":"http://127.0.0.1/text/$id"}}""".toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            relay.createContext("/upload/chunk") { ex ->
                if (ex.requestURI.path == "/upload/chunk") {
                    val body = """{"code":200,"result":{"uuid":"abcdef0123456789abcdef0123456789"}}""".toByteArray(StandardCharsets.UTF_8)
                    ex.sendResponseHeaders(200, body.size.toLong())
                    ex.responseBody.use { it.write(body) }
                } else {
                    ex.requestBody.readBytes()
                    val body = """{"code":200}""".toByteArray(StandardCharsets.UTF_8)
                    ex.sendResponseHeaders(200, body.size.toLong())
                    ex.responseBody.use { it.write(body) }
                }
            }
            relay.createContext("/upload/finish/") { ex ->
                uploadFinishes += 1
                val metaRaw = ex.requestHeaders.getFirst("X-Dovet-Meta")
                val metaJson = metaRaw?.let { java.net.URLDecoder.decode(it, "UTF-8") } ?: "{}"
                val id = nextId++
                storedMessages.add("""{"id":$id,"type":"file","room":"osmat","sender":"osmat","senderName":"Osma","name":"note.txt","size":17,"cache":"abcdef0123456789abcdef0123456789","time":1700000201,"meta":$metaJson}""")
                if (dropNextFinish) {
                    dropNextFinish = false
                    ex.sendResponseHeaders(502, -1)
                    ex.close()
                    return@createContext
                }
                val body = """{"code":200,"result":{"id":$id,"room":"osmat","name":"note.txt","size":17,"cache":"abcdef0123456789abcdef0123456789"}}""".toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            relay.createContext("/messages") { ex ->
                if (failMessagesStatus > 0) {
                    val err = "Service Unavailable".toByteArray(StandardCharsets.UTF_8)
                    ex.sendResponseHeaders(failMessagesStatus, err.size.toLong())
                    ex.responseBody.use { it.write(err) }
                    return@createContext
                }
                val body = """{"code":200,"result":{"room":"osmat","items":[${storedMessages.joinToString(",")}]}}""".toByteArray(StandardCharsets.UTF_8)
                ex.sendResponseHeaders(200, body.size.toLong())
                ex.responseBody.use { it.write(body) }
            }
            relay.start()

            val baseUrl = "http://127.0.0.1:${relay.address.port}"
            val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey())
            val client = DovetGatewayClient(store, json)
            client.saveConfig(enabled = true, serverUrl = baseUrl, defaultRoom = "osmat")

            // 1. Text send: dropped receipt -> 503 on /messages fails closed -> recovery returns original ID with 1 copy
            dropNextText = true
            val t1 = client.deliver(wsDir, text = "once-only", clientMessageId = "android-fc-text")
            assertFalse(t1.ok)
            assertEquals(1, textPosts)

            failMessagesStatus = 503
            val t2 = client.deliver(wsDir, text = "once-only", clientMessageId = "android-fc-text")
            assertFalse(t2.ok)
            assertEquals(503, t2.status)
            assertEquals("DOVET_RECONCILE_FAILED", json.parseToJsonElement(t2.bodyJson).jsonObject["code"]?.jsonPrimitive?.contentOrNull)
            assertEquals(1, textPosts)
            assertEquals(1, storedMessages.size)

            failMessagesStatus = 0
            val t3 = client.deliver(wsDir, text = "once-only", clientMessageId = "android-fc-text")
            assertTrue(t3.ok)
            assertEquals(200, json.parseToJsonElement(t3.bodyJson).jsonObject["textMessageId"]?.jsonPrimitive?.intOrNull)
            assertEquals(1, textPosts)
            assertEquals(1, storedMessages.size)

            // 2. Combo text + file: dropped finish -> 503 on /messages fails closed preserving textMessageId -> recovery returns original file ID
            dropNextFinish = true
            val c1 = client.deliver(wsDir, relPath = "note.txt", text = "combo-fc", clientMessageId = "android-fc-combo")
            assertFalse(c1.ok)
            val committedTextId = json.parseToJsonElement(c1.bodyJson).jsonObject["textMessageId"]?.jsonPrimitive?.intOrNull
            assertNotNull(committedTextId)
            assertEquals(2, textPosts)
            assertEquals(1, uploadFinishes)

            failMessagesStatus = 503
            val c2 = client.deliver(wsDir, relPath = "note.txt", text = "combo-fc", clientMessageId = "android-fc-combo")
            assertFalse(c2.ok)
            assertEquals(503, c2.status)
            val c2Obj = json.parseToJsonElement(c2.bodyJson).jsonObject
            assertEquals("DOVET_RECONCILE_FAILED", c2Obj["code"]?.jsonPrimitive?.contentOrNull)
            assertEquals(committedTextId, c2Obj["textMessageId"]?.jsonPrimitive?.intOrNull)
            assertEquals(1, uploadFinishes)

            failMessagesStatus = 0
            val c3 = client.deliver(wsDir, relPath = "note.txt", text = "combo-fc", clientMessageId = "android-fc-combo")
            assertTrue(c3.ok)
            val c3Obj = json.parseToJsonElement(c3.bodyJson).jsonObject
            assertEquals(committedTextId, c3Obj["textMessageId"]?.jsonPrimitive?.intOrNull)
            assertEquals(202, c3Obj["fileMessageId"]?.jsonPrimitive?.intOrNull)
            assertEquals(1, uploadFinishes)

            // 3. Direct unit checks: malformed items fail closed & reconcile exceptions propagate without running action()
            val malformed = DovetSendDeduplicator.reconcileFromInbox(
                json,
                DovetGatewayClient.CallResult(true, 200, """{"ok":true,"items":"not-an-array"}"""),
                "text",
                "missing-id",
                "osmat",
                "osmat",
                "Osma",
            )
            assertNotNull(malformed)
            assertFalse(malformed!!.ok)
            assertEquals(503, malformed.status)
            assertEquals("DOVET_RECONCILE_FAILED", json.parseToJsonElement(malformed.bodyJson).jsonObject["code"]?.jsonPrimitive?.contentOrNull)

            val dedup = DovetSendDeduplicator()
            val key = DovetSendDeduplicator.Key("http://127.0.0.1", "osmat", "text", "throw-key")
            dedup.execute(key) { DovetGatewayClient.CallResult(false, 502, "{}") }
            var actionRuns = 0
            var threw = false
            try {
                dedup.execute(key, reconcile = { throw IllegalStateException("inbox boom") }) {
                    actionRuns += 1
                    DovetGatewayClient.CallResult(true, 200, "{}")
                }
            } catch (_: IllegalStateException) {
                threw = true
            }
            assertTrue(threw)
            assertEquals(0, actionRuns)
            val recovered = dedup.execute(key, reconcile = { DovetGatewayClient.CallResult(true, 200, """{"ok":true,"textMessageId":77}""") }) {
                actionRuns += 1
                DovetGatewayClient.CallResult(true, 200, "{}")
            }
            assertTrue(recovered.ok)
            assertEquals(0, actionRuns)
        } finally {
            relay.stop(0)
            wsDir.deleteRecursively()
        }
    }
}
