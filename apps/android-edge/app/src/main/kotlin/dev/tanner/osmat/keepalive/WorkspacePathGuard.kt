package dev.tanner.osmat.keepalive

import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Path
import java.util.Locale

/**
 * Shared real-path workspace confinement guard for Android on-device tools
 * and loopback workspace routes.
 *
 * Uses `java.nio.file.Path.toRealPath()` (Android API 26+) so symlinks are
 * resolved consistently on both POSIX (Android/Linux/macOS) and Windows JVM
 * hosts, and dangling symlinks are rejected fail-closed.
 *
 * Author: Tanner
 */
internal object WorkspacePathGuard {

    internal val FORBIDDEN_SEGMENTS = setOf(".git", ".ssh", ".osmat-data")

    internal data class ConfinedChild(
        val canonicalFile: File,
        val relativePath: String,
    )

    internal fun canonicalizeRoot(workspaceRoot: File): File? = runCatching {
        workspaceRoot.mkdirs()
        workspaceRoot.toPath().toRealPath().toFile()
    }.getOrNull()

    internal fun rootPrefix(rootCanon: File): String =
        if (rootCanon.path.endsWith(File.separator)) rootCanon.path else rootCanon.path + File.separator

    internal fun hasForbiddenSegment(relPath: String): Boolean =
        relPath.replace('\\', '/').split('/').any { it.isNotEmpty() && it.lowercase(Locale.US) in FORBIDDEN_SEGMENTS }

    private fun relativeUnixPath(rootPath: Path, targetPath: Path): String {
        val rel = rootPath.relativize(targetPath)
        return (0 until rel.nameCount).joinToString("/") { rel.getName(it).toString() }
    }

    internal fun resolveWorkspacePath(
        workspaceRoot: File,
        relPath: String,
        allowRoot: Boolean = false,
    ): Pair<File?, String?> {
        val rootPath = canonicalizeRoot(workspaceRoot)?.toPath()
            ?: return null to "Failed to resolve workspace root."
        val clean = relPath.trim().replace('\\', '/').trimStart('/')
        if (!allowRoot && clean.isEmpty()) return null to "Path is required."
        val rawSegments = clean.split('/').filter { it.isNotEmpty() && it != "." }
        if (rawSegments.any { it == ".." || it.lowercase(Locale.US) in FORBIDDEN_SEGMENTS }) {
            return null to "Path escapes workspace or targets a protected directory."
        }
        if (rawSegments.isEmpty()) {
            return if (allowRoot) rootPath.toFile() to null else null to "Path is required."
        }
        var current = rootPath
        var missingTail = false
        for (segment in rawSegments) {
            val next = runCatching { current.resolve(segment) }.getOrNull()
                ?.takeIf { it.parent == current }
                ?: return null to "Invalid path."
            if (!missingTail && (Files.isSymbolicLink(next) || Files.exists(next, LinkOption.NOFOLLOW_LINKS))) {
                val real = runCatching { next.toRealPath() }.getOrNull()
                    ?: return null to "Path traverses an unresolvable or dangling symbolic link."
                if (real != rootPath) {
                    if (!real.startsWith(rootPath)) {
                        return null to "Path escapes workspace root."
                    }
                    if (hasForbiddenSegment(relativeUnixPath(rootPath, real))) {
                        return null to "Path targets a protected directory."
                    }
                }
                current = real
            } else {
                missingTail = true
                current = next
            }
        }
        if (current == rootPath) {
            return if (allowRoot) rootPath.toFile() to null else null to "Path is required."
        }
        if (!current.startsWith(rootPath)) {
            return null to "Path escapes workspace root."
        }
        if (hasForbiddenSegment(relativeUnixPath(rootPath, current))) {
            return null to "Path targets a protected directory."
        }
        return current.toFile() to null
    }

    internal fun resolveConfinedChild(rootCanon: File, child: File): ConfinedChild? {
        val name = child.name
        if (name.startsWith(".osmat-tmp") || name.lowercase(Locale.US) in FORBIDDEN_SEGMENTS) return null
        val rootPath = rootCanon.toPath()
        val realPath = runCatching { child.toPath().toRealPath() }.getOrNull() ?: return null
        if (realPath == rootPath || !realPath.startsWith(rootPath)) return null
        val relCanon = relativeUnixPath(rootPath, realPath)
        if (relCanon.isEmpty() || hasForbiddenSegment(relCanon)) return null
        return ConfinedChild(realPath.toFile(), relCanon)
    }
}
