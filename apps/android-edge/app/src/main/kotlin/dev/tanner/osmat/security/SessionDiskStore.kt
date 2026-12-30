package dev.tanner.osmat.security

import android.util.Log
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.io.File
import java.io.FileDescriptor
import java.io.IOException
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.security.MessageDigest

/**
 * Per-session atomic file persistence (`sessions/<sha256>.json`) and idempotent one-time
 * migration from legacy `sessions.json` for [SecureConfigStore].
 *
 * Author: Tanner
 */
internal class SessionDiskStore(
    private val storageDir: File,
    private val json: Json,
    private val syncFd: (FileDescriptor) -> Unit = { it.sync() },
    private val deleteFile: (File) -> Boolean = { Files.deleteIfExists(it.toPath()) },
) {
    val sessionsDir: File get() = File(storageDir, SESSIONS_DIR_NAME)
    val legacyFile: File get() = File(storageDir, LEGACY_SESSIONS_FILE)
    val pendingEvictionsFile: File get() = File(storageDir, PENDING_EVICTIONS_FILE)
    private val legacyTmpFile: File get() = File(storageDir, "$LEGACY_SESSIONS_FILE.tmp")

    private val pendingEvictionIds = LinkedHashSet<String>()
    private val cleanSessionIds = HashSet<String>()
    private var legacyCleanupPending = false

    fun sessionFile(sessionId: String): File = File(sessionsDir, sessionFileName(sessionId))

    fun writeSession(record: SecureConfigStore.StoredSessionRecord) {
        val target = sessionFile(record.id)
        if (target.isFile && record.id !in cleanSessionIds) {
            quarantineIfCorruptSessionFile(target, "before write")
        }
        val bytes = json.encodeToString(record).toByteArray(StandardCharsets.UTF_8)
        AtomicFileSupport.writeAtomically(target, bytes, syncFd)
        cleanSessionIds.add(record.id)
        if (pendingEvictionIds.remove(record.id)) {
            try {
                persistPendingEvictionsOrThrow()
            } catch (err: IOException) {
                pendingEvictionIds.add(record.id)
                throw err
            }
        }
    }

    fun deleteSession(sessionId: String) {
        val target = sessionFile(sessionId)
        deleteFileStrictly(target)
        val tmp = File(sessionsDir, "${target.name}.tmp")
        if (tmp.exists()) {
            deleteFileStrictly(tmp)
        }
        cleanSessionIds.remove(sessionId)
    }

    /**
     * Attempts to delete [evictedIds] plus any previously pending eviction deletes, persisting
     * remaining failures to [pendingEvictionsFile] so subsequent mutations and restarts never
     * resurrect evicted sessions. Returns any newly evicted IDs whose failure could not be
     * durably recorded (so the caller can keep memory consistent and fail fast).
     */
    fun evictSessions(evictedIds: Collection<String>): Set<String> {
        if (legacyCleanupPending) {
            cleanupLegacyFiles()
        }
        val legacyPresent = legacyFile.exists()
        if (evictedIds.isEmpty() && (pendingEvictionIds.isEmpty() || legacyPresent)) return emptySet()
        val previouslyPending = HashSet(pendingEvictionIds)
        val candidates = LinkedHashSet<String>(pendingEvictionIds.size + evictedIds.size)
        candidates.addAll(pendingEvictionIds)
        candidates.addAll(evictedIds)

        val newlyFailed = LinkedHashSet<String>()
        for (id in candidates) {
            runCatching { deleteSession(id) }
                .onSuccess {
                    if (!legacyPresent) {
                        pendingEvictionIds.remove(id)
                    }
                }
                .onFailure { err ->
                    pendingEvictionIds.add(id)
                    if (id !in previouslyPending) {
                        newlyFailed.add(id)
                    }
                    runCatching { Log.w(LOG_TAG, "Failed to delete evicted session $id", err) }
                }
        }
        return if (persistPendingEvictions()) {
            emptySet()
        } else {
            pendingEvictionIds.removeAll(newlyFailed)
            newlyFailed
        }
    }

    fun reconcilePendingEvictions() {
        if (legacyCleanupPending) {
            cleanupLegacyFiles()
        }
        if (pendingEvictionIds.isNotEmpty() && !legacyFile.exists()) {
            evictSessions(emptyList())
        }
    }

    private fun deleteLegacyFileGuarded(file: File): Boolean {
        if (!file.exists()) return true
        return runCatching {
            deleteFileStrictly(file)
        }.onFailure { err ->
            runCatching {
                Log.w(LOG_TAG, "Failed to delete legacy session file ${file.name}; will retry later", err)
            }
        }.isSuccess
    }

    private fun cleanupLegacyFiles() {
        val legacyDeleted = deleteLegacyFileGuarded(legacyFile)
        val tmpDeleted = deleteLegacyFileGuarded(legacyTmpFile)
        legacyCleanupPending = !legacyDeleted || !tmpDeleted
    }

    private fun deleteFileStrictly(file: File) {
        if (!file.exists()) return
        val deleted = deleteFile(file)
        if (!deleted || file.exists()) {
            throw IOException("Failed to delete session file: ${file.name}")
        }
    }

    private fun loadPendingEvictions() {
        pendingEvictionIds.clear()
        if (!pendingEvictionsFile.isFile) return
        val ids = runCatching {
            json.decodeFromString<List<String>>(
                pendingEvictionsFile.readText(StandardCharsets.UTF_8),
            )
        }.getOrElse { err ->
            AtomicFileSupport.quarantineCorruptFile(
                pendingEvictionsFile,
                describeDecodeError("pending evictions", err),
                LOG_TAG,
            )
            return
        }
        pendingEvictionIds.addAll(ids)
    }

    private fun persistPendingEvictionsOrThrow() {
        if (pendingEvictionIds.isEmpty()) {
            deleteFileStrictly(pendingEvictionsFile)
            val tmp = File(storageDir, "$PENDING_EVICTIONS_FILE.tmp")
            if (tmp.exists()) {
                deleteFileStrictly(tmp)
            }
            return
        }
        val bytes = json.encodeToString(pendingEvictionIds.toList()).toByteArray(StandardCharsets.UTF_8)
        AtomicFileSupport.writeAtomically(pendingEvictionsFile, bytes, syncFd)
    }

    private fun persistPendingEvictions(): Boolean = runCatching {
        persistPendingEvictionsOrThrow()
    }.onFailure { err ->
        runCatching { Log.w(LOG_TAG, "Failed to persist pending session evictions", err) }
    }.isSuccess

    fun loadAll(): List<SecureConfigStore.StoredSessionRecord> {
        legacyCleanupPending = false
        loadPendingEvictions()
        val byId = LinkedHashMap<String, SecureConfigStore.StoredSessionRecord>()
        readExistingSessions(byId)

        if (legacyFile.isFile) {
            val legacyRecords = runCatching {
                json.decodeFromString<List<SecureConfigStore.StoredSessionRecord>>(
                    legacyFile.readText(StandardCharsets.UTF_8),
                )
            }.getOrElse { err ->
                AtomicFileSupport.quarantineCorruptFile(
                    legacyFile,
                    describeDecodeError("legacy sessions.json", err),
                    LOG_TAG,
                )
                null
            }

            if (legacyRecords != null) {
                val eligibleLegacy = if (pendingEvictionIds.isEmpty()) {
                    legacyRecords
                } else {
                    legacyRecords.filterNot { it.id in pendingEvictionIds }
                }
                val capped = SessionStoreSupport.retainSessions(eligibleLegacy)
                var allMigrated = true
                for (rec in capped) {
                    val existing = byId[rec.id]
                    if (existing == null || rec.updatedAt > existing.updatedAt) {
                        val migrated = runCatching { writeSession(rec) }.isSuccess
                        if (!migrated) allMigrated = false
                        byId[rec.id] = rec
                    }
                }
                if (allMigrated) {
                    cleanupLegacyFiles()
                }
            }
        } else if (!legacyFile.exists() && legacyTmpFile.exists()) {
            if (!deleteLegacyFileGuarded(legacyTmpFile)) {
                legacyCleanupPending = true
            }
        }

        if (pendingEvictionIds.isNotEmpty()) {
            for (id in pendingEvictionIds) {
                byId.remove(id)
            }
            if (!legacyFile.exists()) {
                evictSessions(emptyList())
            }
        }

        val retained = SessionStoreSupport.retainSessions(byId.values.toList())
        if (retained.size < byId.size) {
            val retainedIds = retained.mapTo(HashSet(retained.size * 2)) { it.id }
            val overflowIds = byId.keys.filter { it !in retainedIds }
            evictSessions(overflowIds)
        }
        return retained
    }

    private fun readExistingSessions(dest: MutableMap<String, SecureConfigStore.StoredSessionRecord>) {
        cleanSessionIds.clear()
        val files = sessionsDir.listFiles { f -> f.isFile && f.name.endsWith(".json") } ?: return
        for (file in files) {
            val record = runCatching {
                json.decodeFromString<SecureConfigStore.StoredSessionRecord>(
                    file.readText(StandardCharsets.UTF_8),
                )
            }.getOrElse { err ->
                AtomicFileSupport.quarantineCorruptFile(
                    file,
                    describeDecodeError("session file", err),
                    LOG_TAG,
                )
                continue
            }
            if (file.name == sessionFileName(record.id)) {
                cleanSessionIds.add(record.id)
            }
            val prev = dest[record.id]
            if (prev == null || record.updatedAt > prev.updatedAt) {
                dest[record.id] = record
            }
        }
    }

    private fun quarantineIfCorruptSessionFile(file: File, context: String) {
        val decoded = runCatching {
            json.decodeFromString<SecureConfigStore.StoredSessionRecord>(
                file.readText(StandardCharsets.UTF_8),
            )
        }
        decoded.onFailure { err ->
            AtomicFileSupport.quarantineCorruptFile(
                file,
                describeDecodeError("session file ($context)", err),
                LOG_TAG,
            )
        }
    }

    private fun describeDecodeError(kind: String, err: Throwable): String {
        val detail = err.message?.lineSequence()?.firstOrNull()?.trim().orEmpty()
        return if (detail.isNotEmpty()) {
            "malformed $kind: $detail"
        } else {
            "malformed $kind: ${err.javaClass.simpleName}"
        }
    }

    companion object {
        private const val LOG_TAG = "OsmatSessionDiskStore"
        const val SESSIONS_DIR_NAME = "sessions"
        const val LEGACY_SESSIONS_FILE = "sessions.json"
        const val PENDING_EVICTIONS_FILE = "sessions-pending-evictions.json"

        fun sessionFileName(sessionId: String): String = "${sha256Hex(sessionId)}.json"

        private fun sha256Hex(input: String): String {
            val digest = MessageDigest.getInstance("SHA-256")
                .digest(input.toByteArray(StandardCharsets.UTF_8))
            return digest.joinToString("") { "%02x".format(it) }
        }
    }
}
