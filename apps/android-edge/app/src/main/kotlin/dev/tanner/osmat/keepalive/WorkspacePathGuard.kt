package dev.tanner.osmat.keepalive

import java.io.File
import java.util.Locale

/**
 * Shared canonical workspace path confinement guard for Android on-device tools
 * and loopback workspace routes.
 *
 * Author: Tanner
 */
internal object WorkspacePathGuard {

    internal val FORBIDDEN_SEGMENTS = setOf(".git", ".ssh", ".osmat-data")

    internal data class ConfinedChild(
        val canonicalFile: File,
        val relativePath: String,
    )

    internal fun rootPrefix(rootCanon: File): String =
        if (rootCanon.path.endsWith(File.separator)) rootCanon.path else rootCanon.path + File.separator

    internal fun hasForbiddenSegment(relPath: String): Boolean =
        relPath.replace('\\', '/').split('/').any { it.isNotEmpty() && it.lowercase(Locale.US) in FORBIDDEN_SEGMENTS }

    internal fun resolveWorkspacePath(
        workspaceRoot: File,
        relPath: String,
        allowRoot: Boolean = false,
    ): Pair<File?, String?> {
        val root = runCatching { workspaceRoot.apply { mkdirs() }.canonicalFile }.getOrNull()
            ?: return null to "Failed to resolve workspace root."
        val clean = relPath.trim().replace('\\', '/').trimStart('/')
        if (!allowRoot && clean.isEmpty()) return null to "Path is required."
        val rawSegments = clean.split('/').filter { it.isNotEmpty() }
        if (rawSegments.any { it == ".." || it.lowercase(Locale.US) in FORBIDDEN_SEGMENTS }) {
            return null to "Path escapes workspace or targets a protected directory."
        }
        val candidate = if (clean.isEmpty()) root else File(root, clean)
        val canon = runCatching { candidate.canonicalFile }.getOrNull()
            ?: return null to "Failed to resolve canonical path."
        val prefix = rootPrefix(root)
        val isRoot = canon.path == root.path
        if (!isRoot && !canon.path.startsWith(prefix)) {
            return null to "Path escapes workspace root."
        }
        if (isRoot) {
            return if (allowRoot) root to null else null to "Path is required."
        }
        val relCanon = canon.path.removePrefix(prefix).replace('\\', '/')
        if (hasForbiddenSegment(relCanon)) {
            return null to "Path targets a protected directory."
        }
        return canon to null
    }

    internal fun resolveConfinedChild(rootCanon: File, child: File): ConfinedChild? {
        val name = child.name
        if (name.startsWith(".osmat-tmp") || name.lowercase(Locale.US) in FORBIDDEN_SEGMENTS) return null
        val canon = runCatching { child.canonicalFile }.getOrNull() ?: return null
        val prefix = rootPrefix(rootCanon)
        if (!canon.path.startsWith(prefix)) return null
        val relCanon = canon.path.removePrefix(prefix).replace('\\', '/')
        if (relCanon.isEmpty() || hasForbiddenSegment(relCanon)) return null
        return ConfinedChild(canon, relCanon)
    }
}
