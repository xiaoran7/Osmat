package dev.tanner.osmat

import dev.tanner.osmat.keepalive.LoopbackControlServer
import dev.tanner.osmat.privilege.EmbeddedPosixShell
import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SessionCapacityExceededException
import dev.tanner.osmat.security.SessionStoreSupport
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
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
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.nio.file.Files

/**
 * Unit and loopback integration tests for tiered Android session retention,
 * archive timestamp preservation, `includeArchived` filtering, and summary parity fields.
 *
 * Author: Tanner
 */
class AndroidSessionRetentionAndArchiveTest {

    private val json = Json { ignoreUnknownKeys = true }

    private fun record(
        id: String,
        updatedAt: Long,
        pinned: Boolean = false,
        archived: Boolean = false,
        messages: List<SecureConfigStore.StoredSessionMessage> = emptyList(),
    ) = SecureConfigStore.StoredSessionRecord(
        id = id,
        title = "Title $id",
        modelId = "gpt-5",
        createdAt = updatedAt,
        updatedAt = updatedAt,
        messages = messages,
        pinned = pinned,
        archived = archived,
    )

    @Test
    fun retainSessionsProtectsAllPinnedAndEvictsUnpinnedArchivedBeforeActive() {
        val pinned = (1..3).map { i -> record("pin-$i", updatedAt = i * 10L, pinned = true) }
        val active = (1..44).map { i -> record("act-$i", updatedAt = 1_000L + i * 10L) }
        val archived = (1..10).map { i -> record("arc-$i", updatedAt = 9_000L + i * 10L, archived = true) }

        val retained = SessionStoreSupport.retainSessions(archived + active + pinned)
        assertEquals(SessionStoreSupport.MAX_SESSIONS, retained.size)

        val ids = retained.map { it.id }
        // Pinned records come first sorted by updatedAt descending
        assertEquals(listOf("pin-3", "pin-2", "pin-1"), ids.take(3))
        // All 44 unpinned active records survive even though archived records have newer updatedAt
        assertTrue(active.all { it.id in ids })
        // Only the 3 newest unpinned archived records fit in the remaining 3 slots (50 - 3 - 44 = 3)
        assertEquals(listOf("arc-10", "arc-9", "arc-8"), ids.takeLast(3))
        assertFalse("arc-1" in ids)
        assertFalse("arc-7" in ids)

        // When unpinned active alone exceeds remaining slots, all archived drop and oldest active drop next
        val moreActive = (1..52).map { i -> record("mact-$i", updatedAt = 2_000L + i * 10L) }
        val retainedActiveOverflow = SessionStoreSupport.retainSessions(archived + moreActive + pinned)
        assertEquals(SessionStoreSupport.MAX_SESSIONS, retainedActiveOverflow.size)
        val overflowIds = retainedActiveOverflow.map { it.id }
        assertEquals(listOf("pin-3", "pin-2", "pin-1"), overflowIds.take(3))
        assertTrue(archived.none { it.id in overflowIds })
        assertFalse("mact-1" in overflowIds)
        assertFalse("mact-5" in overflowIds)
        assertTrue("mact-6" in overflowIds)
        assertTrue("mact-52" in overflowIds)

        // When pinned alone exceeds MAX_SESSIONS, none of the pinned records are evicted
        val manyPinned = (1..55).map { i -> record("many-pin-$i", updatedAt = i.toLong(), pinned = true) }
        val retainedManyPinned = SessionStoreSupport.retainSessions(manyPinned + active)
        assertEquals(55, retainedManyPinned.size)
        assertTrue(retainedManyPinned.all { it.pinned })
        assertEquals("many-pin-55", retainedManyPinned.first().id)
        assertEquals("many-pin-1", retainedManyPinned.last().id)
    }

    @Test
    fun allFiveSecureConfigStoreWritePathsPreservePinnedSessionsPastCap() {
        val tempRoot = Files.createTempDirectory("osmat-retention-paths-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        try {
            // Seed 2 very old pinned sessions and 48 newer unpinned active sessions (total 50)
            store.upsertSession(record("pin-old-1", updatedAt = 100L, pinned = true))
            store.upsertSession(record("pin-old-2", updatedAt = 200L, pinned = true))
            for (i in 1..48) {
                val msgs = listOf(
                    SecureConfigStore.StoredSessionMessage(entryId = "u-$i", role = "user", content = "Hi $i", timestampMs = 10_000L + i),
                    SecureConfigStore.StoredSessionMessage(entryId = "a-$i", role = "assistant", content = "Reply $i", timestampMs = 10_000L + i + 1),
                )
                store.upsertSession(record("act-$i", updatedAt = 10_000L + i * 100L, messages = msgs))
            }

            fun assertPinnedSurvive(stage: String) {
                val ids = store.listSessions().map { it.id }
                assertTrue("$stage dropped pin-old-1", "pin-old-1" in ids)
                assertTrue("$stage dropped pin-old-2", "pin-old-2" in ids)
                assertEquals(SessionStoreSupport.MAX_SESSIONS, ids.size)
            }

            // 1. upsertSession past 50
            store.upsertSession(record("new-upsert", updatedAt = 90_000L))
            assertPinnedSurvive("upsertSession")

            // 2. appendStructuredMessages creating a new session past 50
            store.appendStructuredMessages(
                sessionId = "new-append",
                modelId = "gpt-5",
                newMessages = listOf(SecureConfigStore.StoredSessionMessage(role = "user", content = "append", timestampMs = 91_000L)),
            )
            assertPinnedSurvive("appendStructuredMessages")

            // 3. patchSessionMetadata on an existing session at cap
            val patched = store.patchSessionMetadata(sessionId = "act-46", title = "Patched Existing")
            assertNotNull(patched)
            assertPinnedSurvive("patchSessionMetadata")

            // 4. truncateSession on an existing active session at cap
            val truncated = store.truncateSession(sessionId = "act-48", keepCount = 1)
            assertNotNull(truncated)
            assertPinnedSurvive("truncateSession")

            // 5. branchSession creating a new session past 50
            val branched = store.branchSession(sourceSessionId = "act-47", entryId = "u-47", newSessionId = "new-branch")
            assertNotNull(branched)
            assertPinnedSurvive("branchSession")
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun archivingPreservesUpdatedAtWhileUnarchivingAndOtherPatchesRefreshIt() {
        val tempRoot = Files.createTempDirectory("osmat-archive-ts-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        try {
            val oldTs = 1_700_000_000_000L
            val newerTs = 1_700_000_500_000L
            store.upsertSession(record("old-chat", updatedAt = oldTs))
            store.upsertSession(record("newer-chat", updatedAt = newerTs))

            val archived = requireNotNull(store.patchSessionMetadata("old-chat", archived = true))
            assertTrue(archived.archived)
            assertEquals(oldTs, archived.updatedAt)

            // Archived chat must not jump ahead of newer active chat
            val listAfterArchive = store.listSessions()
            assertEquals(listOf("newer-chat", "old-chat"), listAfterArchive.map { it.id })

            // Unarchiving refreshes updatedAt
            val unarchived = requireNotNull(store.patchSessionMetadata("old-chat", archived = false))
            assertFalse(unarchived.archived)
            assertTrue(unarchived.updatedAt > newerTs)

            // Non-archive metadata patch refreshes updatedAt
            val renamed = requireNotNull(store.patchSessionMetadata("newer-chat", title = "Renamed"))
            assertEquals("Renamed", renamed.title)
            assertTrue(renamed.updatedAt >= unarchived.updatedAt)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun loopbackSessionsEndpointHonorsIncludeArchivedPinnedOrderAndSummaryParity() {
        val tempRoot = Files.createTempDirectory("osmat-loopback-sessions-").toFile()
        val store = SecureConfigStore(SecureConfigStore.generateJvmTestKey(), storageDir = File(tempRoot, "store"))
        try {
            val longContent = "  Line one\n\tline two   " + "x".repeat(160)
            val expectedPreview = ("Line one line two " + "x".repeat(160)).take(140)

            val pinnedWithTools = record(
                id = "sess-pinned",
                updatedAt = 1_000L,
                pinned = true,
                messages = listOf(
                    SecureConfigStore.StoredSessionMessage(entryId = "m1", role = "user", content = "Run tool", timestampMs = 1_000L),
                    SecureConfigStore.StoredSessionMessage(
                        entryId = "m2",
                        role = "assistant",
                        content = "Calling tool now",
                        toolCalls = listOf(
                            SecureConfigStore.StoredToolCall(id = "tc-1", name = "exec_shell", argumentsJson = """{"cmd":"ls"}"""),
                            SecureConfigStore.StoredToolCall(id = "tc-2", name = "read_file", argumentsJson = """{"path":"a.txt"}"""),
                        ),
                        timestampMs = 1_001L,
                    ),
                    SecureConfigStore.StoredSessionMessage(
                        entryId = "m3",
                        role = "tool_result",
                        toolCallId = "tc-1",
                        toolName = "exec_shell",
                        content = "file list output",
                        timestampMs = 1_002L,
                    ),
                    SecureConfigStore.StoredSessionMessage(
                        entryId = "m4",
                        role = "assistant",
                        content = longContent,
                        timestampMs = 1_003L,
                    ),
                ),
            )
            val activeNewer = record(
                id = "sess-active",
                updatedAt = 5_000L,
                messages = listOf(
                    SecureConfigStore.StoredSessionMessage(entryId = "u1", role = "user", content = "  Hello   world \n", timestampMs = 5_000L),
                ),
            )
            val archivedSession = record(
                id = "sess-archived",
                updatedAt = 9_000L,
                archived = true,
                messages = listOf(
                    SecureConfigStore.StoredSessionMessage(entryId = "a1", role = "user", content = "Archived note", timestampMs = 9_000L),
                ),
            )

            store.upsertSession(pinnedWithTools)
            store.upsertSession(activeNewer)
            store.upsertSession(archivedSession)

            LoopbackControlServer(
                requestedPort = 0,
                assetLoader = { null },
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                authToken = "tok-parity",
            ).use { server ->
                val port = server.start()

                // 1. Default summary request excludes archived and sorts pinned first
                val (code1, body1) = rawGet(port, "/v1/sessions?summary=1", "tok-parity")
                assertEquals(200, code1)
                val sessions1 = json.parseToJsonElement(body1).jsonObject["sessions"]!!.jsonArray
                assertEquals(listOf("sess-pinned", "sess-active"), sessions1.map { it.jsonObject["id"]!!.jsonPrimitive.content })

                val pinnedObj = sessions1[0].jsonObject
                assertEquals(true, pinnedObj["summary"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(true, pinnedObj["summaryOnly"]?.jsonPrimitive?.booleanOrNull)
                assertEquals(4, pinnedObj["messageCount"]?.jsonPrimitive?.intOrNull)
                // 4 messages + 2 expanded tool_call entries = 6 projected entries
                assertEquals(6, pinnedObj["entryCount"]?.jsonPrimitive?.intOrNull)
                assertEquals(expectedPreview, pinnedObj["lastPreview"]?.jsonPrimitive?.content)
                assertEquals(0, pinnedObj["entries"]!!.jsonArray.size)

                val activeObj = sessions1[1].jsonObject
                assertEquals(1, activeObj["entryCount"]?.jsonPrimitive?.intOrNull)
                assertEquals("Hello world", activeObj["lastPreview"]?.jsonPrimitive?.content)
                assertEquals(true, activeObj["summaryOnly"]?.jsonPrimitive?.booleanOrNull)

                // 2. includeArchived=1 includes archived records and keeps pinned first, then updatedAt desc
                val (code2, body2) = rawGet(port, "/v1/sessions?includeArchived=1&summary=1", "tok-parity")
                assertEquals(200, code2)
                val sessions2 = json.parseToJsonElement(body2).jsonObject["sessions"]!!.jsonArray
                assertEquals(
                    listOf("sess-pinned", "sess-archived", "sess-active"),
                    sessions2.map { it.jsonObject["id"]!!.jsonPrimitive.content },
                )

                // 3. includeArchived=true (case-insensitive) also includes archived records
                val (code3, body3) = rawGet(port, "/v1/sessions?includeArchived=TRUE&summary=1", "tok-parity")
                assertEquals(200, code3)
                val sessions3 = json.parseToJsonElement(body3).jsonObject["sessions"]!!.jsonArray
                assertEquals(3, sessions3.size)
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun patchMissingOrDeletedSessionReturnsNullAndLoopbackReturns404WithoutResurrection() {
        val tempRoot = Files.createTempDirectory("osmat-patch-404-").toFile()
        val key = SecureConfigStore.generateJvmTestKey()
        val storeDir = File(tempRoot, "store")
        val store = SecureConfigStore(key, storageDir = storeDir)
        try {
            val active = record("sess-keep", updatedAt = 1_000L)
            val doomed = record("sess-delete", updatedAt = 2_000L)
            store.upsertSession(active)
            store.upsertSession(doomed)

            // Pure helper returns null for unknown ID
            assertNull(SessionStoreSupport.patchMetadataInList(listOf(active), "unknown-id", title = "Ghost"))

            // Store patch returns null for unknown ID and writes nothing
            assertNull(store.patchSessionMetadata("unknown-id", title = "Ghost", effort = "high"))
            assertNull(store.getSession("unknown-id"))

            // Delete session then attempt late store patch
            assertTrue(store.deleteSession("sess-delete"))
            assertNull(store.patchSessionMetadata("sess-delete", modelId = "gpt-5.4", effort = "high"))
            assertNull(store.getSession("sess-delete"))

            LoopbackControlServer(
                requestedPort = 0,
                assetLoader = { null },
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                authToken = "tok-patch",
            ).use { server ->
                val port = server.start()

                // Late PATCH on deleted session returns 404 session_not_found
                val (deletedCode, deletedBody) = rawPatch(port, "/v1/sessions/sess-delete", "tok-patch", """{"title":"Resurrected","effort":"high"}""")
                assertEquals(404, deletedCode)
                assertEquals("""{"ok":false,"error":"session_not_found"}""", deletedBody)

                // PATCH on unknown session also returns 404 session_not_found
                val (unknownCode, unknownBody) = rawPatch(port, "/v1/sessions/no-such-session", "tok-patch", """{"modelId":"gpt-5.4"}""")
                assertEquals(404, unknownCode)
                assertEquals("""{"ok":false,"error":"session_not_found"}""", unknownBody)

                // PATCH on existing session succeeds with 200
                val (okCode, okBody) = rawPatch(port, "/v1/sessions/sess-keep", "tok-patch", """{"title":"Still Alive"}""")
                assertEquals(200, okCode)
                val patchedObj = json.parseToJsonElement(okBody).jsonObject["session"]!!.jsonObject
                assertEquals("Still Alive", patchedObj["title"]?.jsonPrimitive?.content)
                val (summaryCode, summaryBody) = rawPatch(
                    port, "/v1/sessions/sess-keep?summary=1", "tok-patch", """{"modelId":"adjustable","effort":"high"}""",
                )
                assertEquals(200, summaryCode)
                val summary = json.parseToJsonElement(summaryBody).jsonObject["session"]!!.jsonObject
                assertEquals("true", summary["summaryOnly"]?.jsonPrimitive?.content)
                assertEquals("[]", summary["entries"].toString())
                assertEquals("adjustable", summary["modelId"]?.jsonPrimitive?.content)
                assertEquals("high", summary["effort"]?.jsonPrimitive?.content)
            }

            // Reopen from disk to confirm no phantom session was persisted
            val reopened = SecureConfigStore(key, storageDir = storeDir)
            assertEquals(listOf("sess-keep"), reopened.listSessions().map { it.id })
            assertEquals("high", reopened.getSession("sess-keep")?.effort)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun pinnedCapFullFailsFastOnCreateBranchAppendAndOverCapUnpinWithHttp409() {
        val tempRoot = Files.createTempDirectory("osmat-pinned-cap-").toFile()
        val key = SecureConfigStore.generateJvmTestKey()
        val storeDir = File(tempRoot, "store")
        val store = SecureConfigStore(key, storageDir = storeDir)
        try {
            for (i in 1..SessionStoreSupport.MAX_SESSIONS) {
                val msg = SecureConfigStore.StoredSessionMessage(
                    entryId = "u-$i",
                    role = "user",
                    content = "Pinned msg $i",
                    timestampMs = 1_000L + i,
                )
                store.upsertSession(record("pin-$i", updatedAt = 1_000L + i, pinned = true, messages = listOf(msg)))
            }
            assertEquals(SessionStoreSupport.MAX_SESSIONS, store.listSessions().size)

            fun assertCapacityExceeded(block: () -> Unit) {
                var caught: SessionCapacityExceededException? = null
                try {
                    block()
                } catch (err: SessionCapacityExceededException) {
                    caught = err
                }
                assertNotNull("Expected SessionCapacityExceededException", caught)
            }

            assertCapacityExceeded { store.createSessionIfAbsent(record("new-create", updatedAt = 9_000L)) }
            assertCapacityExceeded { store.upsertSession(record("new-upsert", updatedAt = 9_001L)) }
            assertCapacityExceeded { store.branchSessionWithResult("pin-1", "u-1", newSessionId = "new-branch") }
            assertCapacityExceeded {
                store.appendStructuredMessages(
                    sessionId = "new-append",
                    modelId = "gpt-5",
                    newMessages = listOf(SecureConfigStore.StoredSessionMessage(role = "user", content = "hi", timestampMs = 9_002L)),
                )
            }
            assertNull(store.getSession("new-create"))
            assertNull(store.getSession("new-branch"))
            assertNull(store.getSession("new-append"))
            assertEquals(SessionStoreSupport.MAX_SESSIONS, store.listSessions().size)

            // Updating an existing pinned session still succeeds at pinned cap
            store.appendStructuredMessages(
                sessionId = "pin-1",
                modelId = "gpt-5",
                newMessages = listOf(SecureConfigStore.StoredSessionMessage(role = "assistant", content = "ok", timestampMs = 9_003L)),
            )
            assertEquals(2, store.getSession("pin-1")?.messages?.size)

            LoopbackControlServer(
                requestedPort = 0,
                assetLoader = { null },
                configStore = store,
                posixShell = EmbeddedPosixShell(workspaceRoot = File(tempRoot, "ws")),
                authToken = "tok-cap",
            ).use { server ->
                val port = server.start()

                fun assertHttp409Capacity(code: Int, body: String) {
                    assertEquals(409, code)
                    val obj = json.parseToJsonElement(body).jsonObject
                    assertEquals(false, obj["ok"]?.jsonPrimitive?.booleanOrNull)
                    assertEquals("SESSION_CAPACITY_EXCEEDED", obj["code"]?.jsonPrimitive?.content)
                    assertEquals("session_capacity_exceeded", obj["error"]?.jsonPrimitive?.content)
                    assertTrue(obj["message"]?.jsonPrimitive?.content?.contains("Unpin", ignoreCase = true) == true)
                }

                val (createCode, createBody) = rawPost(port, "/v1/sessions", "tok-cap", """{"id":"http-new","title":"New"}""")
                assertHttp409Capacity(createCode, createBody)
                assertNull(store.getSession("http-new"))

                val (branchCode, branchBody) = rawPost(
                    port,
                    "/v1/sessions/pin-1/branch",
                    "tok-cap",
                    """{"entryId":"u-1","newSessionId":"http-branch"}""",
                )
                assertHttp409Capacity(branchCode, branchBody)
                assertNull(store.getSession("http-branch"))

                // Over-cap pinned store (>50 pinned): unpinning must fail fast with 409 instead of silently deleting
                store.upsertSession(record("pin-51", updatedAt = 9_999L, pinned = true))
                val (unpinCode, unpinBody) = rawPatch(port, "/v1/sessions/pin-1", "tok-cap", """{"pinned":false}""")
                assertHttp409Capacity(unpinCode, unpinBody)
                assertEquals(true, store.getSession("pin-1")?.pinned)

                // Dropping back to 50 pinned lets unpin succeed and frees a slot for new sessions
                assertTrue(store.deleteSession("pin-51"))
                val (okUnpinCode, _) = rawPatch(port, "/v1/sessions/pin-1", "tok-cap", """{"pinned":false}""")
                assertEquals(200, okUnpinCode)
                assertEquals(false, store.getSession("pin-1")?.pinned)
            }

            val reopened = SecureConfigStore(key, storageDir = storeDir)
            assertEquals(SessionStoreSupport.MAX_SESSIONS, reopened.listSessions().size)
            assertNull(reopened.getSession("http-new"))
            assertNull(reopened.getSession("http-branch"))
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    private fun rawPost(port: Int, path: String, token: String, jsonBody: String): Pair<Int, String> =
        rawRequest("POST", port, path, token, jsonBody)

    private fun rawPatch(port: Int, path: String, token: String, jsonBody: String): Pair<Int, String> =
        rawRequest("PATCH", port, path, token, jsonBody)

    private fun rawRequest(method: String, port: Int, path: String, token: String, jsonBody: String): Pair<Int, String> {
        Socket("127.0.0.1", port).use { sock ->
            sock.soTimeout = 5_000
            val bytes = jsonBody.toByteArray(StandardCharsets.UTF_8)
            val req = "$method $path HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nX-Osmat-Token: $token\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
            sock.getOutputStream().write(req.toByteArray(StandardCharsets.UTF_8))
            sock.getOutputStream().write(bytes)
            sock.getOutputStream().flush()
            val reader = BufferedReader(InputStreamReader(sock.getInputStream(), StandardCharsets.UTF_8))
            val statusLine = reader.readLine() ?: return 0 to ""
            val code = statusLine.split(" ").getOrNull(1)?.toIntOrNull() ?: 0
            while (true) {
                val line = reader.readLine() ?: break
                if (line.isEmpty()) break
            }
            val sb = StringBuilder()
            val buf = CharArray(2048)
            while (true) {
                val n = reader.read(buf)
                if (n < 0) break
                sb.append(buf, 0, n)
            }
            return code to sb.toString()
        }
    }

    private fun rawGet(port: Int, path: String, token: String): Pair<Int, String> {
        Socket("127.0.0.1", port).use { sock ->
            sock.soTimeout = 5_000
            val req = "GET $path HTTP/1.1\r\nHost: 127.0.0.1:$port\r\nX-Osmat-Token: $token\r\nConnection: close\r\n\r\n"
            sock.getOutputStream().write(req.toByteArray(StandardCharsets.UTF_8))
            sock.getOutputStream().flush()
            val reader = BufferedReader(InputStreamReader(sock.getInputStream(), StandardCharsets.UTF_8))
            val statusLine = reader.readLine() ?: return 0 to ""
            val code = statusLine.split(" ").getOrNull(1)?.toIntOrNull() ?: 0
            while (true) {
                val line = reader.readLine() ?: break
                if (line.isEmpty()) break
            }
            val sb = StringBuilder()
            val buf = CharArray(2048)
            while (true) {
                val n = reader.read(buf)
                if (n < 0) break
                sb.append(buf, 0, n)
            }
            return code to sb.toString()
        }
    }
}
