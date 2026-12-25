package dev.tanner.osmat.security

import java.io.File
import java.io.FileDescriptor
import java.io.FileOutputStream
import java.io.IOException
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption

/**
 * Shared atomic file writer (`<target>.tmp` -> `flush` -> `fsync` -> atomic replace)
 * for [SessionDiskStore] and [SecureConfigStore].
 *
 * Author: Tanner
 */
internal object AtomicFileSupport {

    fun writeAtomically(
        target: File,
        bytes: ByteArray,
        syncFd: (FileDescriptor) -> Unit = { it.sync() },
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
}
