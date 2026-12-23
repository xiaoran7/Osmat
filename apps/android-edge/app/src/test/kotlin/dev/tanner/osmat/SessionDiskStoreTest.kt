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
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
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
}
