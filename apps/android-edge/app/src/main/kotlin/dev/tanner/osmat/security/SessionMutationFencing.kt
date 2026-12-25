package dev.tanner.osmat.security

import java.util.UUID

/**
 * In-memory per-session monotonic epoch tracker used under [SecureConfigStore]'s `sessionIoLock`
 * to fence late runner flushes after destructive session mutations (`deleteSession` / `truncateSession`).
 *
 * Author: Tanner
 */
internal class SessionEpochTracker {
    private val epochs = HashMap<String, Long>()

    fun current(sessionId: String): Long = epochs[sessionId] ?: 0L

    fun bump(sessionId: String): Long {
        val next = (epochs[sessionId] ?: 0L) + 1L
        epochs[sessionId] = next
        return next
    }

    fun matches(sessionId: String, expectedEpoch: Long): Boolean = current(sessionId) == expectedEpoch
}

/**
 * Result of an epoch-fenced [SecureConfigStore.appendStructuredMessages] call.
 *
 * Author: Tanner
 */
internal sealed interface SessionAppendResult {
    data class Appended(val session: SecureConfigStore.StoredSessionRecord) : SessionAppendResult
    data class Fenced(val expectedEpoch: Long, val currentEpoch: Long) : SessionAppendResult
}

internal sealed interface SessionTruncateResult {
    data class Truncated(val session: SecureConfigStore.StoredSessionRecord, val newEpoch: Long) : SessionTruncateResult
    data class NotFound(val currentEpoch: Long) : SessionTruncateResult
    data class Fenced(val expectedEpoch: Long, val currentEpoch: Long) : SessionTruncateResult
}

/**
 * Typed outcome of [SecureConfigStore.branchSessionWithResult] / [SessionStoreSupport.branchSessionInList].
 *
 * Author: Tanner
 */
sealed interface BranchSessionResult {
    data class Success(
        val session: SecureConfigStore.StoredSessionRecord,
        internal val allSessions: List<SecureConfigStore.StoredSessionRecord> = emptyList(),
    ) : BranchSessionResult

    object NotFound : BranchSessionResult

    data class AlreadyExists(val sessionId: String) : BranchSessionResult
}

/**
 * Pure branching ID resolution and conflict validation helpers extracted from [SessionStoreSupport]
 * to keep each source file well under the 800-line ceiling.
 *
 * Author: Tanner
 */
internal object SessionMutationFencing {

    fun createBranchResult(
        existing: List<SecureConfigStore.StoredSessionRecord>,
        source: SecureConfigStore.StoredSessionRecord,
        slicedMessages: List<SecureConfigStore.StoredSessionMessage>,
        newSessionId: String? = null,
        newTitle: String? = null,
    ): BranchSessionResult {
        val explicitId = newSessionId?.trim()?.takeIf { it.isNotEmpty() }
        val existingIds = existing.mapTo(HashSet(existing.size * 2)) { it.id }
        if (explicitId != null && explicitId in existingIds) {
            return BranchSessionResult.AlreadyExists(explicitId)
        }
        val now = System.currentTimeMillis()
        val id = explicitId ?: generateBranchSessionId(existingIds, now)
        val title = newTitle?.trim()?.takeIf { it.isNotEmpty() } ?: "${source.title} (分支)"
        val branched = SecureConfigStore.StoredSessionRecord(
            id = id,
            title = title,
            modelId = source.modelId,
            createdAt = now,
            updatedAt = now,
            messages = slicedMessages,
            pinned = false,
            archived = false,
            harnessMode = source.harnessMode,
            executionPlane = source.executionPlane,
            strengthProfile = source.strengthProfile,
            effort = source.effort,
            todos = source.todos,
        )
        val mutable = existing.toMutableList()
        mutable.add(0, branched)
        val sorted = SessionStoreSupport.retainSessions(mutable)
        return BranchSessionResult.Success(session = branched, allSessions = sorted)
    }

    internal fun generateBranchSessionId(existingIds: Set<String>, nowMs: Long = System.currentTimeMillis()): String {
        repeat(8) {
            val candidate = "sess-$nowMs-${UUID.randomUUID().toString().replace("-", "").take(8)}"
            if (candidate !in existingIds) return candidate
        }
        return "sess-$nowMs-${UUID.randomUUID().toString().replace("-", "")}"
    }
}
