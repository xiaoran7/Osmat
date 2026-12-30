package dev.tanner.osmat

import dev.tanner.osmat.security.SecureConfigStore
import dev.tanner.osmat.security.SecureConfigStore.StoredSessionMessage
import dev.tanner.osmat.security.SecureConfigStore.StoredSessionRecord
import dev.tanner.osmat.security.SessionDiskStore
import dev.tanner.osmat.security.SessionStoreSupport
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.IOException
import java.io.SyncFailedException
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.SecretKey
import kotlin.concurrent.thread

/**
 * Unit tests for per-session atomic disk persistence, legacy migration, failure recovery,
 * MAX_SESSIONS eviction, lock-free reads, and restart consistency.
 *
 * Author: Tanner
 */
class SessionDiskStoreTest {

    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }

    private fun newTempDir(): File = Files.createTempDirectory("osmat-session-disk-test").toFile()

    private fun newStore(dir: File, key: SecretKey = SecureConfigStore.generateJvmTestKey()): SecureConfigStore =
        SecureConfigStore(key, LinkedHashMap(), dir)

    private fun sampleSession(id: String, updatedAt: Long, text: String = "msg-$id"): StoredSessionRecord =
        StoredSessionRecord(
            id = id,
            title = "Title $id",
            modelId = "gpt-5.4",
            createdAt = updatedAt - 100L,
            updatedAt = updatedAt,
            messages = listOf(StoredSessionMessage(role = "user", content = text, timestampMs = updatedAt, entryId = "e_$id")),
        )

    @Test
    fun legacySessionsJsonMigratesOnceToPerSessionFilesAndDeletesLegacyFile() {
        val dir = newTempDir()
        try {
            val legacy = listOf(
                sampleSession("legacy_1", 1_000L, "first"),
                sampleSession("legacy_2", 2_000L, "second"),
                sampleSession("legacy/with/../special", 3_000L, "third"),
            )
            File(dir, "sessions.json").writeText(json.encodeToString(legacy), StandardCharsets.UTF_8)

            val store = newStore(dir)
            val loaded = store.listSessions()
            assertEquals(listOf("legacy/with/../special", "legacy_2", "legacy_1"), loaded.map { it.id })
            assertEquals("third", store.getSession("legacy/with/../special")?.messages?.single()?.content)
            assertFalse("Legacy sessions.json should be deleted after full migration", File(dir, "sessions.json").exists())

            val sessionsDir = File(dir, "sessions")
            assertTrue(sessionsDir.isDirectory)
            val files = sessionsDir.listFiles().orEmpty()
            assertEquals(3, files.count { it.isFile && it.name.endsWith(".json") })
            assertTrue(files.none { it.name.endsWith(".tmp") })
            // Verify path-safe encoding kept all files strictly inside sessions/
            val canonicalSessions = sessionsDir.canonicalFile.toPath()
            for (f in files) {
                assertTrue(f.canonicalFile.toPath().startsWith(canonicalSessions))
            }
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun interruptedMigrationRecoversRemainingSessionsAndSkipsCorruptAndTmpFiles() {
        val dir = newTempDir()
        try {
            val s1 = sampleSession("mig_1", 1_000L, "old-s1")
            val s1Newer = sampleSession("mig_1", 5_000L, "newer-s1")
            val s2 = sampleSession("mig_2", 2_000L, "from-legacy-s2")
            val s3 = sampleSession("mig_3", 3_000L, "from-legacy-s3")
            // Legacy file still present because previous migration crashed midway
            File(dir, "sessions.json").writeText(json.encodeToString(listOf(s1, s2, s3)), StandardCharsets.UTF_8)

            val sessionsDir = File(dir, "sessions").apply { mkdirs() }
            // s1 already migrated with a newer timestamp
            File(sessionsDir, SessionDiskStore.sessionFileName(s1.id))
                .writeText(json.encodeToString(s1Newer), StandardCharsets.UTF_8)
            // s2 has a corrupt partial json file and a leftover .tmp file
            File(sessionsDir, SessionDiskStore.sessionFileName(s2.id)).writeText("{truncated json", StandardCharsets.UTF_8)
            File(sessionsDir, "${SessionDiskStore.sessionFileName(s3.id)}.tmp").writeText("{partial tmp", StandardCharsets.UTF_8)
            // Unrelated corrupt json file that should be skipped gracefully
            File(sessionsDir, "corrupt_orphan.json").writeText("not-json", StandardCharsets.UTF_8)

            val store = newStore(dir)
            val loaded = store.listSessions()
            assertEquals(listOf("mig_1", "mig_3", "mig_2"), loaded.map { it.id })
            assertEquals("newer-s1", store.getSession("mig_1")?.messages?.single()?.content)
            assertEquals("from-legacy-s2", store.getSession("mig_2")?.messages?.single()?.content)
            assertEquals("from-legacy-s3", store.getSession("mig_3")?.messages?.single()?.content)
            assertFalse("Legacy sessions.json should be removed once recovery finishes", File(dir, "sessions.json").exists())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun writeFailurePreservesLastRecoverableDataOnDiskAndInMemory() {
        val dir = newTempDir()
        try {
            val store = newStore(dir)
            store.upsertSession(sampleSession("safe_1", 1_000L, "good-v1"))
            assertEquals("good-v1", store.getSession("safe_1")?.messages?.single()?.content)

            // Obstruct the .tmp path with a directory so FileOutputStream(tmp) fails deterministically
            val sessionsDir = File(dir, "sessions")
            val blockingTmp = File(sessionsDir, "${SessionDiskStore.sessionFileName("safe_1")}.tmp")
            assertTrue(blockingTmp.mkdirs())

            var failed = false
            try {
                store.upsertSession(sampleSession("safe_1", 2_000L, "bad-v2"))
            } catch (_: Throwable) {
                failed = true
            }
            assertTrue("Expected write failure when .tmp path is obstructed", failed)
            // In-memory snapshot must still hold last recoverable state
            assertEquals("good-v1", store.getSession("safe_1")?.messages?.single()?.content)

            // Remove obstruction and verify restart reloads good-v1 cleanly
            assertTrue(blockingTmp.delete())
            val restarted = newStore(dir)
            assertEquals("good-v1", restarted.getSession("safe_1")?.messages?.single()?.content)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun maxSessionsEvictionDeletesOldestDiskFiles() {
        val dir = newTempDir()
        try {
            val store = newStore(dir)
            val total = SessionStoreSupport.MAX_SESSIONS + 5
            for (i in 1..total) {
                store.upsertSession(sampleSession("sess_$i", i * 1_000L, "body-$i"))
            }

            val retained = store.listSessions()
            assertEquals(SessionStoreSupport.MAX_SESSIONS, retained.size)
            for (evictedIdx in 1..5) {
                val id = "sess_$evictedIdx"
                assertNull("Evicted session $id should not be in memory", store.getSession(id))
                assertFalse(
                    "Evicted session $id file should be deleted from disk",
                    File(File(dir, "sessions"), SessionDiskStore.sessionFileName(id)).exists(),
                )
            }
            val diskFiles = File(dir, "sessions").listFiles { f -> f.isFile && f.name.endsWith(".json") }.orEmpty()
            assertEquals(SessionStoreSupport.MAX_SESSIONS, diskFiles.size)

            // Explicit deleteSession also removes its disk file
            assertTrue(store.deleteSession("sess_$total"))
            assertFalse(File(File(dir, "sessions"), SessionDiskStore.sessionFileName("sess_$total")).exists())
            assertEquals(SessionStoreSupport.MAX_SESSIONS - 1, store.listSessions().size)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun concurrentReadsAreNotBlockedBySessionDiskWrites() {
        val dir = newTempDir()
        try {
            val store = newStore(dir)
            store.writeMemoryMd("Memory line for concurrent read verification")
            val payload = "Concurrent read/write verification payload. ".repeat(4)
            for (s in 0 until SessionStoreSupport.MAX_SESSIONS) {
                store.upsertSession(sampleSession("conc_$s", 10_000L + s, payload))
            }
            // Prime snapshot and memory cache
            assertEquals(SessionStoreSupport.MAX_SESSIONS, store.listSessions().size)
            assertTrue(store.readMemoryMd().contains("Memory line"))

            val writing = AtomicBoolean(true)
            val started = CountDownLatch(1)
            val listReadCount = AtomicInteger(0)
            val memReadCount = AtomicInteger(0)

            val listReader = thread(name = "test-list-reader") {
                started.await(5, TimeUnit.SECONDS)
                while (writing.get()) {
                    val list = store.listSessions()
                    assertEquals(SessionStoreSupport.MAX_SESSIONS, list.size)
                    listReadCount.incrementAndGet()
                }
            }

            val memReader = thread(name = "test-mem-reader") {
                started.await(5, TimeUnit.SECONDS)
                while (writing.get()) {
                    val mem = store.readMemoryMd()
                    assertTrue(mem.isNotEmpty())
                    memReadCount.incrementAndGet()
                }
            }

            started.countDown()
            for (i in 0 until 15) {
                store.appendSessionTurn("conc_0", "gpt-5.4", "u-$i $payload", "a-$i $payload")
            }
            writing.set(false)
            listReader.join(5_000)
            memReader.join(5_000)

            assertTrue("Expected high-throughput lock-free listSessions reads, got ${listReadCount.get()}", listReadCount.get() > 100)
            assertTrue("Expected high-throughput decoupled readMemoryMd reads, got ${memReadCount.get()}", memReadCount.get() > 100)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun restartConsistencyMatchesBeforeRestartState() {
        val dir = newTempDir()
        try {
            val key = SecureConfigStore.generateJvmTestKey()
            val first = newStore(dir, key)
            first.appendSessionTurn("restart_a", "gpt-5.4", "hello a", "reply a")
            first.patchSessionMetadata("restart_a", title = "Pinned A", pinned = true, effort = "high")
            first.appendSessionTurn("restart_b", "gpt-5.4", "hello b", "reply b")
            first.appendSessionTurn("restart_c", "gpt-5.4", "hello c", "reply c")
            assertTrue(first.deleteSession("restart_b"))

            val beforeRestart = first.listSessions()
            val reopened = newStore(dir, key)
            val afterRestart = reopened.listSessions()

            assertEquals(beforeRestart, afterRestart)
            assertNull(reopened.getSession("restart_b"))
            val reloadedA = reopened.getSession("restart_a")
            assertNotNull(reloadedA)
            assertEquals("Pinned A", reloadedA?.title)
            assertEquals(true, reloadedA?.pinned)
            assertEquals("high", reloadedA?.effort)
            assertEquals(2, reloadedA?.messages?.size)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun fsyncFailurePropagatesAndPreservesRecoverableStateAcrossRestart() {
        val dir = newTempDir()
        try {
            val key = SecureConfigStore.generateJvmTestKey()
            val failSync = AtomicBoolean(false)
            val store = SecureConfigStore(key, LinkedHashMap(), dir) { storageDir, j ->
                SessionDiskStore(
                    storageDir = storageDir,
                    json = j,
                    syncFd = { fd ->
                        if (failSync.get()) throw SyncFailedException("simulated fsync failure")
                        fd.sync()
                    },
                )
            }
            store.upsertSession(sampleSession("sync_1", 1_000L, "good-v1"))
            assertEquals("good-v1", store.getSession("sync_1")?.messages?.single()?.content)

            failSync.set(true)
            var thrown: Throwable? = null
            try {
                store.upsertSession(sampleSession("sync_1", 2_000L, "bad-v2"))
            } catch (t: Throwable) {
                thrown = t
            }
            assertTrue("Expected SyncFailedException to propagate, got $thrown", thrown is SyncFailedException)
            assertEquals("good-v1", store.getSession("sync_1")?.messages?.single()?.content)
            val tmpFiles = File(dir, "sessions").listFiles { f -> f.name.endsWith(".tmp") }.orEmpty()
            assertTrue("No .tmp residue should remain after fsync failure", tmpFiles.isEmpty())

            val restarted = newStore(dir, key)
            assertEquals("good-v1", restarted.getSession("sync_1")?.messages?.single()?.content)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun migrationFsyncFailurePreservesLegacyFileAndRecoversOnRestart() {
        val dir = newTempDir()
        try {
            val key = SecureConfigStore.generateJvmTestKey()
            val legacy = listOf(
                sampleSession("mig_sync_1", 1_000L, "legacy-one"),
                sampleSession("mig_sync_2", 2_000L, "legacy-two"),
            )
            val legacyFile = File(dir, "sessions.json")
            legacyFile.writeText(json.encodeToString(legacy), StandardCharsets.UTF_8)

            val failingStore = SecureConfigStore(key, LinkedHashMap(), dir) { storageDir, j ->
                SessionDiskStore(
                    storageDir = storageDir,
                    json = j,
                    syncFd = { throw SyncFailedException("simulated migration fsync failure") },
                )
            }
            assertEquals(2, failingStore.listSessions().size)
            assertTrue("Legacy sessions.json must be preserved when migration fsync fails", legacyFile.isFile)
            val tmpFiles = File(dir, "sessions").listFiles { f -> f.name.endsWith(".tmp") }.orEmpty()
            assertTrue("No .tmp residue should remain after failed migration", tmpFiles.isEmpty())

            val restarted = newStore(dir, key)
            val recovered = restarted.listSessions()
            assertEquals(listOf("mig_sync_2", "mig_sync_1"), recovered.map { it.id })
            assertEquals("legacy-one", restarted.getSession("mig_sync_1")?.messages?.single()?.content)
            assertEquals("legacy-two", restarted.getSession("mig_sync_2")?.messages?.single()?.content)
            assertFalse("Legacy sessions.json should be deleted once restart migration succeeds", legacyFile.exists())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun deleteFailurePropagatesAndPreservesRecoverableStateAcrossRestart() {
        val dir = newTempDir()
        val sessionsDir = File(dir, "sessions")
        try {
            val key = SecureConfigStore.generateJvmTestKey()
            val failDelete = AtomicBoolean(false)
            val store = SecureConfigStore(key, LinkedHashMap(), dir) { storageDir, j ->
                SessionDiskStore(
                    storageDir = storageDir,
                    json = j,
                    deleteFile = { f -> if (failDelete.get()) false else Files.deleteIfExists(f.toPath()) },
                )
            }
            store.upsertSession(sampleSession("keep_1", 1_000L, "keep"))
            store.upsertSession(sampleSession("del_1", 2_000L, "delete-target"))

            failDelete.set(true)
            var thrown: Throwable? = null
            try {
                store.deleteSession("del_1")
            } catch (t: Throwable) {
                thrown = t
            }
            assertTrue("Expected IOException when delete returns false, got $thrown", thrown is IOException)
            assertNotNull("Session must remain in memory when disk delete fails", store.getSession("del_1"))
            assertTrue(File(sessionsDir, SessionDiskStore.sessionFileName("del_1")).isFile)

            val restarted = newStore(dir, key)
            assertNotNull("Session must still be present after restart", restarted.getSession("del_1"))
            assertNotNull(restarted.getSession("keep_1"))

            // Also verify real filesystem delete failure when sessionsDir is read-only (non-root POSIX)
            if (sessionsDir.setWritable(false) && !sessionsDir.canWrite()) {
                var fsThrown: Throwable? = null
                try {
                    restarted.deleteSession("del_1")
                } catch (t: Throwable) {
                    fsThrown = t
                } finally {
                    sessionsDir.setWritable(true)
                }
                assertTrue("Expected IOException on read-only sessionsDir delete, got $fsThrown", fsThrown is IOException)
                assertNotNull(restarted.getSession("del_1"))
            }

            // Once writable, deletion succeeds and persists across restart
            assertTrue(restarted.deleteSession("del_1"))
            val afterDeleteRestart = newStore(dir, key)
            assertNull(afterDeleteRestart.getSession("del_1"))
            assertNotNull(afterDeleteRestart.getSession("keep_1"))
        } finally {
            sessionsDir.setWritable(true)
            dir.deleteRecursively()
        }
    }

    @Test
    fun concurrentSavesNeverAllowStaleSnapshotToOverwriteNewerValue() {
        val dir = newTempDir()
        try {
            val key = SecureConfigStore.generateJvmTestKey()
            val store = newStore(dir, key)

            // Direct stale upsert must not overwrite newer record
            store.upsertSession(sampleSession("race_1", 5_000L, "newer-v2"))
            val result = store.upsertSession(sampleSession("race_1", 1_000L, "stale-v1"))
            assertEquals(5_000L, result.updatedAt)
            assertEquals("newer-v2", store.getSession("race_1")?.messages?.single()?.content)
            assertEquals("newer-v2", newStore(dir, key).getSession("race_1")?.messages?.single()?.content)

            // Concurrent stale and newer upserts under contention must converge to newest value
            val start = CountDownLatch(1)
            val failure = AtomicReference<Throwable?>(null)
            val threads = (0 until 8).map { worker ->
                thread(name = "stale-race-$worker") {
                    try {
                        start.await(5, TimeUnit.SECONDS)
                        val baseTs = if (worker % 2 == 0) 1_000L else 9_000L
                        for (step in 0 until 20) {
                            val ts = baseTs + step
                            store.upsertSession(sampleSession("race_multi", ts, "val-$ts"))
                        }
                    } catch (t: Throwable) {
                        failure.compareAndSet(null, t)
                    }
                }
            }
            start.countDown()
            threads.forEach { it.join(10_000) }
            assertNull("Unexpected concurrent upsert failure: ${failure.get()}", failure.get())

            val finalInMem = store.getSession("race_multi")
            assertNotNull(finalInMem)
            assertEquals(9_019L, finalInMem?.updatedAt)
            assertEquals("val-9019", finalInMem?.messages?.single()?.content)

            val finalOnDisk = newStore(dir, key).getSession("race_multi")
            assertEquals(finalInMem, finalOnDisk)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun evictedSessionsUnderTieredRetentionDoNotReappearAfterRestart() {
        val dir = newTempDir()
        try {
            val key = SecureConfigStore.generateJvmTestKey()
            val store = newStore(dir, key)
            val sessionsDir = File(dir, SessionDiskStore.SESSIONS_DIR_NAME)

            // Seed 2 very old pinned sessions, 45 active sessions, and 3 newer archived sessions (total = 50)
            store.upsertSession(sampleSession("pin_1", 100L).copy(pinned = true))
            store.upsertSession(sampleSession("pin_2", 200L).copy(pinned = true))
            for (i in 1..45) {
                store.upsertSession(sampleSession("act_$i", 10_000L + i * 100L))
            }
            for (i in 1..3) {
                store.upsertSession(sampleSession("arc_$i", 90_000L + i * 100L).copy(archived = true))
            }
            assertEquals(SessionStoreSupport.MAX_SESSIONS, store.listSessions().size)

            // Exceed cap via createSessionIfAbsent and upsertSession:
            // unpinned archived (arc_1, arc_2, arc_3) must be evicted first, then oldest unpinned active (act_1, act_2)
            assertNull("Duplicate createSessionIfAbsent must return null", store.createSessionIfAbsent(sampleSession("act_45", 999_999L)))
            assertEquals("msg-act_45", store.getSession("act_45")?.messages?.single()?.content)

            assertNotNull(store.createSessionIfAbsent(sampleSession("new_create_1", 100_000L)))
            assertNotNull(store.createSessionIfAbsent(sampleSession("new_create_2", 101_000L)))
            store.upsertSession(sampleSession("new_upsert_3", 102_000L))
            store.upsertSession(sampleSession("new_upsert_4", 103_000L))
            store.upsertSession(sampleSession("new_upsert_5", 104_000L))

            val evictedIds = listOf("arc_1", "arc_2", "arc_3", "act_1", "act_2")
            assertEquals(SessionStoreSupport.MAX_SESSIONS, store.listSessions().size)
            assertNotNull(store.getSession("pin_1"))
            assertNotNull(store.getSession("pin_2"))
            for (evictedId in evictedIds) {
                assertNull("Evicted $evictedId must not be in memory", store.getSession(evictedId))
                assertFalse(
                    "Evicted $evictedId file must be deleted from disk",
                    File(sessionsDir, SessionDiskStore.sessionFileName(evictedId)).exists(),
                )
            }

            // Delete a few retained sessions to free up slots below MAX_SESSIONS before restarting
            assertTrue(store.deleteSession("act_45"))
            assertTrue(store.deleteSession("act_44"))
            assertEquals(SessionStoreSupport.MAX_SESSIONS - 2, store.listSessions().size)

            // Restart: evicted files must NOT flow back even though slots are available
            val restarted = newStore(dir, key)
            val afterRestartIds = restarted.listSessions().map { it.id }
            assertEquals(SessionStoreSupport.MAX_SESSIONS - 2, afterRestartIds.size)
            assertEquals(listOf("pin_2", "pin_1"), afterRestartIds.take(2))
            for (evictedId in evictedIds) {
                assertNull("Evicted $evictedId must not reappear after restart", restarted.getSession(evictedId))
            }
            assertNotNull(restarted.getSession("new_create_1"))
            assertNotNull(restarted.getSession("new_upsert_5"))
            assertEquals(
                SessionStoreSupport.MAX_SESSIONS - 2,
                sessionsDir.listFiles { f -> f.isFile && f.name.endsWith(".json") }.orEmpty().size,
            )
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun archivePreservesUpdatedAtWhileNonArchivePatchKeepsUpdatedAtMonotonic() {
        val dir = newTempDir()
        try {
            val key = SecureConfigStore.generateJvmTestKey()
            val store = newStore(dir, key)
            val futureTs = System.currentTimeMillis() + 600_000L
            store.upsertSession(sampleSession("mono_1", futureTs, "future"))

            val archived = requireNotNull(store.patchSessionMetadata("mono_1", archived = true))
            assertTrue(archived.archived)
            assertEquals(futureTs, archived.updatedAt)

            val renamed = requireNotNull(store.patchSessionMetadata("mono_1", title = "Renamed Future"))
            assertEquals("Renamed Future", renamed.title)
            assertTrue("Non-archive patch must not regress updatedAt", renamed.updatedAt >= futureTs)

            val restarted = newStore(dir, key).getSession("mono_1")
            assertNotNull(restarted)
            assertEquals("Renamed Future", restarted?.title)
            assertTrue((restarted?.updatedAt ?: 0L) >= futureTs)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun corruptPerSessionFileIsQuarantinedAndPreservedAcrossSubsequentWrites() {
        val dir = newTempDir()
        try {
            val key = SecureConfigStore.generateJvmTestKey()
            val sessionsDir = File(dir, SessionDiskStore.SESSIONS_DIR_NAME).apply { mkdirs() }
            val healthy = sampleSession("healthy_1", 2_000L, "healthy-msg")
            File(sessionsDir, SessionDiskStore.sessionFileName(healthy.id))
                .writeText(json.encodeToString(healthy), StandardCharsets.UTF_8)

            val corruptName = SessionDiskStore.sessionFileName("corrupt_1")
            val corruptPayload = "{truncated-session-payload"
            File(sessionsDir, corruptName).writeText(corruptPayload, StandardCharsets.UTF_8)

            val store = newStore(dir, key)
            assertEquals(listOf("healthy_1"), store.listSessions().map { it.id })
            assertNull(store.getSession("corrupt_1"))
            assertFalse("Corrupt .json file should be moved out of active path", File(sessionsDir, corruptName).exists())

            val backups = sessionsDir.listFiles { f ->
                f.isFile && f.name.startsWith("$corruptName.corrupt.") && f.name.endsWith(".bak")
            }.orEmpty()
            assertEquals("Expected exactly one quarantine backup for corrupt session", 1, backups.size)
            assertEquals(corruptPayload, backups.single().readText(StandardCharsets.UTF_8))

            // Writing a new session with the same sessionId must preserve the .bak backup
            store.upsertSession(sampleSession("corrupt_1", 3_000L, "recreated-msg"))
            assertEquals("recreated-msg", store.getSession("corrupt_1")?.messages?.single()?.content)
            assertTrue(backups.single().isFile)
            assertEquals(corruptPayload, backups.single().readText(StandardCharsets.UTF_8))

            // Restart must load both healthy and recreated sessions and never re-parse the .bak file
            val restarted = newStore(dir, key)
            assertEquals(listOf("corrupt_1", "healthy_1"), restarted.listSessions().map { it.id })
            val backupsAfterRestart = sessionsDir.listFiles { f ->
                f.isFile && f.name.startsWith("$corruptName.corrupt.") && f.name.endsWith(".bak")
            }.orEmpty()
            assertEquals(1, backupsAfterRestart.size)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun corruptPendingEvictionsAndLegacySessionsFilesAreQuarantinedOnce() {
        val dir = newTempDir()
        try {
            val key = SecureConfigStore.generateJvmTestKey()
            val sessionsDir = File(dir, SessionDiskStore.SESSIONS_DIR_NAME).apply { mkdirs() }
            val healthy = sampleSession("ok_1", 1_000L, "still-valid")
            File(sessionsDir, SessionDiskStore.sessionFileName(healthy.id))
                .writeText(json.encodeToString(healthy), StandardCharsets.UTF_8)

            val corruptPending = File(dir, SessionDiskStore.PENDING_EVICTIONS_FILE)
            corruptPending.writeText("not-a-json-array", StandardCharsets.UTF_8)
            val corruptLegacy = File(dir, SessionDiskStore.LEGACY_SESSIONS_FILE)
            corruptLegacy.writeText("{corrupt-legacy", StandardCharsets.UTF_8)

            val store = newStore(dir, key)
            assertEquals(listOf("ok_1"), store.listSessions().map { it.id })
            assertFalse(corruptPending.exists())
            assertFalse(corruptLegacy.exists())

            val pendingBackups = dir.listFiles { f ->
                f.isFile && f.name.startsWith("${SessionDiskStore.PENDING_EVICTIONS_FILE}.corrupt.") && f.name.endsWith(".bak")
            }.orEmpty()
            val legacyBackups = dir.listFiles { f ->
                f.isFile && f.name.startsWith("${SessionDiskStore.LEGACY_SESSIONS_FILE}.corrupt.") && f.name.endsWith(".bak")
            }.orEmpty()
            assertEquals(1, pendingBackups.size)
            assertEquals("not-a-json-array", pendingBackups.single().readText(StandardCharsets.UTF_8))
            assertEquals(1, legacyBackups.size)
            assertEquals("{corrupt-legacy", legacyBackups.single().readText(StandardCharsets.UTF_8))

            // Second cold start must not create additional quarantine backups
            val restarted = newStore(dir, key)
            assertEquals(listOf("ok_1"), restarted.listSessions().map { it.id })
            assertEquals(
                1,
                dir.listFiles { f ->
                    f.isFile && f.name.startsWith("${SessionDiskStore.PENDING_EVICTIONS_FILE}.corrupt.") && f.name.endsWith(".bak")
                }.orEmpty().size,
            )
            assertEquals(
                1,
                dir.listFiles { f ->
                    f.isFile && f.name.startsWith("${SessionDiskStore.LEGACY_SESSIONS_FILE}.corrupt.") && f.name.endsWith(".bak")
                }.orEmpty().size,
            )
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun directWriteSessionQuarantinesUnloadedCorruptFileBeforeOverwrite() {
        val dir = newTempDir()
        try {
            val diskStore = SessionDiskStore(dir, json)
            val sessionsDir = diskStore.sessionsDir.apply { mkdirs() }
            val corruptName = SessionDiskStore.sessionFileName("direct_1")
            val corruptFile = File(sessionsDir, corruptName)
            corruptFile.writeText("{broken-before-write", StandardCharsets.UTF_8)

            // Write directly without calling loadAll() first
            diskStore.writeSession(sampleSession("direct_1", 5_000L, "fresh-data"))

            val backups = sessionsDir.listFiles { f ->
                f.isFile && f.name.startsWith("$corruptName.corrupt.") && f.name.endsWith(".bak")
            }.orEmpty()
            assertEquals("Corrupt file should be quarantined before overwrite", 1, backups.size)
            assertEquals("{broken-before-write", backups.single().readText(StandardCharsets.UTF_8))

            val reloaded = SessionDiskStore(dir, json).loadAll()
            assertEquals(listOf("direct_1"), reloaded.map { it.id })
            assertEquals("fresh-data", reloaded.single().messages.single().content)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun quarantineFailureOnReadOnlyDirectoryLeavesOriginalCorruptFileIntact() {
        val dir = newTempDir()
        val sessionsDir = File(dir, SessionDiskStore.SESSIONS_DIR_NAME).apply { mkdirs() }
        try {
            val corruptName = SessionDiskStore.sessionFileName("ro_1")
            val corruptFile = File(sessionsDir, corruptName)
            corruptFile.writeText("{readonly-corrupt", StandardCharsets.UTF_8)

            if (sessionsDir.setWritable(false) && !sessionsDir.canWrite()) {
                try {
                    val loaded = SessionDiskStore(dir, json).loadAll()
                    assertTrue(loaded.isEmpty())
                    assertTrue("Original corrupt file must remain intact when quarantine fails", corruptFile.isFile)
                    assertEquals("{readonly-corrupt", corruptFile.readText(StandardCharsets.UTF_8))
                    val backups = sessionsDir.listFiles { f -> f.name.endsWith(".bak") }.orEmpty()
                    assertTrue("No partial backup should remain when quarantine fails", backups.isEmpty())
                } finally {
                    sessionsDir.setWritable(true)
                }
            }
        } finally {
            sessionsDir.setWritable(true)
            dir.deleteRecursively()
        }
    }

    @Test
    fun legacyMigrationSkipsPendingEvictionIdsAndMigratesNonEvictedSessions() {
        val dir = newTempDir()
        try {
            val evicted = sampleSession("evicted_legacy", 9_000L, "should-stay-deleted")
            val kept = sampleSession("keep_legacy", 2_000L, "should-migrate")
            val sessionsDir = File(dir, SessionDiskStore.SESSIONS_DIR_NAME).apply { mkdirs() }
            File(sessionsDir, SessionDiskStore.sessionFileName(evicted.id))
                .writeText(json.encodeToString(evicted), StandardCharsets.UTF_8)
            File(dir, SessionDiskStore.LEGACY_SESSIONS_FILE)
                .writeText(json.encodeToString(listOf(evicted, kept)), StandardCharsets.UTF_8)
            File(dir, SessionDiskStore.PENDING_EVICTIONS_FILE)
                .writeText(json.encodeToString(listOf(evicted.id)), StandardCharsets.UTF_8)

            val loaded = SessionDiskStore(dir, json).loadAll()
            assertEquals(listOf("keep_legacy"), loaded.map { it.id })
            assertTrue(File(sessionsDir, SessionDiskStore.sessionFileName(kept.id)).isFile)
            assertFalse(File(sessionsDir, SessionDiskStore.sessionFileName(evicted.id)).exists())
            assertFalse(File(dir, SessionDiskStore.LEGACY_SESSIONS_FILE).exists())
            assertFalse(File(dir, SessionDiskStore.PENDING_EVICTIONS_FILE).exists())

            val restarted = SessionDiskStore(dir, json).loadAll()
            assertEquals(listOf("keep_legacy"), restarted.map { it.id })
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun partialLegacyMigrationFailurePreservesPendingEvictionsAcrossRestart() {
        val dir = newTempDir()
        try {
            val evicted = sampleSession("evicted_partial", 8_000L, "evicted")
            val kept = sampleSession("keep_partial", 3_000L, "kept")
            val sessionsDir = File(dir, SessionDiskStore.SESSIONS_DIR_NAME).apply { mkdirs() }
            File(dir, SessionDiskStore.LEGACY_SESSIONS_FILE)
                .writeText(json.encodeToString(listOf(evicted, kept)), StandardCharsets.UTF_8)
            val pendingFile = File(dir, SessionDiskStore.PENDING_EVICTIONS_FILE)
            pendingFile.writeText(json.encodeToString(listOf(evicted.id)), StandardCharsets.UTF_8)
            val blockingTmp = File(sessionsDir, "${SessionDiskStore.sessionFileName(kept.id)}.tmp")
            assertTrue(blockingTmp.mkdirs())

            val firstLoad = SessionDiskStore(dir, json).loadAll()
            assertEquals(listOf("keep_partial"), firstLoad.map { it.id })
            assertFalse(File(sessionsDir, SessionDiskStore.sessionFileName(evicted.id)).exists())
            assertTrue(File(dir, SessionDiskStore.LEGACY_SESSIONS_FILE).isFile)
            assertTrue("Pending evictions must stay on disk while legacy file remains", pendingFile.isFile)
            assertEquals(listOf("evicted_partial"), json.decodeFromString<List<String>>(pendingFile.readText(StandardCharsets.UTF_8)))

            assertTrue(blockingTmp.delete())
            val recovered = SessionDiskStore(dir, json).loadAll()
            assertEquals(listOf("keep_partial"), recovered.map { it.id })
            assertTrue(File(sessionsDir, SessionDiskStore.sessionFileName(kept.id)).isFile)
            assertFalse(File(sessionsDir, SessionDiskStore.sessionFileName(evicted.id)).exists())
            assertFalse(File(dir, SessionDiskStore.LEGACY_SESSIONS_FILE).exists())
            assertFalse(pendingFile.exists())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun legacyMigrationSucceedsAndKeepsPendingEvictionsWhenLegacyFileDeleteFails() {
        val dir = newTempDir()
        try {
            val kept = sampleSession("keep_del_fail", 4_000L, "kept")
            File(dir, SessionDiskStore.LEGACY_SESSIONS_FILE)
                .writeText(json.encodeToString(listOf(kept)), StandardCharsets.UTF_8)
            val pendingFile = File(dir, SessionDiskStore.PENDING_EVICTIONS_FILE)
            pendingFile.writeText(json.encodeToString(listOf("evicted_del_fail")), StandardCharsets.UTF_8)

            val store = SessionDiskStore(
                storageDir = dir,
                json = json,
                deleteFile = { file ->
                    if (file.name == SessionDiskStore.LEGACY_SESSIONS_FILE) false
                    else Files.deleteIfExists(file.toPath())
                },
            )
            val loaded = store.loadAll()
            assertEquals(listOf("keep_del_fail"), loaded.map { it.id })
            assertTrue(store.sessionFile(kept.id).isFile)
            assertTrue(File(dir, SessionDiskStore.LEGACY_SESSIONS_FILE).isFile)
            assertTrue(pendingFile.isFile)

            // Reconciling while legacy sessions.json still cannot be unlinked must keep pending evictions intact
            store.reconcilePendingEvictions()
            assertTrue(File(dir, SessionDiskStore.LEGACY_SESSIONS_FILE).isFile)
            assertTrue(pendingFile.isFile)
        } finally {
            dir.deleteRecursively()
        }
    }
}
