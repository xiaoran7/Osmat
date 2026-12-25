package dev.tanner.osmat

import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SecureConfigStore.StoredSessionMessage
import dev.tanner.osmat.security.SecureConfigStore.StoredSessionRecord
import dev.tanner.osmat.security.SessionDiskStore
import dev.tanner.osmat.security.SessionStoreSupport
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.SyncFailedException
import java.net.InetSocketAddress
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Unit tests for shared [dev.tanner.osmat.security.AtomicFileSupport] memory writes,
 * validation-before-write in `POST/PUT /v1/memory`, eviction snapshot consistency in
 * [SecureConfigStore], and socket vs storage IOException isolation in [LoopbackControlServer].
 *
 * Author: Tanner
 */
class AndroidAtomicStorageAndErrorIsolationTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun sampleSession(id: String, updatedAt: Long): StoredSessionRecord =
        StoredSessionRecord(
            id = id,
            title = "Session $id",
            modelId = "gpt-5.4",
            createdAt = updatedAt - 100L,
            updatedAt = updatedAt,
            messages = listOf(
                StoredSessionMessage(
                    role = "user",
                    content = "body-$id",
                    timestampMs = updatedAt,
                    entryId = "e_$id",
                ),
            ),
        )

    private fun rawHttp(
        port: Int,
        method: String,
        path: String,
        body: String? = null,
        headers: Map<String, String> = emptyMap(),
    ): Pair<Int, String> {
        Socket().use { sock ->
            sock.connect(InetSocketAddress("127.0.0.1", port), 3_000)
            sock.soTimeout = 5_000
            val payloadBytes = body?.toByteArray(StandardCharsets.UTF_8) ?: ByteArray(0)
            val req = buildString {
                append("$method $path HTTP/1.1\r\n")
                append("Host: 127.0.0.1:$port\r\n")
                append("Connection: close\r\n")
                if (body != null) {
                    append("Content-Type: application/json\r\n")
                    append("Content-Length: ${payloadBytes.size}\r\n")
                }
                for ((k, v) in headers) append("$k: $v\r\n")
                append("\r\n")
            }
            val out = sock.getOutputStream()
            out.write(req.toByteArray(StandardCharsets.UTF_8))
            if (payloadBytes.isNotEmpty()) out.write(payloadBytes)
            out.flush()

            val raw = ByteArrayOutputStream()
            val buf = ByteArray(4096)
            val inp = sock.getInputStream()
            while (true) {
                val n = inp.read(buf)
                if (n <= 0) break
                raw.write(buf, 0, n)
            }
            val text = raw.toString(StandardCharsets.UTF_8.name())
            val sep = text.indexOf("\r\n\r\n")
            if (sep < 0) return 0 to text
            val statusLine = text.substring(0, text.indexOf("\r\n"))
            val code = statusLine.split(' ').getOrNull(1)?.toIntOrNull() ?: 0
            return code to text.substring(sep + 4)
        }
    }

    @Test
    fun atomicMemoryAndUserWritesPreservePriorContentOnFsyncFailureAndObstructedTmp() {
        val dir = Files.createTempDirectory("osmat-atomic-mem-").toFile()
        try {
            val key = SecureConfigStore.generateJvmTestKey()
            val failSync = AtomicBoolean(false)
            val syncCalls = AtomicInteger(0)
            val store = SecureConfigStore(
                secretKey = key,
                backingMap = LinkedHashMap(),
                storageDir = dir,
                sessionDiskStoreFactory = { d, j -> SessionDiskStore(d, j) },
                syncFd = { fd ->
                    syncCalls.incrementAndGet()
                    if (failSync.get()) throw SyncFailedException("simulated memory fsync failure")
                    fd.sync()
                },
            )

            assertTrue(store.writeMemoryMd("memory-v1").isSuccess)
            assertTrue(store.writeUserMd("user-v1").isSuccess)
            assertEquals(2, syncCalls.get())
            assertEquals("memory-v1", store.readMemoryMd())
            assertEquals("user-v1", store.readUserMd())
            assertTrue(dir.listFiles { f -> f.name.endsWith(".tmp") }.orEmpty().isEmpty())

            // SyncFailedException must propagate, clean up .tmp, and preserve prior files + cache.
            failSync.set(true)
            var memErr: Throwable? = null
            try {
                store.writeMemoryMd("memory-v2-failed")
            } catch (t: Throwable) {
                memErr = t
            }
            assertTrue("Expected SyncFailedException for MEMORY.md, got $memErr", memErr is SyncFailedException)
            assertEquals("memory-v1", store.readMemoryMd())
            assertEquals("memory-v1", File(dir, "MEMORY.md").readText(StandardCharsets.UTF_8))
            assertFalse(File(dir, "MEMORY.md.tmp").exists())

            var usrErr: Throwable? = null
            try {
                store.writeUserMd("user-v2-failed")
            } catch (t: Throwable) {
                usrErr = t
            }
            assertTrue("Expected SyncFailedException for USER.md, got $usrErr", usrErr is SyncFailedException)
            assertEquals("user-v1", store.readUserMd())
            assertEquals("user-v1", File(dir, "USER.md").readText(StandardCharsets.UTF_8))
            assertFalse(File(dir, "USER.md.tmp").exists())

            // Obstructed .tmp directories must fail without corrupting prior files or removing the dir.
            failSync.set(false)
            val memTmpDir = File(dir, "MEMORY.md.tmp")
            val usrTmpDir = File(dir, "USER.md.tmp")
            assertTrue(memTmpDir.mkdirs())
            assertTrue(usrTmpDir.mkdirs())

            var memObstErr: Throwable? = null
            try {
                store.writeMemoryMd("memory-v3-obstructed")
            } catch (t: Throwable) {
                memObstErr = t
            }
            assertTrue("Expected IOException when MEMORY.md.tmp is a dir, got $memObstErr", memObstErr is IOException)
            assertTrue("Obstructing MEMORY.md.tmp directory must be preserved", memTmpDir.isDirectory)
            assertEquals("memory-v1", store.readMemoryMd())

            var usrObstErr: Throwable? = null
            try {
                store.writeUserMd("user-v3-obstructed")
            } catch (t: Throwable) {
                usrObstErr = t
            }
            assertTrue("Expected IOException when USER.md.tmp is a dir, got $usrObstErr", usrObstErr is IOException)
            assertTrue("Obstructing USER.md.tmp directory must be preserved", usrTmpDir.isDirectory)
            assertEquals("user-v1", store.readUserMd())

            // Restart reload must still observe v1 cleanly.
            val reopened = SecureConfigStore(key, LinkedHashMap(), dir)
            assertEquals("memory-v1", reopened.readMemoryMd())
            assertEquals("user-v1", reopened.readUserMd())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun memoryRoutesValidateBothFieldsBeforeWritingEitherFile() {
        val tempRoot = Files.createTempDirectory("osmat-mem-validate-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        try {
            assertTrue(store.writeMemoryMd("initial-memory").isSuccess)
            assertTrue(store.writeUserMd("initial-user").isSuccess)

            LoopbackControlServer(
                requestedPort = 0,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                authToken = "mem-token",
            ).use { server ->
                val port = server.start()
                val headers = mapOf("X-Osmat-Token" to "mem-token")
                val oversizedUser = "u".repeat(SecureConfigStore.MAX_USER_CHARS + 1)
                val oversizedMem = "m".repeat(SecureConfigStore.MAX_MEMORY_CHARS + 1)

                for (method in listOf("POST", "PUT")) {
                    val badUserPayload = buildJsonObject {
                        put("memoryMd", "mutated-by-$method")
                        put("userMd", oversizedUser)
                    }.toString()
                    val (code1, body1) = rawHttp(port, method, "/v1/memory", badUserPayload, headers)
                    assertEquals("$method with oversized userMd must return 400", 400, code1)
                    assertFalse(json.parseToJsonElement(body1).jsonObject["ok"]?.jsonPrimitive?.booleanOrNull == true)
                    assertEquals("initial-memory", store.readMemoryMd())
                    assertEquals("initial-memory", File(store.storageDir, "MEMORY.md").readText(StandardCharsets.UTF_8))
                    assertEquals("initial-user", store.readUserMd())

                    val badMemPayload = buildJsonObject {
                        put("memoryMd", oversizedMem)
                        put("userMd", "mutated-user-by-$method")
                    }.toString()
                    val (code2, body2) = rawHttp(port, method, "/v1/memory", badMemPayload, headers)
                    assertEquals("$method with oversized memoryMd must return 400", 400, code2)
                    assertFalse(json.parseToJsonElement(body2).jsonObject["ok"]?.jsonPrimitive?.booleanOrNull == true)
                    assertEquals("initial-memory", store.readMemoryMd())
                    assertEquals("initial-user", store.readUserMd())
                    assertEquals("initial-user", File(store.storageDir, "USER.md").readText(StandardCharsets.UTF_8))
                }

                // Valid update writes both files cleanly.
                val validPayload = buildJsonObject {
                    put("memoryMd", "updated-memory")
                    put("userMd", "updated-user")
                }.toString()
                val (okCode, _) = rawHttp(port, "PUT", "/v1/memory", validPayload, headers)
                assertEquals(200, okCode)
                assertEquals("updated-memory", store.readMemoryMd())
                assertEquals("updated-user", store.readUserMd())
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun commitSessionUpdatePublishesSnapshotEvenWhenEvictionDeleteFails() {
        val dir = Files.createTempDirectory("osmat-evict-resilience-").toFile()
        try {
            val key = SecureConfigStore.generateJvmTestKey()
            val blockedFileName = SessionDiskStore.sessionFileName("sess_1")
            val failSpecificDelete = AtomicBoolean(true)
            val store = SecureConfigStore(
                secretKey = key,
                backingMap = LinkedHashMap(),
                storageDir = dir,
                sessionDiskStoreFactory = { d, j ->
                    SessionDiskStore(
                        storageDir = d,
                        json = j,
                        deleteFile = { f ->
                            if (failSpecificDelete.get() && f.name == blockedFileName) {
                                false
                            } else {
                                Files.deleteIfExists(f.toPath())
                            }
                        },
                    )
                },
            )

            for (i in 1..SessionStoreSupport.MAX_SESSIONS) {
                store.upsertSession(sampleSession("sess_$i", i * 1_000L))
            }
            assertEquals(SessionStoreSupport.MAX_SESSIONS, store.listSessions().size)

            // Upserting sess_51 evicts sess_1 whose disk unlink fails; snapshot must still publish sess_51.
            val newest1 = sampleSession("sess_51", 51_000L)
            store.upsertSession(newest1)
            assertNotNull("New session must be visible in snapshot despite eviction unlink failure", store.getSession("sess_51"))
            assertNull("Evicted session must be removed from snapshot", store.getSession("sess_1"))
            assertEquals(SessionStoreSupport.MAX_SESSIONS, store.listSessions().size)
            assertTrue(
                "New session file must exist on disk",
                File(File(dir, "sessions"), SessionDiskStore.sessionFileName("sess_51")).isFile,
            )

            // Subsequent eviction of sess_2 continues deleting cleanly.
            val newest2 = sampleSession("sess_52", 52_000L)
            store.upsertSession(newest2)
            assertNotNull(store.getSession("sess_52"))
            assertNull(store.getSession("sess_2"))
            assertFalse(
                "Non-blocked evicted session file must be deleted",
                File(File(dir, "sessions"), SessionDiskStore.sessionFileName("sess_2")).exists(),
            )

            // Explicit deleteSession still fails fast with IOException when disk delete fails.
            val explicitBlocked = SessionDiskStore.sessionFileName("sess_52")
            val explicitStore = SecureConfigStore(
                secretKey = key,
                backingMap = LinkedHashMap(),
                storageDir = dir,
                sessionDiskStoreFactory = { d, j ->
                    SessionDiskStore(
                        storageDir = d,
                        json = j,
                        deleteFile = { f ->
                            if (f.name == explicitBlocked) false else Files.deleteIfExists(f.toPath())
                        },
                    )
                },
            )
            var explicitErr: Throwable? = null
            try {
                explicitStore.deleteSession("sess_52")
            } catch (t: Throwable) {
                explicitErr = t
            }
            assertTrue("Explicit deleteSession must still propagate IOException, got $explicitErr", explicitErr is IOException)
            assertNotNull(explicitStore.getSession("sess_52"))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun failedEvictionThenDeleteNormalSessionDoesNotResurrectEvictedSessionOnReload() {
        val dir = Files.createTempDirectory("osmat-evict-reload-").toFile()
        try {
            val key = SecureConfigStore.generateJvmTestKey()
            val blockedFileName = SessionDiskStore.sessionFileName("sess_1")
            val blockSess1Delete = AtomicBoolean(true)
            fun openStore(): SecureConfigStore = SecureConfigStore(
                secretKey = key,
                backingMap = LinkedHashMap(),
                storageDir = dir,
                sessionDiskStoreFactory = { d, j ->
                    SessionDiskStore(
                        storageDir = d,
                        json = j,
                        deleteFile = { f ->
                            if (blockSess1Delete.get() && f.name == blockedFileName) {
                                false
                            } else {
                                Files.deleteIfExists(f.toPath())
                            }
                        },
                    )
                },
            )

            val store = openStore()
            for (i in 1..SessionStoreSupport.MAX_SESSIONS) {
                store.upsertSession(sampleSession("sess_$i", i * 1_000L))
            }
            assertEquals(SessionStoreSupport.MAX_SESSIONS, store.listSessions().size)

            // Evict sess_1 by inserting sess_51 while sess_1 unlink fails.
            store.upsertSession(sampleSession("sess_51", 51_000L))
            assertEquals(SessionStoreSupport.MAX_SESSIONS, store.listSessions().size)
            assertNull(store.getSession("sess_1"))
            assertNotNull(store.getSession("sess_51"))
            assertTrue(File(File(dir, "sessions"), blockedFileName).isFile)
            assertTrue(File(dir, SessionDiskStore.PENDING_EVICTIONS_FILE).isFile)

            // Explicitly delete normal session sess_51 while sess_1 unlink is still failing.
            assertTrue(store.deleteSession("sess_51"))
            assertEquals(SessionStoreSupport.MAX_SESSIONS - 1, store.listSessions().size)
            assertNull(store.getSession("sess_51"))
            assertNull(store.getSession("sess_1"))

            // Reload while sess_1 unlink is STILL blocked: sess_1 must NOT reappear.
            val reloadedStillBlocked = openStore()
            assertEquals(SessionStoreSupport.MAX_SESSIONS - 1, reloadedStillBlocked.listSessions().size)
            assertNull("Evicted sess_1 must not resurrect on reload while still blocked", reloadedStillBlocked.getSession("sess_1"))
            assertNotNull(reloadedStillBlocked.getSession("sess_2"))
            assertNotNull(reloadedStillBlocked.getSession("sess_50"))

            // Reload once sess_1 unlink succeeds: stale file & pending-evictions marker are cleaned up.
            blockSess1Delete.set(false)
            val reloadedUnblocked = openStore()
            assertEquals(SessionStoreSupport.MAX_SESSIONS - 1, reloadedUnblocked.listSessions().size)
            assertNull("Evicted sess_1 must stay absent after cleanup reload", reloadedUnblocked.getSession("sess_1"))
            assertFalse("Stale sess_1 file must be deleted once unblocked", File(File(dir, "sessions"), blockedFileName).exists())
            assertFalse(
                "Pending evictions marker must be removed once drained",
                File(dir, SessionDiskStore.PENDING_EVICTIONS_FILE).exists(),
            )
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun recreatingPendingEvictedIdClearsMarkerAndDoubleFaultFailsFastConsistently() {
        val dir = Files.createTempDirectory("osmat-evict-edge-").toFile()
        try {
            val key = SecureConfigStore.generateJvmTestKey()
            val blockedSess1 = SessionDiskStore.sessionFileName("sess_1")
            val blockedSess2 = SessionDiskStore.sessionFileName("sess_2")
            val store = SecureConfigStore(
                secretKey = key,
                backingMap = LinkedHashMap(),
                storageDir = dir,
                sessionDiskStoreFactory = { d, j ->
                    SessionDiskStore(
                        storageDir = d,
                        json = j,
                        deleteFile = { f ->
                            if (f.name == blockedSess1 || f.name == blockedSess2) {
                                false
                            } else {
                                Files.deleteIfExists(f.toPath())
                            }
                        },
                    )
                },
            )
            for (i in 1..SessionStoreSupport.MAX_SESSIONS) {
                store.upsertSession(sampleSession("sess_$i", i * 1_000L))
            }

            // Evict sess_1 with blocked delete, then explicitly recreate sess_1 with a newer timestamp.
            store.upsertSession(sampleSession("sess_51", 51_000L))
            assertNull(store.getSession("sess_1"))
            assertTrue(File(dir, SessionDiskStore.PENDING_EVICTIONS_FILE).isFile)

            // Delete sess_51 first so recreating sess_1 fits without evicting sess_2 yet.
            assertTrue(store.deleteSession("sess_51"))
            store.upsertSession(sampleSession("sess_1", 60_000L))
            assertNotNull(store.getSession("sess_1"))
            assertEquals(60_000L, store.getSession("sess_1")?.updatedAt)
            assertFalse(
                "Recreating sess_1 must clear it from pending evictions",
                File(dir, SessionDiskStore.PENDING_EVICTIONS_FILE).exists(),
            )
            val reopened = SecureConfigStore(key, LinkedHashMap(), dir)
            assertEquals(60_000L, reopened.getSession("sess_1")?.updatedAt)

            // Double-fault: block sess_2 unlink AND obstruct pending-evictions .tmp with a directory.
            val obstructingTmp = File(dir, "${SessionDiskStore.PENDING_EVICTIONS_FILE}.tmp")
            assertTrue(obstructingTmp.mkdirs())
            var err: Throwable? = null
            try {
                store.upsertSession(sampleSession("sess_52", 61_000L))
            } catch (t: Throwable) {
                err = t
            }
            assertTrue("Expected IOException when eviction state cannot be persisted, got $err", err is IOException)
            assertNotNull("Newly written sess_52 must remain visible in snapshot", store.getSession("sess_52"))
            assertNotNull("Unpersisted failed eviction sess_2 must remain in snapshot to match disk", store.getSession("sess_2"))
            assertTrue(obstructingTmp.delete())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun loopbackServerReturnsHttp500JsonOnStorageIoExceptionAndClosesQuietlyOnDisconnect() {
        val tempRoot = Files.createTempDirectory("osmat-loopback-io-").toFile()
        val failSync = AtomicBoolean(false)
        val store = SecureConfigStore(
            secretKey = SecureConfigStore.generateJvmTestKey(),
            backingMap = LinkedHashMap(),
            storageDir = File(tempRoot, "store"),
            sessionDiskStoreFactory = { d, j ->
                SessionDiskStore(
                    storageDir = d,
                    json = j,
                    syncFd = { fd ->
                        if (failSync.get()) throw SyncFailedException("simulated disk full")
                        fd.sync()
                    },
                )
            },
            syncFd = { fd ->
                if (failSync.get()) throw SyncFailedException("simulated disk full")
                fd.sync()
            },
        )
        try {
            LoopbackControlServer(
                requestedPort = 0,
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                authToken = "io-token",
            ).use { server ->
                val port = server.start()
                val headers = mapOf("X-Osmat-Token" to "io-token")

                // Storage IOException during POST /v1/memory must return HTTP 500 JSON (not drop connection).
                failSync.set(true)
                val memBody = buildJsonObject { put("memoryMd", "trigger-fsync-error") }.toString()
                val (memCode, memResp) = rawHttp(port, "POST", "/v1/memory", memBody, headers)
                assertEquals("Storage IOException on /v1/memory must return HTTP 500", 500, memCode)
                val memObj = json.parseToJsonElement(memResp).jsonObject
                assertEquals(false, memObj["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("internal_error", memObj["error"]?.jsonPrimitive?.content)
                assertTrue(memObj["message"]?.jsonPrimitive?.content.orEmpty().contains("simulated disk full"))

                // Storage IOException during POST /v1/sessions must also return HTTP 500 JSON.
                val sessBody = buildJsonObject { put("title", "Disk Full Session") }.toString()
                val (sessCode, sessResp) = rawHttp(port, "POST", "/v1/sessions", sessBody, headers)
                assertEquals("Storage IOException on /v1/sessions must return HTTP 500", 500, sessCode)
                val sessObj = json.parseToJsonElement(sessResp).jsonObject
                assertEquals(false, sessObj["ok"]?.jsonPrimitive?.booleanOrNull)
                assertEquals("internal_error", sessObj["error"]?.jsonPrimitive?.content)

                // Genuine client disconnects (immediate EOF and truncated request) close quietly.
                Socket().use { s ->
                    s.connect(InetSocketAddress("127.0.0.1", port), 3_000)
                }
                Socket().use { s ->
                    s.connect(InetSocketAddress("127.0.0.1", port), 3_000)
                    s.getOutputStream().write("POST /v1/memory HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nContent-Length: 500\r\n\r\npart".toByteArray())
                    s.getOutputStream().flush()
                }

                // Server remains healthy and serves subsequent requests cleanly.
                failSync.set(false)
                val (healthCode, healthBody) = rawHttp(port, "GET", "/v1/health")
                assertEquals(200, healthCode)
                assertTrue(healthBody.contains("\"ok\":true"))
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }
}
