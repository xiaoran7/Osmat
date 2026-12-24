package dev.tanner.osmat.security

import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.io.File
import java.io.FileDescriptor
import java.io.FileOutputStream
import java.io.IOException
import java.nio.charset.StandardCharsets
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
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

    fun sessionFile(sessionId: String): File = File(sessionsDir, sessionFileName(sessionId))

    fun writeSession(record: SecureConfigStore.StoredSessionRecord) {
        if (!sessionsDir.isDirectory && !sessionsDir.mkdirs() && !sessionsDir.isDirectory) {
            throw IOException("Failed to create sessions directory: ${sessionsDir.absolutePath}")
        }
        val target = sessionFile(record.id)
        val tmp = File(sessionsDir, "${target.name}.tmp")
        val bytes = json.encodeToString(record).toByteArray(StandardCharsets.UTF_8)
        try {
            FileOutputStream(tmp).use { fos ->
                fos.write(bytes)
                fos.flush()
                syncFd(fos.fd)
            }
            try {
                Files.move(
                    tmp.toPath(),
                    target.toPath(),
                    StandardCopyOption.REPLACE_EXISTING,
                    StandardCopyOption.ATOMIC_MOVE,
                )
            } catch (_: AtomicMoveNotSupportedException) {
                Files.move(tmp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING)
            }
        } catch (t: Throwable) {
            if (tmp.isFile) runCatching { Files.deleteIfExists(tmp.toPath()) }
            throw t
        }
    }

    fun deleteSession(sessionId: String) {
        val target = sessionFile(sessionId)
        deleteFileStrictly(target)
        val tmp = File(sessionsDir, "${target.name}.tmp")
        if (tmp.exists()) {
            deleteFileStrictly(tmp)
        }
    }

    private fun deleteFileStrictly(file: File) {
        if (!file.exists()) return
        val deleted = deleteFile(file)
        if (!deleted || file.exists()) {
            throw IOException("Failed to delete session file: ${file.name}")
        }
    }

    fun loadAll(): List<SecureConfigStore.StoredSessionRecord> {
        val byId = LinkedHashMap<String, SecureConfigStore.StoredSessionRecord>()
        readExistingSessions(byId)

        if (legacyFile.isFile) {
            val legacyRecords = runCatching {
                json.decodeFromString<List<SecureConfigStore.StoredSessionRecord>>(
                    legacyFile.readText(StandardCharsets.UTF_8),
                )
            }.getOrNull()

            if (legacyRecords != null) {
                val capped = SessionStoreSupport.retainSessions(legacyRecords)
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
                    runCatching { legacyFile.delete() }
                    val legacyTmp = File(storageDir, "$LEGACY_SESSIONS_FILE.tmp")
                    if (legacyTmp.isFile) runCatching { legacyTmp.delete() }
                }
            }
        }

        val retained = SessionStoreSupport.retainSessions(byId.values.toList())
        if (retained.size < byId.size) {
            val retainedIds = retained.mapTo(HashSet(retained.size * 2)) { it.id }
            for (id in byId.keys) {
                if (id !in retainedIds) {
                    runCatching { deleteSession(id) }
                }
            }
        }
        return retained
    }

    private fun readExistingSessions(dest: MutableMap<String, SecureConfigStore.StoredSessionRecord>) {
        val files = sessionsDir.listFiles { f -> f.isFile && f.name.endsWith(".json") } ?: return
        for (file in files) {
            val record = runCatching {
                json.decodeFromString<SecureConfigStore.StoredSessionRecord>(
                    file.readText(StandardCharsets.UTF_8),
                )
            }.getOrNull() ?: continue
            val prev = dest[record.id]
            if (prev == null || record.updatedAt > prev.updatedAt) {
                dest[record.id] = record
            }
        }
    }

    companion object {
        const val SESSIONS_DIR_NAME = "sessions"
        const val LEGACY_SESSIONS_FILE = "sessions.json"

        fun sessionFileName(sessionId: String): String = "${sha256Hex(sessionId)}.json"

        private fun sha256Hex(input: String): String {
            val digest = MessageDigest.getInstance("SHA-256")
                .digest(input.toByteArray(StandardCharsets.UTF_8))
            return digest.joinToString("") { "%02x".format(it) }
        }
    }
}
