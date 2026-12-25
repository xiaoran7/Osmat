package dev.tanner.osmat.security

import android.util.Log
import java.io.File
import java.io.FileDescriptor
import java.io.FileOutputStream
import java.io.IOException
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.CopyOption
import java.nio.file.FileAlreadyExistsException
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.util.UUID

/**
 * Shared atomic file writer (`<target>.tmp` -> `flush` -> `fsync` -> atomic replace)
 * and corrupt-file quarantine helper for [SessionDiskStore], [SecureConfigStore],
 * and [dev.tanner.osmat.keepalive.AndroidDreams].
 *
 * Author: Tanner
 */
internal object AtomicFileSupport {

    fun writeAtomically(
        target: File,
        bytes: ByteArray,
        syncFd: (FileDescriptor) -> Unit = { it.sync() },
        moveFile: (Path, Path, Array<out CopyOption>) -> Path = { src, dst, opts ->
            Files.move(src, dst, *opts)
        },
    ) {
        val parentDir = target.parentFile
            ?: throw IOException("Target file has no parent directory: ${target.path}")
        if (!parentDir.isDirectory && !parentDir.mkdirs() && !parentDir.isDirectory) {
            throw IOException("Failed to create directory: ${parentDir.absolutePath}")
        }
        val tmp = File(parentDir, "${target.name}.tmp")
        try {
            FileOutputStream(tmp).use { fos ->
                fos.write(bytes)
                fos.flush()
                syncFd(fos.fd)
            }
            try {
                moveFile(
                    tmp.toPath(),
                    target.toPath(),
                    arrayOf(StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE),
                )
            } catch (_: AtomicMoveNotSupportedException) {
                moveFile(tmp.toPath(), target.toPath(), arrayOf(StandardCopyOption.REPLACE_EXISTING))
            }
        } catch (t: Throwable) {
            if (tmp.isFile) runCatching { Files.deleteIfExists(tmp.toPath()) }
            throw t
        }
    }

    /**
     * Moves a corrupt file to `<filename>.corrupt.<timestamp>.bak` (with a unique suffix on
     * collision) so recoverable data is never silently discarded or overwritten in place.
     * Falls back to copy-and-delete if rename fails; on read-only storage or backup failure,
     * logs a warning and leaves the original file intact.
     */
    fun quarantineCorruptFile(
        file: File,
        reason: String,
        logTag: String,
        logWarning: (String, String) -> Unit = { tag, msg -> runCatching { Log.w(tag, msg) } },
    ): File? {
        if (!file.isFile) return null
        val parentDir = file.parentFile ?: return null
        val timestamp = System.currentTimeMillis()
        var backup = File(parentDir, "${file.name}.corrupt.$timestamp.bak")
        if (backup.exists()) {
            backup = uniqueBackupFile(parentDir, file.name, timestamp)
        }
        try {
            Files.move(file.toPath(), backup.toPath())
            logWarning(logTag, "Preserved corrupt ${file.name} ($reason) at ${backup.name}")
            return backup
        } catch (_: FileAlreadyExistsException) {
            backup = uniqueBackupFile(parentDir, file.name, timestamp)
        } catch (_: Throwable) {
            // Fall back to copy-and-delete when rename fails (e.g., cross-device or transient lock).
        }
        return try {
            Files.copy(file.toPath(), backup.toPath())
            Files.delete(file.toPath())
            logWarning(logTag, "Preserved corrupt ${file.name} ($reason) at ${backup.name}")
            backup
        } catch (err: Throwable) {
            if (file.exists() && backup.isFile) {
                runCatching { Files.deleteIfExists(backup.toPath()) }
            }
            val detail = err.message ?: err.javaClass.simpleName
            logWarning(logTag, "Failed to back up corrupt ${file.name} ($reason); leaving original intact: $detail")
            null
        }
    }

    private fun uniqueBackupFile(parentDir: File, fileName: String, timestamp: Long): File =
        File(parentDir, "$fileName.corrupt.$timestamp.${UUID.randomUUID().toString().take(8)}.bak")
}
