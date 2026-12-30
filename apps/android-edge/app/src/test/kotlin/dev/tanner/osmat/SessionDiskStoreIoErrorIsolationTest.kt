package dev.tanner.osmat

import dev.tanner.osmat.security.SecureConfigStore.StoredSessionMessage
import dev.tanner.osmat.security.SecureConfigStore.StoredSessionRecord
import dev.tanner.osmat.security.SessionDiskStore
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.IOException
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Unit tests verifying that transient file IO errors in [SessionDiskStore] propagate fail-fast
 * without quarantining healthy files or clearing pending eviction state, while genuine JSON
 * corruption continues to quarantine files into `.corrupt.<ts>.bak`.
 *
 * Author: Tanner
 */
class SessionDiskStoreIoErrorIsolationTest {

    private val json = Json { ignoreUnknownKeys = true; encodeDefaults = true }

    private fun newTempDir(): File = Files.createTempDirectory("osmat-session-io-isolation").toFile()

    private fun sampleSession(id: String, updatedAt: Long, text: String = "msg-$id"): StoredSessionRecord =
        StoredSessionRecord(
            id = id,
            title = "Title $id",
            modelId = "gpt-5.4",
            createdAt = updatedAt - 100L,
            updatedAt = updatedAt,
            messages = listOf(
                StoredSessionMessage(role = "user", content = text, timestampMs = updatedAt, entryId = "e_$id"),
            ),
        )

    private fun corruptBackupsIn(dir: File): List<File> =
        dir.listFiles { f -> f.isFile && f.name.contains(".corrupt.") && f.name.endsWith(".bak") }
            .orEmpty()
            .toList()

    private fun assertThrowsIoException(block: () -> Unit): IOException {
        var thrown: IOException? = null
        try {
            block()
        } catch (err: IOException) {
            thrown = err
        }
        assertNotNull("Expected IOException to propagate fail-fast", thrown)
        return thrown!!
    }

    @Test
    fun loadPendingEvictionsIoErrorPropagatesWithoutQuarantineOrSessionResurrection() {
        val dir = newTempDir()
        try {
            val sessionsDir = File(dir, SessionDiskStore.SESSIONS_DIR_NAME).apply { mkdirs() }
            val evicted = sampleSession("evicted_1", 9_000L, "must-not-resurrect")
            val kept = sampleSession("kept_1", 2_000L, "still-valid")
            val evictedFile = File(sessionsDir, SessionDiskStore.sessionFileName(evicted.id))
            evictedFile.writeText(json.encodeToString(evicted), StandardCharsets.UTF_8)
            File(sessionsDir, SessionDiskStore.sessionFileName(kept.id))
                .writeText(json.encodeToString(kept), StandardCharsets.UTF_8)
            val pendingFile = File(dir, SessionDiskStore.PENDING_EVICTIONS_FILE)
            pendingFile.writeText(json.encodeToString(listOf(evicted.id)), StandardCharsets.UTF_8)

            val failPendingRead = AtomicBoolean(true)
            val store = SessionDiskStore(
                storageDir = dir,
                json = json,
                readFileText = { file ->
                    if (failPendingRead.get() && file.name == SessionDiskStore.PENDING_EVICTIONS_FILE) {
                        throw IOException("transient EIO on pending evictions")
                    }
                    file.readText(StandardCharsets.UTF_8)
                },
            )

            assertThrowsIoException { store.loadAll() }

            assertTrue("Pending evictions file must remain intact on IOException", pendingFile.isFile)
            assertEquals(listOf(evicted.id), json.decodeFromString<List<String>>(pendingFile.readText(StandardCharsets.UTF_8)))
            assertTrue("No quarantine backup may be created on IOException", corruptBackupsIn(dir).isEmpty())
            assertTrue(corruptBackupsIn(sessionsDir).isEmpty())

            // Once transient IO clears, retry must reconcile pending evictions without resurrecting evicted_1
            failPendingRead.set(false)
            val loaded = store.loadAll()
            assertEquals(listOf("kept_1"), loaded.map { it.id })
            assertFalse("Evicted session file should be reconciled on retry", evictedFile.exists())
            assertFalse("Pending evictions file should be cleaned after reconciliation", pendingFile.exists())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun loadPendingEvictionsIoErrorPreservesInMemoryPendingEvictionIds() {
        val dir = newTempDir()
        try {
            val failDelete = AtomicBoolean(true)
            val failPendingRead = AtomicBoolean(false)
            val store = SessionDiskStore(
                storageDir = dir,
                json = json,
                deleteFile = { file ->
                    if (failDelete.get() && file.parentFile?.name == SessionDiskStore.SESSIONS_DIR_NAME) {
                        false
                    } else {
                        Files.deleteIfExists(file.toPath())
                    }
                },
                readFileText = { file ->
                    if (failPendingRead.get() && file.name == SessionDiskStore.PENDING_EVICTIONS_FILE) {
                        throw IOException("transient read failure")
                    }
                    file.readText(StandardCharsets.UTF_8)
                },
            )

            val evicted = sampleSession("evicted_mem", 5_000L, "to-evict")
            store.writeSession(evicted)
            assertTrue(store.evictSessions(listOf(evicted.id)).isEmpty())
            assertTrue(store.pendingEvictionsFile.isFile)
            assertTrue(store.sessionFile(evicted.id).isFile)

            // Trigger IOException during loadAll() -> loadPendingEvictions()
            failPendingRead.set(true)
            assertThrowsIoException { store.loadAll() }
            assertTrue(store.pendingEvictionsFile.isFile)
            assertTrue(corruptBackupsIn(dir).isEmpty())

            // In-memory pendingEvictionIds must still be populated so reconcilePendingEvictions deletes it
            failDelete.set(false)
            store.reconcilePendingEvictions()
            assertFalse("Evicted session should be deleted by preserved in-memory pendingEvictionIds", store.sessionFile(evicted.id).exists())
            assertFalse(store.pendingEvictionsFile.exists())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun loadAllLegacyFileIoErrorAbortsMigrationWithoutQuarantineOrDelete() {
        val dir = newTempDir()
        try {
            val legacyRecords = listOf(
                sampleSession("legacy_io_1", 1_000L, "first"),
                sampleSession("legacy_io_2", 2_000L, "second"),
            )
            val legacyFile = File(dir, SessionDiskStore.LEGACY_SESSIONS_FILE)
            legacyFile.writeText(json.encodeToString(legacyRecords), StandardCharsets.UTF_8)

            val failLegacyRead = AtomicBoolean(true)
            val store = SessionDiskStore(
                storageDir = dir,
                json = json,
                readFileText = { file ->
                    if (failLegacyRead.get() && file.name == SessionDiskStore.LEGACY_SESSIONS_FILE) {
                        throw IOException("transient EIO on legacy sessions.json")
                    }
                    file.readText(StandardCharsets.UTF_8)
                },
            )

            assertThrowsIoException { store.loadAll() }

            assertTrue("Legacy sessions.json must stay intact on IOException", legacyFile.isFile)
            assertTrue("No quarantine backup may be created on legacy IOException", corruptBackupsIn(dir).isEmpty())
            assertFalse(
                "Migration must not partially write session files when legacy read fails",
                File(dir, SessionDiskStore.SESSIONS_DIR_NAME).exists(),
            )

            // Retry recovers and completes migration
            failLegacyRead.set(false)
            val loaded = store.loadAll()
            assertEquals(listOf("legacy_io_2", "legacy_io_1"), loaded.map { it.id })
            assertFalse("Legacy file should be deleted after successful retry migration", legacyFile.exists())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun readExistingSessionsIoErrorPropagatesWithoutQuarantiningHealthySessionFiles() {
        val dir = newTempDir()
        try {
            val sessionsDir = File(dir, SessionDiskStore.SESSIONS_DIR_NAME).apply { mkdirs() }
            val s1 = sampleSession("healthy_1", 1_000L, "v1")
            val s2 = sampleSession("healthy_2", 2_000L, "v2")
            val f1 = File(sessionsDir, SessionDiskStore.sessionFileName(s1.id))
            val f2 = File(sessionsDir, SessionDiskStore.sessionFileName(s2.id))
            f1.writeText(json.encodeToString(s1), StandardCharsets.UTF_8)
            f2.writeText(json.encodeToString(s2), StandardCharsets.UTF_8)

            val failSessionRead = AtomicBoolean(true)
            val store = SessionDiskStore(
                storageDir = dir,
                json = json,
                readFileText = { file ->
                    if (failSessionRead.get() && file.name == f1.name) {
                        throw IOException("transient EIO on session file")
                    }
                    file.readText(StandardCharsets.UTF_8)
                },
            )

            assertThrowsIoException { store.loadAll() }

            assertTrue("Healthy session file must remain intact on IOException", f1.isFile)
            assertTrue(f2.isFile)
            assertTrue("No quarantine backup may be created on session read IOException", corruptBackupsIn(sessionsDir).isEmpty())

            // Retry loads both healthy sessions cleanly
            failSessionRead.set(false)
            val loaded = store.loadAll()
            assertEquals(listOf("healthy_2", "healthy_1"), loaded.map { it.id })
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun writeSessionPreCheckIoErrorFailsFastWithoutQuarantineOrOverwrite() {
        val dir = newTempDir()
        try {
            val sessionsDir = File(dir, SessionDiskStore.SESSIONS_DIR_NAME).apply { mkdirs() }
            val existing = sampleSession("precheck_1", 1_000L, "original-good-content")
            val targetFile = File(sessionsDir, SessionDiskStore.sessionFileName(existing.id))
            val originalJson = json.encodeToString(existing)
            targetFile.writeText(originalJson, StandardCharsets.UTF_8)

            val failPreCheckRead = AtomicBoolean(true)
            val store = SessionDiskStore(
                storageDir = dir,
                json = json,
                readFileText = { file ->
                    if (failPreCheckRead.get() && file.name == targetFile.name) {
                        throw IOException("transient EIO during pre-write check")
                    }
                    file.readText(StandardCharsets.UTF_8)
                },
            )

            val updated = sampleSession("precheck_1", 2_000L, "updated-content")
            assertThrowsIoException { store.writeSession(updated) }

            assertTrue("Target file must remain intact on pre-write IOException", targetFile.isFile)
            assertEquals(
                "Target file must not be overwritten when pre-write check fails with IOException",
                originalJson,
                targetFile.readText(StandardCharsets.UTF_8),
            )
            assertTrue("No quarantine backup may be created on pre-write IOException", corruptBackupsIn(sessionsDir).isEmpty())

            // Retry writes updated session without creating any corrupt backup
            failPreCheckRead.set(false)
            store.writeSession(updated)
            assertTrue(corruptBackupsIn(sessionsDir).isEmpty())
            val reloaded = SessionDiskStore(dir, json).loadAll()
            assertEquals("updated-content", reloaded.single().messages.single().content)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun malformedJsonStillQuarantinesAcrossAllFourReadSites() {
        val dir = newTempDir()
        try {
            val sessionsDir = File(dir, SessionDiskStore.SESSIONS_DIR_NAME).apply { mkdirs() }
            val pendingFile = File(dir, SessionDiskStore.PENDING_EVICTIONS_FILE)
            pendingFile.writeText("not-json-array", StandardCharsets.UTF_8)
            val legacyFile = File(dir, SessionDiskStore.LEGACY_SESSIONS_FILE)
            legacyFile.writeText("{broken-legacy", StandardCharsets.UTF_8)
            val corruptSessionFile = File(sessionsDir, SessionDiskStore.sessionFileName("corrupt_load"))
            corruptSessionFile.writeText("{broken-session", StandardCharsets.UTF_8)

            val store = SessionDiskStore(dir, json)
            assertTrue(store.loadAll().isEmpty())
            assertFalse(pendingFile.exists())
            assertFalse(legacyFile.exists())
            assertFalse(corruptSessionFile.exists())
            assertEquals(2, corruptBackupsIn(dir).size)
            assertEquals(1, corruptBackupsIn(sessionsDir).size)

            // Fourth site: quarantineIfCorruptSessionFile via direct writeSession on an unloaded corrupt file
            val preWriteCorrupt = File(sessionsDir, SessionDiskStore.sessionFileName("corrupt_write"))
            preWriteCorrupt.writeText("{broken-before-write", StandardCharsets.UTF_8)
            store.writeSession(sampleSession("corrupt_write", 3_000L, "fresh"))
            assertEquals(2, corruptBackupsIn(sessionsDir).size)
            assertEquals("fresh", SessionDiskStore(dir, json).loadAll().single().messages.single().content)
        } finally {
            dir.deleteRecursively()
        }
    }
}
