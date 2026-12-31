package dev.tanner.osmat.security

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.io.IOException
import java.util.UUID

/**
 * In-memory per-session monotonic epoch tracker used under [SecureConfigStore]'s `sessionIoLock`
 * to fence late runner flushes after destructive session mutations (`deleteSession` / `truncateSession` / capacity eviction).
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
 * Thrown when a session write cannot be retained because pinned sessions already fill
 * [SessionStoreSupport.MAX_SESSIONS].
 *
 * Author: Tanner
 */
class SessionCapacityExceededException(
    val maxSessions: Int = SessionStoreSupport.MAX_SESSIONS,
    message: String = "Pinned sessions have reached the limit ($maxSessions). Unpin a session first.",
) : IOException(message)

/**
 * Pure branching ID resolution and conflict validation helpers extracted from [SessionStoreSupport]
 * to keep each source file well under the 800-line ceiling.
 *
 * Author: Tanner
 */
internal object SessionMutationFencing {

    private val todoJson = Json { ignoreUnknownKeys = true }

    internal fun parseTodoWriteResult(content: String): List<SecureConfigStore.StoredTodoItem>? {
        if (content.isBlank()) return null
        val obj = runCatching { todoJson.parseToJsonElement(content) as? JsonObject }.getOrNull() ?: return null
        val okPrim = obj["ok"] as? JsonPrimitive
        if (okPrim != null && !okPrim.isString && okPrim.content == "false") return null
        val todosArr = obj["todos"] as? JsonArray ?: return null
        return todosArr.mapIndexedNotNull { idx, elem ->
            val rec = elem as? JsonObject ?: return@mapIndexedNotNull null
            val id = (rec["id"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()
                ?.takeIf { it.isNotEmpty() } ?: "todo_${idx + 1}"
            val title = (rec["title"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()
                ?.takeIf { it.isNotEmpty() }
                ?: (rec["content"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim()
                    ?.takeIf { it.isNotEmpty() }
                ?: return@mapIndexedNotNull null
            val rawStatus = (rec["status"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim().orEmpty()
            val status = if (rawStatus == "in_progress" || rawStatus == "completed") rawStatus else "pending"
            SecureConfigStore.StoredTodoItem(id = id, title = title, status = status)
        }
    }

    internal fun projectTodosForKeptPrefix(
        sourceMessages: List<SecureConfigStore.StoredSessionMessage>,
        keptMessages: List<SecureConfigStore.StoredSessionMessage>,
        fallbackTodos: List<SecureConfigStore.StoredTodoItem>,
    ): List<SecureConfigStore.StoredTodoItem> {
        val toolCallNames = PcSessionContextSupport.buildToolCallNameIndex(sourceMessages)
        fun extractTodoSnapshot(msg: SecureConfigStore.StoredSessionMessage): List<SecureConfigStore.StoredTodoItem>? {
            if (!SessionStoreSupport.isToolRole(msg.role) || msg.isError) return null
            if (PcSessionContextSupport.resolveStoredToolName(msg, toolCallNames) != "todo_write") return null
            return parseTodoWriteResult(msg.content)
        }
        if (sourceMessages.none { extractTodoSnapshot(it) != null }) {
            return fallbackTodos.toList()
        }
        for (i in keptMessages.lastIndex downTo 0) {
            extractTodoSnapshot(keptMessages[i])?.let { return it }
        }
        return emptyList()
    }

    internal fun branchSessionInList(
        existing: List<SecureConfigStore.StoredSessionRecord>,
        sourceSessionId: String,
        entryId: String,
        newSessionId: String? = null,
        newTitle: String? = null,
        beforeEntry: Boolean = false,
        groupId: String? = null,
    ): BranchSessionResult {
        val source = existing.firstOrNull { it.id == sourceSessionId } ?: return BranchSessionResult.NotFound
        val refs = SessionStoreSupport.projectEntries(source)
        val (sliced, resolvedBranchedFromEntryId) = when {
            beforeEntry -> {
                val kept = SessionStoreSupport.sliceBeforeEntry(source, refs, entryId)
                    ?: return BranchSessionResult.NotFound
                kept to SessionStoreSupport.projectEntries(source.copy(messages = kept)).lastOrNull()?.entryId.orEmpty()
            }
            entryId.isBlank() -> {
                val kept = SessionStoreSupport.sanitizeTrailingDanglingTools(source.messages)
                kept to SessionStoreSupport.projectEntries(source.copy(messages = kept)).lastOrNull()?.entryId.orEmpty()
            }
            else -> {
                val hit = SessionStoreSupport.findEntryRef(source, refs, entryId)
                    ?: return BranchSessionResult.NotFound
                val kept = SessionStoreSupport.sliceInclusiveAtEntry(source, refs, entryId)
                    ?: return BranchSessionResult.NotFound
                kept to if (kept.isEmpty()) "" else hit.entryId
            }
        }
        return createBranchResult(
            existing, source, sliced, newSessionId, newTitle, resolvedBranchedFromEntryId, groupId,
        )
    }

    fun createBranchResult(
        existing: List<SecureConfigStore.StoredSessionRecord>,
        source: SecureConfigStore.StoredSessionRecord,
        slicedMessages: List<SecureConfigStore.StoredSessionMessage>,
        newSessionId: String? = null,
        newTitle: String? = null,
        branchedFromEntryId: String = "",
        groupId: String? = null,
    ): BranchSessionResult {
        val explicitId = newSessionId?.trim()?.takeIf { it.isNotEmpty() }
        val existingIds = existing.mapTo(HashSet(existing.size * 2)) { it.id }
        if (explicitId != null && explicitId in existingIds) {
            return BranchSessionResult.AlreadyExists(explicitId)
        }
        val now = System.currentTimeMillis()
        val id = explicitId ?: generateBranchSessionId(existingIds, now)
        val title = newTitle?.trim()?.takeIf { it.isNotEmpty() } ?: "${source.title} (分支)"
        val resolvedGroupId = groupId?.trim() ?: source.groupId
        val branched = SecureConfigStore.StoredSessionRecord(
            id = id,
            title = title,
            modelId = source.modelId,
            createdAt = now,
            updatedAt = now,
            messages = slicedMessages,
            pinned = false,
            archived = false,
            groupId = resolvedGroupId,
            harnessMode = source.harnessMode,
            executionPlane = source.executionPlane,
            strengthProfile = source.strengthProfile,
            effort = source.effort,
            todos = projectTodosForKeptPrefix(source.messages, slicedMessages, source.todos),
            allowedTools = source.allowedTools,
            generationParams = source.generationParams,
            parentSessionId = source.id,
            branchedFromEntryId = branchedFromEntryId.trim(),
        )
        val mutable = existing.toMutableList()
        mutable.add(0, branched)
        val sorted = SessionStoreSupport.retainSessions(mutable)
        return BranchSessionResult.Success(session = branched, allSessions = sorted)
    }

    internal fun requireBranchRetainsSource(result: BranchSessionResult.Success, sourceSessionId: String) {
        if (result.allSessions.none { it.id == sourceSessionId }) {
            throw SessionCapacityExceededException(message = "请先腾出会话空间，创建分支会移除原会话。")
        }
    }

    internal fun generateBranchSessionId(existingIds: Set<String>, nowMs: Long = System.currentTimeMillis()): String {
        repeat(8) {
            val candidate = "sess-$nowMs-${UUID.randomUUID().toString().replace("-", "").take(8)}"
            if (candidate !in existingIds) return candidate
        }
        return "sess-$nowMs-${UUID.randomUUID().toString().replace("-", "")}"
    }
}
